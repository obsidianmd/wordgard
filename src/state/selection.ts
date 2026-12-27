import {Plot, Node, Leaf, ChangeSet, Mark, Pos, ValidationError, Slice, Token} from "wordgard/doc"
import {findClusterBreak} from "@marijn/find-cluster-break"
import {TextblockMap} from "./textblock"
import type {GardState} from "./state"
import {BidiSpan} from "./bidi"

import wgNode = Node

export class SelectionType {
  constructor(
    readonly tag: string,
    readonly cls: any,
    readonly toJSON: (sel: GardSelection) => unknown,
    readonly fromJSON: (doc: Plot.Doc, json: any) => GardSelection
  ) {}
}

/// The base class for editor selections. Actual selections will be a
/// subclass of this—usually {@link GardSelection.Text} or {@link
/// GardSelection.Node}.
export abstract class GardSelection {
  protected constructor(
    /// The anchor of the selection—the side that doesn't move when
    /// you extend it.
    readonly anchor: number,
    /// The head of the selection, which is moved when it is extended
    /// (for example by moving the cursor while holding Shift).
    readonly head: number,
    /// The goal column (stored vertical offset) associated with a
    /// selection. This is used to preserve the vertical position when
    /// moving across lines of different length.
    readonly goalColumn?: number
  ) {}

  /// The lower boundary of the selected range.
  get from() { return Math.min(this.anchor, this.head) }

  /// The upper boundary of the range.
  get to() { return Math.max(this.anchor, this.head) }

  /// True when `anchor` and `head` are at the same position.
  get empty(): boolean { return this.anchor == this.head }

  /// Returns true when this is an empty text selection.
  get isCursor(): boolean { return this.empty && this instanceof GardSelection.Text }

  /// The set of ranges covered by this selection, sorted. By default,
  /// this is just the selection's main `from` to `to`, but custom
  /// selection implementations can override it.
  get ranges(): readonly {from: number, to: number}[] { return [this] }

  /// Create a content slice and context from this selection. The
  /// default implementation concatenates the slices for the
  /// selection's `ranges`.
  toSlice(doc: Plot.Doc) {
    let slice: Slice | undefined
    for (let range of this.ranges) {
      let cur = Slice.get(doc, range.from, range.to)
      slice = slice ? slice.concat(cur) : cur
    }
    return slice!
  }

  /// The side that the selection head is associated with. -1 means it
  /// is after the element before its position, 1 means it is before
  /// the element after its position. This influences where the
  /// cursor is drawn (for example when on a line wrapping boundary
  /// or in bidirectional text) and where further motion takes it. It
  /// is valid for it to point in a direction where the is no element
  /// (say, -1 when at the start of its parent node).
  ///
  /// By default, this points in the direction of the anchor or
  /// forward if that is equal to the head, but selection types like
  /// {@link GardSelection.Text} can override it.
  get headSide(): -1 | 1 { return this.head > this.anchor ? -1 : 1 }

  /// The {@link GardSelection.headSide side} associated with the
  /// selection anchor. Also by default points towards the head, or if
  /// that is the same position, forward.
  get anchorSide(): -1 | 1 { return this.anchor > this.head ? -1 : 1 }

  /// Compare this selection to another selection.
  abstract eq(other: GardSelection): boolean

  /// Returns true if this selection has the same head and anchor as
  /// the given selection.
  eqPos(other: GardSelection) {
    return this.anchor == other.anchor && this.head == other.head
  }

  /// Map a selection through a change. Used to adjust the selection
  /// position for changes.
  abstract map(change: ChangeSet, cx: GardSelection.Context, assoc?: -1 | 1): GardSelection

  /// @internal
  check(config: GardState.Configuration, doc: Plot.Doc) {
    if (!config.staticFacet(GardSelection.selectionType).some(t => this instanceof t.cls))
      throw new RangeError("Unsupported selection type")
    if (this.from < 0 || this.to > doc.length)
      throw new RangeError(`Selection out of document range`)
  }

  /// @internal
  resolve(doc: Plot.Doc) { return GardSelection.Resolved.create(doc, this) }

  /// Convert this selection to an object that can be serialized to
  /// JSON. Each selection type may define its own JSON representation
  /// format.
  toJSON(state: GardState): unknown {
    let type = state.facet(GardSelection.selectionType).find(tp => this instanceof tp.cls)
    if (!type) throw new Error("Selection type not enabled in state given to GardSelection.toJSON")
    let result = type.toJSON(this) as any
    result.type = type.tag
    return result
  }

  /// Deserialize a selection. The configuration is used to associate
  /// custom selection types with their implementation.
  static fromJSON(cx: GardSelection.Context, json: unknown): GardSelection {
    let {doc, config} = cx, tag = (json as any).type as string
    let types = config.staticFacet(GardSelection.selectionType)
    let type = types.find(tp => tp.tag == tag)
    if (!type) throw new Error(`Unknown selection type '${tag}' in GardSelection.fromJSON`)
    return type.fromJSON(doc, json)
  }

  /// Create a cursor text selection at the given position.
  static cursor(pos: number, side?: -1 | 1, goalColumn?: number) {
    return GardSelection.Text.createInner(pos, pos, side, true, goalColumn)
  }

  /// Find a normal cursor near the given position. `bias` gives the
  /// direction in which to scan first. If there's no normal position
  /// in that direction, the other side will also be tried.
  static near(cx: GardSelection.Context, pos: number, side: -1 | 1 = 1, bias: -1 | 1 = 1) {
    let norm = findNormalAt(cx, pos, bias, side)
    return GardSelection.cursor(norm.pos, norm.side)
  }

  /// Create a text selection.
  static range(anchor: number, head?: number, headSide?: -1 | 1, goalColumn?: number) {
    return GardSelection.Text.createInner(anchor, head ?? anchor, headSide, true, goalColumn)
  }

  /// Create a text selection.
  static undirectionalRange(from: number, to: number) {
    return GardSelection.Text.createInner(from, to, 1, false)
  }

  /// Create a node selection.
  static node(pos: number, node: wgNode, goalColumn?: number) {
    return GardSelection.Node.create(pos, node, goalColumn)
  }

  /// Find the next normal cursor position after or before this selection's
  /// head. Normal cursor positions are:
  ///
  /// - Any inline position.
  ///
  /// - Positions between two cursor barriers, if not already an
  ///   inline position. Cursor barriers are the sides of the
  ///   document, any block leaves, or plots that are {@link
  ///   Plot.Spec.isolating isolating}, {@link
  ///   Plot.Spec.preserveWhitespace whitespace-preserving}, or
  ///   explicitly defined as a {@link Plot.Spec.cursorBarrier
  ///   cursor barrier}.
  nextNormalCursor(cx: GardSelection.Context, forward = true): GardSelection.Text | null {
    let found = scanNormalFrom(cx, this.head, this.headSide, forward)
    return found && GardSelection.cursor(found.pos, found.side)
  }

  /// Move across one word starting from this selection's head.
  skipWord(cx: GardSelection.Context, forward = true): GardSelection.Text | null {
    let found = skipWord(cx, this.head, this.headSide, forward)
    return found && GardSelection.cursor(found.pos, found.side)
  }

  /// Return a change set that replaces the selection with the given
  /// content, inserting it at the position of the selection's main
  /// range, and deleting any other ranges.
  replaceWith(content: wgNode | readonly Token[] | Slice): ChangeSet.Spec {
    if (!(content instanceof Slice) && !Array.isArray(content)) content = [content as any as wgNode]
    let changes: ChangeSet.Spec[] = []
    for (let {from, to} of this.ranges) {
      if (from == this.from && to == this.to)
        changes.push({from, to, fit: content as Slice | readonly Token[]})
      else if (from != to)
        changes.push({from, to})
    }
    return {merge: changes}
  }

  /// Find a normal selection at the start of the document or the
  /// given textblock.
  static atStart(cx: GardSelection.Context, block?: Pos.Plot) {
    return cursorAtStart(cx, block)
  }

  /// Find a normal selection at the end of the document or the given
  /// textblock.
  static atEnd(cx: GardSelection.Context, block?: Pos.Plot) {
    let found = block ? {pos: block.end, side: 1} as const
      : cx.doc.inlineContent ? {pos: cx.doc.length, side: 1} as const
      : findNormalAt(cx, cx.doc.length, -1, -1)
    return GardSelection.cursor(found.pos, found.side)
  }

  /// @internal
  declare static selectionType: GardState.Facet<SelectionType>
}

export namespace GardSelection {
  /// Create an extension that registers a custom selection type using
  /// the given class. Such a selection is only valid in a state that
  /// has the extension active. The JSON representation of a selection
  /// will be tagged with the `tag` string, and created and read via
  /// the functions passed here.
  export function define<T extends GardSelection, JSON extends object>(
    tag: string, cls: {new(...args: any[]): T},
    toJSON: (sel: T) => JSON,
    fromJSON: (doc: Plot.Doc, json: JSON) => T
  ) {
    return GardSelection.selectionType.of(new SelectionType(tag, cls, toJSON as any, fromJSON as any)) as any
  }

  /// Text selections hold a single arbitrary range in the document.
  /// They represent a cursor when their anchor and head are the same
  /// position.
  export class Text extends GardSelection {
    private constructor(
      anchor: number,
      head: number,
      private _headSide: -1 | 1,
      /// When `false`, indicates that this selection may swap `head`
      /// and `anchor` when extended. Used for things like selections
      /// created by double-clicking, which don't have a clearly
      /// defined anchor.
      readonly directional: boolean,
      goalColumn: number | undefined,
      /// A set of active marks that should be applied to content
      /// inserted at this selection (replacing the contextual marks).
      /// Used mostly for making the effect of toggling inline styles
      /// stick until something is inserted. Marks that aren't valid for
      /// the inserted content will be ignored.
      readonly marks: Mark.Set | undefined,
    ) {
      super(anchor, head, goalColumn)
    }

    /// @internal
    static createInner(anchor: number, head: number, side: -1 | 1 | undefined, directional: boolean,
                       goalColumn?: number, marks?: Mark.Set) {
      return new Text(anchor, head, side ?? (head > anchor ? -1 : 1), directional, goalColumn, marks)
    }

    get headSide() {
      return this._headSide
    }

    get anchorSide() {
      return this.anchor == this.head ? this._headSide : super.anchorSide
    }

    /// Create a text selection.
    static create(spec: GardSelection.Text.Spec) {
      let {anchor, head = anchor} = spec
      return Text.createInner(anchor, head, spec.headSide, spec.directional !== false, spec.goalColumn, spec.marks)
    }

    map(change: ChangeSet, cx: GardSelection.Context, assoc: -1 | 1 = -1): GardSelection {
      let from, to
      if (this.empty) {
        from = to = change.mapPos(this.from, assoc)
      } else {
        from = change.mapPos(this.from, 1)
        to = Math.max(from, change.mapPos(this.to, -1))
      }
      return Text.createInner(from, to, this.headSide, this.directional, this.goalColumn, this.marks)
    }

    eq(other: GardSelection) {
      return other instanceof Text && this.eqPos(other) && this.headSide == other.headSide &&
        (this.marks == other.marks || !!(this.marks && other.marks && this.marks.length == other.marks.length &&
          this.marks.every((p, i) => p.eq(other.marks![i]))))
    }
  }

  export namespace Text {
    /// Description of a text selection.
    export type Spec = {
      /// The anchor point of the selection. This is the side that doesn't
      /// move when extending the selection (for example by moving the
      /// cursor while holding shift).
      anchor: number
      /// The moving side of the selection. This will default to `anchor`
      /// when not given.
      head?: number
      /// The side of the head position that the selection is associated
      /// with, if any. `-1` points at the element before the position,
      /// `1` at the element after. This is only meaningful for
      /// empty/cursor selections. It will influence where the cursor is
      /// drawn.
      headSide?: -1 | 1
      /// Associates a horizontal position with this selection for use
      /// during vertical cursor motion.
      goalColumn?: number
      /// Marks associated with a cursor selection, which will determine
      /// the marks of inline content inserted at that selection. This is
      /// used for things like toggling emphasis on a cursor selection.
      marks?: Mark.Set
      /// Set to `false` to indicate that this selection isn't {@link
      /// GardSelection.Text.directional directional}.
      directional?: boolean
    }

    /// The representation of a text selection when serialized to JSON.
    export type JSON = {
      anchor: number
      head?: number
      side?: -1 | 1
      directional?: boolean
      marks?: Record<string, any>
    }

    /// @internal
    export const type = new SelectionType("text", Text, ((sel: Text): JSON => {
      let result: JSON = {anchor: sel.anchor}
      if (sel.headSide != (sel.head > sel.anchor ? -1 : 1)) result.side = sel.headSide
      if (!sel.empty) result.head = sel.head
      if (sel.marks) {
        result.marks = {}
        for (let mark of sel.marks) result.marks[mark.name] = mark.value
      }
      return result
    }) as any, ((doc: Plot.Doc, json: JSON) => {
      if (!json || typeof json.anchor != "number")
        throw new ValidationError("Invalid JSON representation for GardSelection.Text")
      let anchor = json.anchor, head = typeof json.head == "number" ? json.head : anchor
      let marks = json.marks ? doc.schema.marksFromJSON(json.marks) : undefined
      return Text.createInner(anchor, head, json.side == 1 || json.side == -1 ? json.side : undefined,
                              json.directional !== false, undefined, marks)
    }) as any)
  }

  /// Node selections select a single node. They are created, for
  /// example, when clicking on or moving into a {@link
  /// Node.Spec.selectable selectable} leaf node. Use {@link
  /// GardSelection.node} to create one.
  export class Node extends GardSelection {
    private constructor(
      from: number,
      to: number,
      /// The selected node.
      readonly node: wgNode,
      goalColumn?: number
    ) {
      super(from, to, goalColumn)
    }

    /// @internal
    static create(pos: number, node: wgNode, goalColumn?: number) {
      return new Node(pos, pos + node.length, node, goalColumn)
    }

    map(change: ChangeSet, cx: GardSelection.Context, assoc: -1 | 1 = -1) {
      let newPos = change.mapPos(this.anchor, 1, "after")
      if (newPos == null) return GardSelection.near(cx, change.mapPos(this.anchor, assoc), assoc)
      return Node.create(newPos, cx.doc.nodeAt(newPos) as Leaf)
    }

    eq(other: GardSelection) {
      return other instanceof Node && other.anchor == this.anchor
    }
  }

  export namespace Node {
    /// The representation of a node selection when serialized to JSON.
    export type JSON = {
      pos: number
    }

    /// @internal
    export const type = new SelectionType("node", Node, (sel): JSON => ({pos: sel.anchor}), (doc, json: JSON) => {
      let node = json && typeof json.pos == "number" && doc.nodeAt(json.pos)
      if (!node || node.isText || !node.type.isSelectable)
        throw new ValidationError("Invalid GardSelection.Node JSON representation")
      return Node.create(json.pos, node)
    })
  }

  /// A selection object where the selection positions have been
  /// {@link Plot.Doc.resolve resolved}. For convenience, an editor
  /// state's {@link GardState.sel `sel` property} provides an
  /// instance of this, derived from the state's regular selection.
  export class Resolved {
    /// The selection anchor.
    anchor: Pos
    /// The head of the selection.
    head: Pos

    private _ranges: readonly {from: Pos, to: Pos}[] | null = null

    private constructor(
      /// @internal
      readonly doc: Plot.Doc,
      /// The original selection.
      readonly selection: GardSelection
    ) {
      this.anchor = doc.resolve(selection.anchor)
      this.head = selection.empty ? this.anchor : doc.resolve(selection.head)
    }

    /// @internal
    static create(doc: Plot.Doc, selection: GardSelection) { return new Resolved(doc, selection) }

    /// The lower bound of the selection.
    get from() { return this.anchor.pos < this.head.pos ? this.anchor : this.head }
    /// The upper bound of the selection.
    get to() { return this.anchor.pos > this.head.pos ? this.anchor : this.head }

    /// The selection ranges.
    get ranges() {
      return this._ranges || (this._ranges = this.resolveRanges())
    }

    private resolveRanges(): readonly {from: Pos, to: Pos}[] {
      return this.selection.ranges.map(({from, to}) => ({from: this.doc.resolve(from), to: this.doc.resolve(to)}))
    }

    /// The active marks for this selection. If this is a cursor
    /// selection with explicitly stored {@link
    /// GardSelection.Text.Spec.marks marks}, those are returned.
    /// Otherwise, this computes the marks that should be applied to
    /// content inserted in the selection's position, based on
    /// spanning marks on the surrounding nodes.
    get activeMarks(): Mark.Set {
      return (this.selection instanceof GardSelection.Text && this.selection.marks) || this.from.marks(this.to)
    }
  }

  /// Many selection related functions need access to a configuration
  /// (to determine text direction and visual motion behavior) and a
  /// document. Note that {@link GardState} is a subtype of this.
  export type Context = {doc: Plot.Doc, config: GardState.Configuration}
}

export function cursorAtStart(cx: GardSelection.Context, block?: Pos.Plot) {
  let found = block
    ? {pos: block.start, side: -1} as const
    : cx.doc.inlineContent ? {pos: 0, side: -1} as const
    : findNormalAt(cx, 0, 1, 1)
  return GardSelection.cursor(found.pos, found.side)
}

function isBarrier(cx: GardSelection.Context, node: wgNode) {
  if (node.isLeaf) return node.isBlock
  let override = node.type.spec.cursorBarrier
  if (override != null) return override
  return node.isBlock && (node.type.isolating || node.type.preserveWhitespace || cx.config.isAtom(node.type))
}

// Find the next 'normal' cursor position from the given position. Any
// inline position not inside a surrogate pair, unicode cluster, or
// atomic node counts as a normal position, except when it is at the
// side of a non-cursor-inside inline plot. Positions between a block
// node that counts as a barrier and another such block node, or the
// end/start of the document, also count as normal positions.
function scanNormalFrom(
  cx: GardSelection.Context, from: number, side: -1 | 1, forward: boolean
): {pos: number, side: -1 | 1} | null {
  let pos = cx.doc.resolve(from), pastBarrier = false
  if (pos.parent.node.inlineContent) {
    let block = pos.textblockParent!
    let map = TextblockMap.get(cx, block.start, block.node)
    let next = cx.config.visualCursorMotion ? map.moveVisually(pos.pos, side, forward) : map.moveLogically(pos.pos, forward)
    if (next != null) return next
    if (!block.parent) return null
    pos = Pos.create(block.parent, forward ? block.after : block.before, block.index + (forward ? 1 : 0), 0)
    pastBarrier = isBarrier(cx, block.node)
  } else {
    pastBarrier = !pos.parent.parent && pos.index == (forward ? 0 : pos.parent.content.length)
    for (let {parent: {node}, index} = pos; !pastBarrier && (forward ? index : index < node.content.length);) {
      let next = node.content[forward ? index - 1 : index]
      if (isBarrier(cx, next)) pastBarrier = true
      if (next.isLeaf) {
        index += forward ? 1 : -1
      } else {
        if (next.inlineContent) break
        node = next
        index = forward ? next.content.length : 0
      }
    }
  }

  let bottom = pos.pos, step = forward ? 1 : -1
  for (let {parent, index} = pos, p = pos.pos;;) {
    let {node, parent: next} = parent
    if (node.inlineContent) return {pos: p, side: forward ? -1 : 1}
    if (index == (forward ? node.content.length : 0)) {
      let barrier = !next || isBarrier(cx, node)
      if ((bottom != from) && pastBarrier && barrier) return {pos: bottom, side: forward ? -1 : 1}
      if (!next) return null
      index = parent.index + (forward ? 1 : 0)
      parent = next
      p += step
      bottom = p
      if (barrier) pastBarrier = true
    } else {
      let nextNode = node.content[index - (forward ? 0 : 1)]
      let barrier = isBarrier(cx, nextNode)
      if (pastBarrier && (bottom != from) && barrier) return {pos: bottom, side: forward ? -1 : 1}
      if (nextNode.isLeaf || cx.config.isAtom(nextNode.type)) {
        index += step
        p += nextNode.length * step
      } else {
        if (!forward) index--
        parent = Pos.Plot.create(parent, nextNode, forward ? p : p - nextNode.length, index)
        p += step
        index = forward ? 0 : nextNode.content.length
      }
      if (barrier) { pastBarrier = true; bottom = p }
    }
  }
}

function findNormalAt(cx: GardSelection.Context, pos: number, bias: -1 | 1, defaultSide: -1 | 1): {pos: number, side: -1 | 1} {
  let res = cx.doc.resolve(pos), lowest = pos
  if (res.inText) {
    let text = res.parent.content[res.index].tag.param as string
    let off = bias > 0 ? findClusterBreak(text, res.inText - 1) : findClusterBreak(text, res.inText + 1, false)
    pos += off - res.inText
    if (off > 0 && off < text.length)
      return {pos, side: defaultSide}
    res = Pos.create(res.parent, pos, res.index + (off ? 1 : 0), 0)
  }
  // Scan first in direction bias, then the other one, looking for a
  // valid inline position, and tracking the lowest block pos between
  // the nearest barriers as fallback.
  for (let pass = 0; pass < 2; pass++) {
    let dir: -1 | 1 = !pass ? bias : -bias as -1 | 1, {parent, index} = res, curPos = pos
    for (;;) {
      if (parent.node.inlineContent) return {pos: curPos, side: defaultSide}
      if (index == (dir > 0 ? parent.content.length : 0)) {
        if (isBarrier(cx, parent.node) || !parent.parent) break
        lowest = curPos = curPos + dir
        index = parent.index + (dir > 0 ? 1 : 0)
        parent = parent.parent
      } else {
        let nextIndex = index + (dir > 0 ? 0 : -1), next = parent.content[nextIndex]
        if (next.isLeaf || isBarrier(cx, next)) break
        if (!parent.node.inlineContent && next.inlineContent)
          return {pos: curPos + dir, side: -dir as -1 | 1}
        parent = Pos.Plot.create(parent, next, curPos, nextIndex)
        index = dir > 0 ? 0 : next.content.length
        curPos += dir
      }
    }
  }
  return {pos: lowest, side: defaultSide}
}

function skipWord(cx: GardSelection.Context, start: number, side: -1 | 1, forward: boolean) {
  let last: {pos: number, side: -1 | 1} | null = null
  let block: TextblockMap | null = null
  for (let pos = start, visually = cx.config.visualCursorMotion;;) {
    if (pos < 0 || pos > cx.doc.length) return last
    if (block && (pos < block.start || pos > block.end)) {
      block = null
      side = forward ? -1 : 1
    }
    if (!block) {
      let textblock = cx.doc.resolve(pos).textblockParent
      block = textblock && TextblockMap.get(cx, textblock.start, textblock.node)
    }
    if (!block) {
      let next = scanNormalFrom(cx, pos, side, forward)
      if (!next) return last
      ;({pos, side} = next)
    } else if (visually) {
      let index = block.toIndex(pos), spanI: number, startIndex = index
      if (index == 0 && side < 0) { // Start of line.
        index = block.order[spanI = 0].side(false, block.ltr)
      } else if (index == block.text.length && side > 0) { // End of line
        index = block.order[spanI = block.order.length - 1].side(true, block.ltr)
      } else {
        spanI = BidiSpan.find(block.order, index, side)
      }
      if (index != startIndex) pos = block.fromIndex(index)
      let span = block.order[spanI]
      if (forward && index == span.side(true, block.ltr)) {
        if (spanI == block.order.length - 1) {
          pos = block.end + 1
          continue
        }
        span = block.order[++spanI]
        pos = block.fromIndex(span.side(false, block.ltr))
      } else if (!forward && index == span.side(false, block.ltr)) {
        if (!spanI) {
          pos = block.start - 1
          continue
        }
        span = block.order[--spanI]
        pos = block.fromIndex(span.side(true, block.ltr))
      }
      let dir: -1 | 1 = (span.ltr == block.ltr) == forward ? 1 : -1
      let group = groupAt(block, pos, dir)
      if (!group) {
        pos = forward ? block.end + 1 : block.start - 1
      } else {
        let end = dir < 0 ? Math.max(block.fromIndex(span.from), group.from) : Math.min(block.fromIndex(span.to), group.to)
        pos = end
        side = -dir as -1 | 1
        last = {pos, side}
        if (group.type == "word") return last
      }
    } else {
      let group = groupAt(block, pos, forward ? 1 : -1)
      if (!group) {
        pos = forward ? block.end + 1 : block.start - 1
      } else {
        pos = forward ? group.to : group.from
        side = forward ? -1 : 1
        last = {pos, side}
        if (group.type == "word") return last
      }
    }
  }
}

type GroupType = "word" | "space" | "other"

function charType(ch: string): GroupType | null {
  return ch == "\ufffc" ? null : /\s/.test(ch) ? "space" : /\p{L}|\p{N}/u.test(ch) ? "word" : "other"
}

// Find the word or group of all-whitespace/all-non-whitespace/letter
// characters at the given position and side, if any.
//
// When there is a group boundary precisely at the position, if bias
// is 0, prefer the side that has a word or, failing that,
// non-whitespace. Otherwise, only use the group at the given side.
export function groupAt(
  block: TextblockMap, pos: number, bias: -1 | 0 | 1
): {from: number, to: number, type: "word" | "space" | "other"} | null {
  let index = block.toIndex(pos)
  let typeBefore = index == 0  ? null : charType(block.text[index - 1])
  let typeAfter = index == block.text.length ? null : charType(block.text[index])
  let type: GroupType | null
  if (typeBefore == typeAfter || bias < 0) {
    type = typeBefore
  } else if (bias > 0) {
    type = typeAfter
  } else {
    type = typeBefore == "word" || typeAfter == "word" ? "word"
      : !typeBefore ? typeAfter : !typeAfter ? typeBefore : "other"
  }
  if (!type) return null

  if (type != "space" && (Intl as any).Segmenter) {
    let before = /[^\s\ufffc]*$/.exec(block.text.slice(0, index))!
    let after = /^[^\s\ufffc]*/.exec(block.text.slice(index))!
    let base = pos - before[0].length
    let segments = new (Intl as any).Segmenter(undefined, {granularity: "word"}).segment(before[0] + after[0])
    for (let seg of segments) if (seg.isWordLike) {

      let from = seg.index + base, to = from + seg.segment.length
      if (to >= pos && from <= pos && (!bias || (bias < 0 ? from < pos : to > pos)))
        return {from, to, type: "word"}
    }
  }

  let startI = index, endI = index
  while (startI > 0 && charType(block.text[startI - 1]) == type) startI--
  while (endI < block.text.length && charType(block.text[endI]) == type) endI++
  return startI < endI ? {from: pos - (index - startI), to: pos + (endI - index), type} : null
}
