import {Node, Mark, Leaf, Elt, ChangeSet, Attributes} from "wordgard/doc"
import {GardState, TextblockMap, BidiSpan} from "wordgard/state"
import {findClusterBreak} from "@marijn/find-cluster-break"
import {Widget, DecoElt, Decoration, DecoIterator, findChangedRanges, WrapperSource,
        renderWrapper, renderMarkWrapper, DecoSet, getDecoSet} from "./decoration"
import {eqArray} from "./util"
import {textRange, singleRect, DOMNode, rmDOM, isElt, isText} from "./dom"
import {separateChange, Changes, isEmpty} from "./changes"
import {type CompositionInfo} from "./input"
import {type Wordgard} from "./editor"

const LOG_update = false

export const enum TileFlag {
  None = 0,
  NodeInner = 0x1,
  PlotContent = 0x2,
  Spanning = 0x4,
  Wrapper = 0x8,
  Point = 0x10,
  PointBefore = 0x20,
  PointAfter = 0x40,
  PointSide = PointBefore | PointAfter,
  Composition = 0x80,
  Synced = 0x100, // Node has been synced. DOM content matches child list / text content, child array becomes read-only
  Atom = 0x200, // Composite tile whose length isn't determined by child length
  Uneditable = 0x400, // Tile's DOM is uneditable
  HasContent = 0x800, // EltTile whose elt has a content hole
  AfterContent = 0x1000, // Tiles that sit after their parent's content position
  ContentNotLast = 0x2000, // EltTile that has children with AfterContent flag
  Dirty = 0x4000, // DOM change observed in this node, must not reuse
}

const enum Orientation { Row, Col }

export class CoordPos {
  constructor(readonly pos: number, readonly target: number | null, readonly side: -1 | 1, readonly vertOutside: boolean) {}
  map(mapping: ChangeSet) {
    let target = this.target == null ? null : mapping.mapPos(this.target, 1, "after")
    return new CoordPos(mapping.mapPos(this.pos), target, this.side, this.vertOutside)
  }
  static create(pos: number, side: -1 | 1, target: number | null = null, vertOutside = false) {
    return new CoordPos(pos, target, side, vertOutside)
  }
}

export class TilePos {
  constructor(
    readonly tile: Tile,
    readonly offset: number,
    readonly pos: number
  ) {}

  get dom() { return this.tile.dom }
}

// Nodes in the view tree are called tiles. We're already using "node"
// for too many things. I know tiles don't generally nest recursively,
// but these do.

export abstract class Tile {
  parent: CompositeTile | null = null
  abstract children: Tile[]
  length = 0
  flags: TileFlag

  constructor(public dom: Element | Text, flags: number) {
    this.flags = flags & ~TileFlag.Synced
    dom.wgTile = this
  }

  get isAtom() { return false }
  get isNodeOuter() { return false }
  get isNodeInner() { return (this.flags & TileFlag.NodeInner) > 0 }
  get isNode() { return this.isNodeOuter || (this.flags & TileFlag.NodeInner) > 0 }
  get isPlotContent() { return (this.flags & TileFlag.PlotContent) > 0 }
  get isText() { return false }
  get isDoc() { return false }
  get isWrapper() { return (this.flags & TileFlag.Wrapper) > 0 }
  get isSpanning() { return false }
  get isComposition() { return (this.flags & TileFlag.Composition) > 0 }
  get isPoint() { return (this.flags & TileFlag.Point) > 0 }
  get tag(): Node.Tag | null { return null }

  posBeforeChild(child: Tile, ownStart = this.posAtStart): number {
    for (let i = 0, pos = ownStart;; i++) {
      let cur = this.children[i]
      if (cur == child) return pos
      pos += cur.length
    }
  }

  get posBefore() {
    return this.parent!.posBeforeChild(this)
  }

  get posAtStart() {
    return this.parent ? this.parent.posBeforeChild(this) + this.boundary : 0
  }

  get posAfter() {
    return this.posBefore + this.length
  }

  get posAtEnd() {
    return this.posAtStart + this.length - 2 * this.boundary
  }

  get boundary(): 0 | 1 { return 0 }

  get firstChild(): Tile | null {
    return this.children.length ? this.children[0] : null
  }

  get lastChild(): Tile | null {
    let last = this.children.length - 1
    return last < 0 ? null : this.children[last]
  }

  ignoreEvent(event: Event) { return false }

  get ignoreMutations() { return false }

  toString() { return this.dom.nodeName + (this.children.length ? `(${this.children})` : "") }

  abstract sync(): void

  connect() {
    for (let ch of this.children) ch.connect()
  }

  disconnect(reused?: Map<Tile, Reused>) {
    if (!reused || reused.get(this) != Reused.Full)
      for (let ch of this.children) ch.disconnect(reused)
  }

  nearestNode() {
    let tile: Tile = this
    while (!tile.tag) tile = tile.parent!
    return tile as Tile & {tag: Node.Tag}
  }

  markDirty() {
    if (!(this.flags & TileFlag.Dirty)) {
      this.flags |= TileFlag.Dirty
      this.parent?.markDirty()
    }
  }

  posAtCoords(state: GardState, x: number, y: number): CoordPos {
    let nodeTile = this.nearestNode()
    return nodeTile.posAtCoordsInner(nodeTile.posAtStart, state, x, y, null, Orientation.Col)
  }

  abstract posAtCoordsInner(start: number, state: GardState, x: number, y: number, textblock: TextblockMap | null,
                            orientation: Orientation): CoordPos

  static get(node: DOMNode) { return node.wgTile }
}

function checkSync(tile: Tile) {
  if ((tile.flags & TileFlag.Synced) && !(tile.flags & TileFlag.Dirty)) return false
  tile.flags |= TileFlag.Synced
  tile.flags &= ~TileFlag.Dirty
  return true
}

export class CompositeTile extends Tile {
  children: Tile[] = []
  declare dom: Element

  addChild(child: Tile) {
    if (this.flags & TileFlag.Synced) throw new Error("Cannot add to a synced tile")
    if ((this.flags & TileFlag.ContentNotLast) && !(child.flags & TileFlag.AfterContent)) {
      let i = this.children.length
      while (i > 0 && (this.children[i - 1].flags & TileFlag.AfterContent)) i--
      this.children.splice(i, 0, child)
    } else {
      this.children.push(child)
    }
    child.parent = this
  }

  putChild(child: Tile, index: number) { // Does not support text node merging. Only used for widgets
    this.children.splice(index, 0, child)
    child.parent = this
  }

  sync() {
    if (!checkSync(this)) return
    let len = this.boundary * 2
    for (let ch of this.children) {
      ch.sync()
      len += ch.length
    }
    if (!(this.flags & TileFlag.Atom)) this.length = len
    this.syncChildren()
  }

  syncChildren() {
    let prev: DOMNode | null = null, next: ChildNode | null = this.dom.firstChild
    for (let child of this.children) {
      if (child.dom.parentNode == this.dom) {
        while (next && next != child.dom) next = rmDOM(next)
      } else {
        this.dom.insertBefore(child.dom, next)
      }
      prev = child.dom
      next = prev.nextSibling
    }
    while (next) next = rmDOM(next)
  }

  posAtCoordsInner(start: number, state: GardState, x: number, y: number, textblock: TextblockMap | null,
                   orientation: Orientation): CoordPos {
    let {tag} = this, outerOrientation = orientation
    if (tag && tag.isPlot) {
      orientation = tag.type.orientation == "row" ? Orientation.Row : Orientation.Col
      if (tag.isTextblock) textblock = TextblockMap.get(state, start, start ? state.doc.plotAt(start - 1)! : state.doc)
      else if (tag.type.isBlock) textblock = null
    } else if (tag && tag.isText) {
      orientation = Orientation.Row
    }
    let result = this.isAtom || !this.children.length ? null
      : orientation == Orientation.Col ? this.posAtCoordsCol(start, state, x, y, textblock)
      : this.posAtCoordsRow(start, state, x, y, textblock)
    if (result) return result

    let rect = this.dom.getBoundingClientRect()
    let after = outerOrientation == Orientation.Row ? x > (rect.left + rect.right) / 2 : y > (rect.top + rect.bottom) / 2
    let target = this.tag && this.tag.type.isSelectable &&
      x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom ? start : null
    return CoordPos.create(start + (after ? this.length - 2 * this.boundary: 0), after ? -1 : 1, target)
  }

  // FIXME adopt the binary search trick from CodeMirror
  posAtCoordsRow(start: number, state: GardState, x: number, y: number, textblock: TextblockMap | null): CoordPos | null {
    let result = rowScan<Tile>(x, y, add => {
      for (let child of this.children) {
        if (child instanceof WidgetTile && !child.widget.type.inFlow) continue
        let rects, {dom} = child
        if (isElt(dom)) rects = dom.getClientRects()
        else if (isText(dom)) rects = textRange(dom, 0, dom.nodeValue!.length).getClientRects()
        else continue
        for (let i = 0; i < rects.length; i++) if (add(rects[i], child)) return
      }
    })
    if (!result) return null
    let {closest, rect} = result
    let pos = this.posBeforeChild(closest, start)
    // Special case when querying a position after/before the
    // first/last child in a textblock
    if (textblock && textblock.start == start && (x < rect.left || x > rect.right)) {
      let start = (x < rect.left) == textblock.ltr
      let span = start ? textblock.order[0] : textblock.order[textblock.order.length - 1]
      if (span.ltr != textblock.ltr && pos >= span.from + textblock.start && pos <= span.to + textblock.start)
        return start ? CoordPos.create(textblock.start, -1)
          : CoordPos.create(textblock.start + textblock.node.contentLength, 1)
    }

    if (closest.dom.nodeName == "BR") return CoordPos.create(pos, 1)
    if (closest.tag && closest.tag.isPlot && closest.tag.type.isInline) {
      if (x > rect.right) return CoordPos.create(pos + closest.length, -1)
      if (x < rect.left) return CoordPos.create(pos, 1)
    }
    return closest.posAtCoordsInner(pos + closest.boundary, state,
                                    x, Math.max(rect!.top, Math.min(rect!.bottom, y)),
                                    textblock, Orientation.Row)
  }

  posAtCoordsCol(
    start: number, state: GardState, x: number, y: number, textblock: TextblockMap | null
  ): CoordPos {
    let lastBot = -1
    for (let child of this.children) {
      if (child.isPoint || !isElt(child.dom)) continue
      let rect = child.dom.getBoundingClientRect()
      if (rect.top > y) return CoordPos.create(this.posBeforeChild(child, start), y > (lastBot + rect.top) / 2 ? 1 : -1)
      if (rect.bottom >= y) return child.posAtCoordsInner(this.posBeforeChild(child, start) + child.boundary, state,
                                                          x, y, textblock, Orientation.Col)
      lastBot = rect.bottom
    }
    return CoordPos.create(start + this.length - 2 * this.boundary, -1)
  }
}

// Algorithm for posAtCoords in row-layout elements (textblocks, block
// containers with orientation=row, and text nodes). Locates the
// closest element to the coordinates, prioritizing y closeness, and
// organizing things that overlap vertically into rows.
function rowScan<T>(
  x: number, y: number,
  scan: (rect: (rect: DOMRect, value: T) => boolean) => void,
  depth = 0
): {closest: T, rect: DOMRect} | null {
  if (depth > 1) return null
  let closest: T | null = null, closestDx = 1e8, closestRect: DOMRect | null = null as any
  let above: DOMRect | null = null as any, below: DOMRect | null = null as any
  scan((rect: DOMRect, value: T) => {
    if (rect.bottom < y) {
      if (!above || above.bottom < rect.bottom) above = rect
    } else if (rect.top > y) {
      if (!below || below.top > rect.top) below = rect
    } else {
      let dx = rect.left > x ? rect.left - x : rect.right < x ? x - rect.right : 0
      if (dx < closestDx) {
        closest = value
        closestDx = dx
        closestRect = rect
        return !dx
      }
    }
    return false
  })

  if (closestRect) {
    if (closestDx) {
      if (above && above.bottom > closestRect.top) return rowScan(x, above.bottom - 1, scan, depth + 1)
      if (below && below.top < closestRect.bottom) return rowScan(x, below.top + 1, scan, depth + 1)
    }
    return {closest: closest!, rect: closestRect}
  }
  let side: DOMRect | null = above && (!below || (y - above.bottom < below.top - y)) ? above : below
  if (!side) return null
  return rowScan(x, (side.top + side.bottom) / 2, scan, depth + 1)
}

export function ltrAt(state: GardState, pos: number, assoc: -1 | 1, textblock?: TextblockMap | null) {
  if (textblock === undefined) {
    let {textblockParent: block} = state.doc.resolve(pos)
    textblock = block ? TextblockMap.get(state, block.start, block.node) : null
  }
  if (!textblock) return state.textLTR
  let found = BidiSpan.find(textblock.order, textblock.toIndex(pos), assoc)
  return textblock.order[found].ltr
}

export class DocTile extends CompositeTile {
  declare dom: Element

  constructor(
    readonly state: GardState,
    dom: Element,
    readonly cursorWrapper: Mark.Set | null,
    readonly decoSet: DecoSet
  ) {
    super(dom, TileFlag.PlotContent)
  }

  static create(state: GardState, dom: Element, wg: Wordgard) {
    return new DocTile(state, dom, null, {points: new Map, ranges: new Map})
      .updateRanges(state, getDecoSet(state), [0, state.doc.length], wg)
  }

  get isDoc() { return true }

  get tag() { return this.state.doc.tag }

  update(state: GardState, changes: Changes, wg: Wordgard, composition?: CompositionInfo | null) {
    let decoSet = getDecoSet(state)
    let changed = findChangedRanges(this.state, this.decoSet, state, decoSet, changes)
    return this.updateRanges(state, decoSet, changed, wg, composition)
  }

  updateRanges(state: GardState, decoSet: DecoSet, changes: Changes, wg: Wordgard,
               composition?: CompositionInfo | null) {
    let wrapper = composition?.wrapCursor || null
    if (isEmpty(changes) && eqArray(wrapper, this.cursorWrapper))
      return this
    LOG_update && console.log(`updateRanges(${state.doc},`, changes, ",", composition, ")")
    if (composition) {
      let separated = separateChange(changes, composition.fromB, composition.toB)
      LOG_update && !separated && console.log("separateComposition failed")
      if (!separated) composition = null
      else changes = separated
    }
    let builder = new ContentUpdate(state, this, wg, new DecoIterator(state, decoSet), wrapper)
    if (composition?.target && Tile.get(composition.target))
      builder.reused.set(Tile.get(composition.target)!, Reused.DOM)
    for (let i = 0, posB = 0, startCovered = false; i < changes.length;) {
      let len = changes[i++], ins = changes[i++]
      LOG_update && console.log("section", len, ins, "new=" + builder.new, "old=" + builder.old.tile, "@", builder.old.index)
      if (composition && posB == composition.fromB && ins >= 0) {
        LOG_update && console.log("(composition)")
        if (!startCovered) builder.update(0, true)
        builder.composition(composition!, len)
        if (ins && (startCovered = i == changes.length || changes[i + 1] == -1)) builder.update(0, true)
      } else if (ins == -1) {
        startCovered = builder.keep(len, !startCovered, i == changes.length)
      } else if (ins == -2) {
        builder.update(len, !startCovered)
        startCovered = true
      } else {
        builder.replace(len, ins, !startCovered)
        startCovered = true
      }
      posB += ins >= 0 ? ins : len
    }
    let result = builder.finish()
    result.sync()
    if (wg.connected) {
      for (let ch of this.children) ch.disconnect(builder.reused)
      for (let tile of builder.toConnect) tile.widget.type.connect!(tile.widget.value, tile.dom)
    }
    LOG_update && console.log("/updateRanges " + result + " : " + result.dom.innerHTML)
    return result
  }

  nearest(dom: DOMNode, requireNode = false) {
    for (let cur: DOMNode | null = dom; cur; cur = cur.parentNode) {
      let elt = cur.wgTile
      if (elt && (!requireNode || elt.tag) && this.owns(elt)) return elt
    }
    return null
  }

  owns(elt: Tile) {
    for (;;) {
      if (elt == this) return true
      let {parent} = elt
      if (!parent) return false
      elt = parent
    }
  }

  nodeTile(pos: number) {
    let off = 0, parent: Tile = this
    search: for (;;) {
      for (let ch of parent.children) {
        let end = off + ch.length
        if (pos < end) {
          if (off == pos && ch.tag || ch instanceof TextTile) return ch
          parent = ch
          off += ch.boundary
          continue search
        }
        off = end
      }
      return null
    }
  }

  resolve(pos: number, side: -1 | 1 = -1) {
    // First find the parent plot or wrapper that contains this position
    let parent: Tile = this, i = 0
    search: for (let scan: Tile = this, off = 0;;) {
      for (let j = 0; j < scan.children.length && off <= pos; j++) {
        let ch = scan.children[j], end = off + ch.length
        if (scan == parent) {
          if (off == pos) i = j
          else if (pos == end) i = j + 1
        }
        if (!ch.isPoint &&
            ((ch.isPlotContent || ch.isNodeInner) && !ch.boundary ? pos >= off && pos <= end : pos > off && pos < end)) {
          if (ch instanceof TextTile) return new TilePos(ch, pos - off, pos)
          else if (ch.isAtom) { i = j; break search }
          scan = ch
          off += ch.boundary
          if (ch.isPlotContent || ch.isWrapper) parent = ch
          continue search
        }
        off = end
      }
      break
    }

    // Then make sure we're on the right side of nearby point and
    // node-inner structure
    adjust: for (;;) {
      if (i) {
        let before = parent.children[i - 1], parentBefore = parent, beforeI = i - 1
        while (before.isWrapper) {
          parentBefore = before
          before = before.children[beforeI = before.children.length - 1]
        }
        if (before.isNodeInner && (before.flags & TileFlag.AfterContent) || (before.flags & TileFlag.PointAfter)) {
          parent = parentBefore
          i = beforeI
          continue adjust
        }
      }
      if (i < parent.children.length) {
        let after = parent.children[i], parentAfter = parent, afterI = i
        while (after.isWrapper) {
          parentAfter = after
          after = after.children[afterI = 0]
        }
        if (after.isNodeInner && !(after.flags & TileFlag.AfterContent) || (after.flags & TileFlag.PointBefore)) {
          parent = parentAfter
          i = afterI + 1
          continue adjust
        }
      }
      break
    }

    // Finally, skip side-less widgets and enter/leave wrappers or
    // text tiles at the given side
    if (side < 0) {
      while (!i && parent.isWrapper) {
        i = parent.parent!.children.indexOf(parent)
        parent = parent.parent!
      }
      while (i) {
        let before = parent.children[i - 1]
        if (before.isPoint && !(before.flags & TileFlag.PointSide) && !before.isNodeInner) {
          i--
        } else if (before.isWrapper) {
          parent = before
          i = parent.children.length
        } else {
          if (before instanceof TextTile) {
            parent = before
            i = parent.length
          }
          break
        }
      }
    } else {
      while (parent.isWrapper && i == parent.children.length) {
        i = parent.parent!.children.indexOf(parent) + 1
        parent = parent.parent!
      }
      while (i < parent.children.length) {
        let after = parent.children[i]
        if (after.isPoint && !(after.flags & TileFlag.PointSide) && !after.isNodeInner) {
          i++
        } else if (after.isWrapper) {
          parent = after
          i = 0
        } else {
          if (after instanceof TextTile) {
            parent = after
            i = 0
          }
          break
        }
      }
    }

    return new TilePos(parent, i, pos)
  }

  posFromDOM(dom: DOMNode, offset: number, bias: -1 | 1 = -1) {
    let elt = this.nearest(dom)
    if (!elt)
      return this.dom.compareDocumentPosition(dom) & 4 /* following */ ? this.length : 0

    if (elt.isText) return elt.posAtStart + Math.min(offset, elt.length)
    if (elt.isAtom) return elt.posAtStart + (bias > 0 ? elt.length : 0)

    let domBefore, eltBefore: Tile | undefined
    if (dom == elt.dom) {
      domBefore = dom.childNodes[offset - 1]
    } else {
      while (dom.parentNode != elt.dom) dom = dom.parentNode!
      domBefore = dom.previousSibling
    }
    // Move positions at the very start or end of inline plots out of them
    if (elt.tag && elt.tag.type.isInline && elt.tag.isPlot && (!domBefore || !domBefore.nextSibling))
      return domBefore ? elt.posAfter : elt.posBefore

    while (domBefore && !((eltBefore = domBefore.wgTile) && eltBefore.parent == elt))
      domBefore = domBefore.previousSibling

    return domBefore ? elt.posBeforeChild(eltBefore!) + eltBefore!.length : elt.posAtStart
  }

  posBeforeDOM(dom: DOMNode) {
    let tile = this.nearest(dom)
    if (!tile) return null
    let pos = tile.posAtStart
    if (tile.dom != dom) for (let ch of tile.children) {
      if (ch.dom.compareDocumentPosition(dom) & 2 /* preceding */) break
      pos += ch.length
    }
    return pos
  }

  coordsForElement(pos: number): DOMRect | null {
    let tile = this.nodeTile(pos)
    if (!tile) return null
    if (tile instanceof TextTile) return textTileRect(tile, pos - tile.posBefore)
    return (tile.dom as Element).getBoundingClientRect()
  }
}

function textTileRect(tile: TextTile, offset: number) {
  return textRange(tile.dom, offset, findClusterBreak(tile.text, offset)).getBoundingClientRect()
}

export class EltTile extends CompositeTile {
  declare dom: Element
  declare parent: CompositeTile

  constructor(readonly elt: DecoElt, readonly _tag: Node.Tag | null, flags: number, length: number, dom: Element) {
    super(dom, flags)
    this.length = length
  }

  get isSpanning() { return (this.flags & TileFlag.Spanning) > 0 }
  get isNodeOuter() { return !!this.tag }
  get isAtom() { return !!this._tag && (this.flags & TileFlag.Atom) > 0 }
  get boundary() { return this._tag && !(this.flags & TileFlag.Atom) ? 1 : 0 }
  get tag() { return this._tag }

  get contentTile(): EltTile | null {
    if (!(this.flags & TileFlag.HasContent)) return null
    for (let ch of this.children) if (ch.isNodeInner && (ch.flags & TileFlag.HasContent)) return (ch as EltTile).contentTile
    return this
  }

  static of(elt: DecoElt, tag: Node.Tag | null, flags: number, length: number, dom?: Element | null) {
    if (elt.hasContent) {
      flags |= TileFlag.HasContent
      if (elt.children.length > 1) {
        let zero = elt.children.indexOf(0)
        if (zero > -1 && zero < elt.children.length - 1) flags |= TileFlag.ContentNotLast
      }
    }
    return new EltTile(elt, tag, flags, length, dom || elt.outerDOM())
  }
}

function setUneditable(dom: Element | Text) {
  if (!isElt(dom)) {
    let span = document.createElement("span")
    span.appendChild(dom)
    dom = span
  }
  let cur = (dom as HTMLElement).contentEditable
  if (cur == "false") return true
  if (cur != "inherit" || /^(br|hr|img|input|wbr)$/i.test(dom.nodeName)) return false
  ;(dom as HTMLElement).contentEditable = "false"
  return true
}

export class WidgetTile extends Tile {
  constructor(
    readonly widget: Widget<any>,
    readonly _tag: Node.Tag | null,
    flags: TileFlag,
    dom: Element | Text,
    length: number = 0
  ) {
    super(dom, flags)
    this.length = length
  }

  get isNodeOuter() { return !!this._tag }
  get isAtom() { return true }
  get tag() { return this._tag }

  get children() { return noChildren }

  ignoreEvent(event: Event) { return !this.widget.type.propagateEvent(event) }

  get ignoreMutations() { return !this.widget.type.editable }

  sync() { checkSync(this) }

  connect() {
    this.widget.type.connect?.(this.widget.value, this.dom)
  }

  disconnect(reused?: Map<Tile, Reused>) {
    if (!reused || reused.get(this) != Reused.Full)
      this.widget.type.disconnect?.(this.widget.value, this.dom)
  }

  toString() {
    return this.widget.type == Widget.editableText || this.widget.type == Widget.text
      ? JSON.stringify(this.widget.value) : super.toString()
  }

  posAtCoordsInner(start: number, state: GardState, x: number, y: number,
                   textblock: TextblockMap | null, orientation: Orientation): CoordPos {
    if (!this.tag) return CoordPos.create(start, 1)
    let rect = isElt(this.dom) ? this.dom.getBoundingClientRect()
      : textRange(this.dom as Text, 0, this.length).getBoundingClientRect()
    let after = orientation == Orientation.Col ? y > (rect.top + rect.bottom) / 2
      : (x < (rect.left + rect.right) / 2) == ltrAt(state, start, 1, textblock)
    return after ? CoordPos.create(start + this.length - 2 * this.boundary, -1, start) : CoordPos.create(start, 1, start)
  }
}

export class TextTile extends Tile {
  declare dom: Text

  constructor(public text: string, dom: Text, flags: TileFlag = TileFlag.None) {
    super(dom, flags)
    this.length = text.length
  }

  get children() { return noChildren }

  get isText() { return true }
  get isNodeOuter() { return true }
  get isAtom() { return true }

  sync() {
    if (!checkSync(this)) return
    if (this.dom.nodeValue != this.text) this.dom.nodeValue = this.text
  }

  toString() { return JSON.stringify(this.text) }

  posAtCoordsInner(start: number, state: GardState, x: number, y: number,
                   textblock: TextblockMap | null, orientation: Orientation): CoordPos {
    let {closest, rect} = rowScan<number>(x, y, add => {
      for (let i = 0; i < this.length;) {
        let end = findClusterBreak(this.text, i)
        let rect = singleRect(textRange(this.dom, i, end), 1, true)
        if (rect.top == rect.bottom) continue
        if (add(rect, i)) break
        i = end
      }
    })!
    let pos = start + closest
    let after = (x > (rect.left + rect.right) / 2) == ltrAt(state, pos, 1, textblock)
    if (after) return CoordPos.create(start + findClusterBreak(this.text, closest), -1)
    else return CoordPos.create(pos, 1)
  }

  static of(text: string) {
    return new TextTile(text, document.createTextNode(text))
  }
}

const noChildren: Tile[] = []

interface TileWalker {
  enter(tile: EltTile): void
  skip(tile: Tile, from: number, to: number): void
  leave(tile: EltTile): void
}

// Used to track the previous tree during an update.
class TilePointer {
  // In most tiles, index is a child position. In text nodes, it is a
  // character offset, and in atoms (with length > 1), a position
  // offset.
  constructor(readonly tile: Tile, readonly index: number, readonly parent: TilePointer | null) {}

  walk(dist: number, side: -1 | 1, walker?: TileWalker) {
    let {tile, index, parent} = this, nodeBoundary = 0 // 1=entering, 2=leaving
    for (;;) {
      if (!dist && side < 0 && !nodeBoundary) break
      if (tile.isAtom) {
        if (!dist) break
        nodeBoundary = 0
        let left = tile.length - index
        if (dist >= left) {
          dist -= left
          if (left && walker) walker.skip(tile, index, tile.length)
          ;({tile, index, parent} = parent!)
          index++
        } else {
          if (walker) walker.skip(tile, index, index + dist)
          index += dist
          dist = 0
        }
      } else if (index == tile.children.length) {
        if (!dist && (tile.isDoc || nodeBoundary != 2 && tile.isNode)) break
        if (walker) walker.leave(tile as EltTile)
        nodeBoundary = tile.isNodeInner ? 2 : 0
        dist -= tile.boundary
        ;({tile, index, parent} = parent!)
        index++
      } else {
        let next = tile.children[index]
        if (nodeBoundary == 1 && !next.isNodeInner) {
          nodeBoundary = 0
          if (side < 0 && !dist) break
        }
        if (!dist && next.isNodeInner && !nodeBoundary) break
        if (next.length < dist || next.length == dist && (next.isPoint || next.boundary)) {
          if (walker) walker.skip(next, 0, next.length)
          dist -= next.length
          index++
          if (!next.isNodeInner) nodeBoundary = 0
        } else {
          if (next.isNodeOuter && !dist) break
          if (walker && !next.isAtom) walker.enter(next as EltTile)
          dist -= next.boundary
          parent = tile == this.tile && index == this.index ? this : new TilePointer(tile, index, parent)
          tile = next
          index = 0
          nodeBoundary = next.isNode ? 1 : 0
        }
      }
    }
    return tile == this.tile && index == this.index ? this : new TilePointer(tile, index, parent)
  }

  tileAfter() {
    let {tile, index} = this
    if (tile.isAtom) return tile
    for (; index < tile.children.length; index++) {
      let next = tile.children[index]
      // Skip widget type injected by tile builder
      if (!(next instanceof WidgetTile && (next.widget == Widget.blockImg || next.widget == Widget.br)))
        return next
    }
    return null
  }

  matchingWrapper(elt: DecoElt, spanning: boolean, reused: Map<Tile, Reused>) {
    let best: EltTile | undefined, bestScore = 0
    let start = this.tile.isText ? this.parent! : this
    for (let {tile, parent} = start; !(tile.isNode || tile.isDoc); {tile, parent} = parent!) {
      let wrap = tile as EltTile
      if (reused.has(wrap) || wrap.elt.tagName != elt.tagName || wrap.isSpanning != spanning) continue
      let score = Attributes.compare(wrap.elt.attrs, elt.attrs)
      if (!best || bestScore < score) {
        best = wrap
        bestScore = score
      }
    }
    if (!best) return null
    if (bestScore < 0) updateAttributes(best.dom, best.elt.attrs, elt.attrs)
    reused.set(best, Reused.DOM)
    return best.dom
  }

  matchingWidget(widget: Widget<any>, sideFlag: number, reused: Map<Tile, Reused>) {
    let {index, tile, parent} = this
    if (!tile.isAtom) for (;;) {
      if (!index) {
        if (!parent || (tile instanceof EltTile ? tile.tag : !(tile instanceof TextTile))) break
        ;({index, tile, parent} = parent)
      } else {
        if (tile instanceof TextTile) break
        let before = tile.children[--index]
        if (!before.isPoint) break
        if (!reused.has(before) && before instanceof WidgetTile && before.widget.eq(widget) &&
            (before.flags & TileFlag.PointSide) == sideFlag && !(before.flags & TileFlag.Dirty)) {
          reused.set(before, Reused.Full)
          return before
        }
      }
    }
    return null
  }
}

const enum Reused { Full = 1, DOM = 2 }

// Tile tree updates are driven by the document changes + detected
// decoration-initiated changes. The map for an update is in the shape
// of a series of sections (see changes.ts) similar, but not
// identical, to the sections kept in change sets.
//
// A given range is either redrawn entirely (when replaced), updated
// (when changed somehow, but still having the same structure), or
// kept (entirely unchanged). The former two work similarly, except
// that updates walk the old tile tree along with the newly generated
// content, and try to reuse DOM nodes when possible. The latter just
// walks the old tile tree and adds parts of it to the new one. The
// initial draw is treated as a replace of the entire document
// starting with an empty tile tree.
//
// The way content for a given replaced or updated range is created is
// determined by `DecoIterator` from decoration.ts, which walks the
// content tree along with the provided decorations, and emits
// information about the shape of the content.
//
// A node's "inner structure" (any additional elements or widgets that
// are part of its shape) is handled by the drawing of the node's
// opening token. The replace/update code eagerly draws it when
// drawing the start of the node, the keep code eagerly copies it when
// entering such a node, and ignores it in the rest of the walk
// through the old tree.

class ContentUpdate {
  old: TilePointer
  new: CompositeTile
  // Current position in the new document
  posB = 0
  reused = new Map<Tile, Reused>()
  keepWalker: TileWalker
  toConnect: WidgetTile[] = []
  partialNode: {tag: Node.Tag, length: number, shape: Decoration.Shape, wrappers: number, reuse: Tile | null} | null = null

  constructor(
    readonly state: GardState,
    old: DocTile,
    readonly wg: Wordgard,
    readonly deco: DecoIterator,
    cursorWrapper: Mark.Set | null
  ) {
    this.old = new TilePointer(old, 0, null)
    this.new = new DocTile(state, old.dom as Element, cursorWrapper, deco.decoSet)
    this.keepWalker = {
      enter: tile => {
        let span = tile.isSpanning && this.enterSpanning(tile.elt)
        if (span) {
          this.new = span
        } else if (!tile.isNodeInner) { // Ignore node inner structure
          let copy = this.copyEltStructure(tile)
          this.new.addChild(copy)
          this.new = copy.contentTile!
        }
      },
      leave: tile => {
        if (tile.isWrapper) {
          for (let scan = this.new, i = 0;;) {
            if (!scan.isWrapper) break
            if ((scan as EltTile).elt.eq(tile.elt) && scan.isSpanning == tile.isSpanning) {
              for (let j = 0; j <= i; j++) this.up()
              break
            }
            if (!scan.parent) break
            scan = scan.parent
          }
        } else if (tile.isNodeOuter) {
          this.leaveNode()
          this.leaveWrappers()
        }
      },
      skip: (tile, from, to) => {
        if (tile.isNodeInner) { // Node inner structure is handled when the node is entered
        } else if (!(tile instanceof TextTile)) {
          if (!from && to == tile.length) {
            this.reused.set(tile, Reused.Full)
            this.new.addChild(tile)
          } else if (from == 0) {
            let wrappers = 0
            for (let w: Tile | null = this.new; w && w.isWrapper; w = w.parent) wrappers++
            let shape = tile instanceof EltTile ? tile.elt : tile instanceof WidgetTile ? tile.widget : null
            if (!shape || !tile.tag) throw new Error("Unexpected atom tile")
            this.partialNode = {tag: tile.tag, length: to - from, reuse: tile, shape, wrappers}
          } else {
            if (!this.partialNode) throw new Error("Missing partial node")
            if (to == tile.length) {
              let {tag, length, shape, reuse} = this.partialNode
              this.partialNode = null
              this.new.addChild(this.buildNodeShape(tag, length + (to - from), shape, reuse))
            } else {
              this.partialNode.length += to - from
            }
          }
        } else if (this.new.lastChild instanceof TextTile && !this.new.lastChild.isComposition) {
          this.addText(tile.text.slice(from, to))
        } else if (!from && to == tile.text.length && !(tile.flags & TileFlag.Dirty) && !this.reused.has(tile)) {
          this.reused.set(tile, Reused.Full)
          this.new.addChild(tile)
        } else if (!this.reused.has(tile)) {
          this.reused.set(tile, Reused.DOM)
          this.new.addChild(new TextTile(tile.text.slice(from, to), tile.dom))
        } else {
          this.new.addChild(TextTile.of(tile.text.slice(from, to)))
        }
      }
    }
  }

  keep(len: number, includeStart: boolean, includeEnd: boolean) {
    // Update has changed the atomicity of the we're starting in
    if (!!this.partialNode != (this.old.tile.isAtom && !this.old.tile.isText)) {
      let dist = Math.min(len, this.partialNode
        ? this.state.doc.nodeAt(this.posB - this.partialNode.length)!.length - this.partialNode.length
        : this.old.tile.length - this.old.index)
      this.replace(dist, dist, includeStart)
      if (dist == len) return true
      includeStart = false
      len -= dist
    }
    this.keepCheckEnd(len, includeStart, includeEnd)
    return includeEnd
  }

  keepCheckEnd(len: number, includeStart: boolean, includeEnd: boolean) {
    let cut: number[] = [], end = this.posB + len
    // Compare this.old and this.new to find node tiles whose tag
    // changed and who have end widgets and whose end is inside the
    // kept range.
    if (this.deco.endWidgets) for (let nw: CompositeTile = this.new, {tile, index, parent} = this.old, pos = this.posB; pos < end;) {
      if (tile.isAtom) {
        pos += tile.length - index
        ;({tile, index, parent} = parent!)
        index++
      } else if (index < tile.children.length) {
        pos += tile.children[index].length
        index++
      } else {
        if (tile.tag) {
          while (!nw.tag && nw.parent) nw = nw.parent
          if (!nw.parent) break
          if (!nw.tag!.eq(tile.tag) &&
              (this.deco.hasEndWidget(tile.tag.type) || this.deco.hasEndWidget(nw.tag!.type)))
            cut.push(pos)
          nw = nw.parent
          if (!nw) break
          pos++
        }
        if (!parent) break
        ;({tile, index, parent} = parent)
        index++
      }
    }
    // Split the kept range at such points, emitting update calls for
    // them, so that the widgets can be redrawn.
    for (let i = cut.length; i;) {
      let from = cut[--i], to = Math.min(from + 1, includeEnd ? end : end - 1)
      while (i && cut[i - 1] == from - 1) { from--; i-- }
      if (from > this.posB) this.keepInner(from - this.posB, includeStart, false)
      this.update(to - from, true)
      includeStart = false
      len = end - to
    }
    if (len) this.keepInner(len, includeStart, includeEnd)
  }

  keepInner(len: number, includeStart: boolean, includeEnd: boolean) {
    if (!includeStart) {
      this.old = this.old.walk(0, 1)
      this.openOldWrappers()
    }
    this.old = this.old.walk(len, includeEnd ? 1 : -1, this.keepWalker)
    this.posB += len
  }

  replace(len: number, ins: number, includeStart: boolean) {
    let start = this.old.walk(0, 1), end = this.old = start.walk(len, 1)
    this.build(ins, false, includeStart, start, end)
  }

  update(len: number, includeStart: boolean) {
    this.old = this.old.walk(0, 1)
    this.build(len, true, includeStart)
  }

  composition(composition: CompositionInfo, lenA: number) {
    this.leaveWrappers()
    if (!composition.target) {
      for (let mark of composition.wrapCursor!) if (mark.type.element) {
        this.openWrapper(renderMarkWrapper(mark), mark.spanning, false)
      }
      this.new.addChild(new WidgetTile(Widget.img, null, TileFlag.Point | TileFlag.PointBefore, Widget.img.render(this.wg)))
      return
    }
    let found: EltTile[] = []
    for (let parent = composition.target.parentNode; parent; parent = parent.parentNode) {
      let tile = parent.wgTile
      if (!tile) {
        let elt = Elt.create(parent.nodeName.toLowerCase(), takeAttributes(parent as Element), Elt.hole)
        tile = new EltTile(elt, null, 0, 0, parent as Element)
      } else if (tile.isNode || tile.isDoc) {
        break
      }
      found.push(tile as EltTile)
    }
    for (let i = found.length - 1; i >= 0; i--) {
      let tile = found[i]
      if (tile.isSpanning && this.enterSpanning(tile.elt)) {
      } else {
        if (tile.isSpanning && this.reused.has(tile)) {
          let owner = tile.dom.wgTile
          if (owner && owner != tile) owner.dom = (owner as EltTile).elt.outerDOM()
        } else {
          this.reused.set(tile, Reused.DOM)
        }
        tile = EltTile.of(tile.elt, null, tile.flags, 0, tile.dom)
        this.new.addChild(tile)
        this.new = tile
      }
    }
    this.new.addChild(new TextTile(composition.text, composition.target, TileFlag.Composition))
    this.old = this.old.walk(lenA, 1)
    this.posB += composition.text.length
  }

  build(len: number, reuse: boolean, includeStart: boolean, startOld?: TilePointer, endOld?: TilePointer) {
    this.leaveWrappers()
    let start = this.posB, end = this.posB + len
    this.deco.walk(start, includeStart, end, {
      enter: (node, elt, wrappers) => {
        this.openWrappers(wrappers, reuse)
        let tile = this.buildNodeShape(node.tag, node.length, elt, reuse ? this.old.tileAfter() : null) as EltTile
        this.new.addChild(tile)
        this.new = tile.contentTile!
        if (!this.new) throw new Error("Non-atom node rendered without hole")
        if (reuse) this.old = this.old.walk(1, 1)
        this.posB++
      },
      leave: () => {
        this.leaveNode()
        if (reuse) this.old = this.old.walk(1, 1)
        this.posB++
      },
      node: (node, shape, wrappers, partial) => {
        this.openWrappers(wrappers, reuse)
        let wrapCount = wrappers.length
        if (node.is(Leaf.Text)) {
          while (shape instanceof Elt) {
            this.openWrapper(Elt.create(shape.tagName, shape.attrs, Elt.hole), true, reuse)
            wrapCount++
            shape = shape.children[0] as Decoration.Shape
          }
          let next = (reuse || this.posB == start) && !(this.new.lastChild instanceof TextTile) && this.old.tileAfter()
          if (!(next instanceof TextTile) || this.reused.has(next)) {
            this.addText(node.param)
          } else if (next.text == node.param && !(next.flags & TileFlag.Dirty)) {
            this.reused.set(next, Reused.Full)
            this.new.addChild(next)
          } else {
            this.reused.set(next, Reused.DOM)
            this.new.addChild(new TextTile(node.param, next.dom))
          }
        } else if (partial != null) {
          this.partialNode = {tag: node.tag, length: partial, shape, wrappers: wrapCount, reuse: reuse ? this.old.tileAfter() : null}
          if (reuse) this.old = this.old.walk(partial, 1)
          this.posB += partial
          return
        } else {
          this.new.addChild(this.buildNodeShape(node.tag, node.length, shape, reuse ? this.old.tileAfter() : null))
        }
        for (let i = 0; i < wrapCount; i++) this.up()
        if (reuse) this.old = this.old.walk(node.length, 1)
        this.posB += node.length
      },
      nodePart: (node, length, done) => {
        if (!this.partialNode) throw new Error("Continuing unknown partial node")
        this.posB += length
        this.partialNode.tag = node.tag
        if (reuse) this.old = this.old.walk(length, 1)
        if (done) {
          let {tag, shape, wrappers, reuse} = this.partialNode
          this.partialNode = null
          this.new.addChild(this.buildNodeShape(tag, node.length, shape, reuse))
          for (let i = 0; i < wrappers; i++) this.up()
        } else {
          this.partialNode.length += length
        }
      },
      widget: (widget, side) => {
        let sideFlag = side < 0 ? TileFlag.PointBefore : side > 0 ? TileFlag.PointAfter : 0
        let tile = reuse ? this.old.matchingWidget(widget, sideFlag, this.reused)
          : startOld && this.posB == start ? startOld.matchingWidget(widget, sideFlag, this.reused)
          : endOld && this.posB == end ? endOld.matchingWidget(widget, sideFlag, this.reused)
          : null
        if (!tile) {
          let dom = widget.render(this.wg)
          let flags = TileFlag.Point | sideFlag
          if (!widget.type.editable && setUneditable(dom))
            flags |= TileFlag.Uneditable
          tile = new WidgetTile(widget, null, flags, dom)
          if (widget.type.connect) this.toConnect.push(tile)
        }
        this.new.addChild(tile)
      }
    })
  }

  findReusableTile(shape: Decoration.Shape, reuse: Tile | readonly Tile[] | null, strict: boolean): Tile | null {
    if (reuse instanceof EltTile) {
      if (shape instanceof Elt && reuse.elt.tagName == shape.tagName && !this.reused.has(reuse) &&
          (!strict || Attributes.eq(reuse.elt.attrs, shape.attrs)))
        return reuse
      for (let ch of reuse.children) if (ch instanceof EltTile && ch.isNodeInner) {
        let found = this.findReusableTile(shape, ch, strict)
        if (found) return found
      }
      return this.findReusableTile(shape, reuse.children, strict)
    } else if (reuse instanceof WidgetTile && shape instanceof Widget &&
               !this.reused.has(reuse) && shape.eq(reuse.widget)) {
      return reuse
    } else if (Array.isArray(reuse)) {
      for (let tile of reuse) if (tile.isNodeInner) {
        let found = this.findReusableTile(shape, tile, strict)
        if (found) return found
      }
    }
    return null
  }

  // tag is null when building inner node structure
  buildNodeShape(tag: Node.Tag | null, length: number,
                 shape: Decoration.Shape, reuse: Tile | readonly Tile[] | null,
                 inEditable = true, afterContent = TileFlag.None) {
    if (shape instanceof Elt) {
      let flags = (tag ? (shape.hasContent ? TileFlag.None : TileFlag.Atom)
        : TileFlag.NodeInner | (shape.hasContent ? TileFlag.None : TileFlag.Point)) | afterContent
      if (inEditable && !shape.hasContent) {
        let contentEd = Attributes.get(shape.attrs, "contenteditable")
        if (contentEd == null && !/^(br|hr|img|input|wbr)$/i.test(shape.tagName)) {
          shape = Elt.create(shape.tagName, Attributes.merge(shape.attrs, ["contenteditable", "false"]), shape.children)
          flags |= TileFlag.Uneditable
        } else if (contentEd == "false") {
          flags |= TileFlag.Uneditable
        }
        inEditable = false
      }
      let reusable, dom: Element | undefined, strict = true
      if (reusable = this.findReusableTile(shape, reuse, strict) || this.findReusableTile(shape, reuse, strict = false)) {
        this.reused.set(reusable, Reused.DOM)
        dom = reusable.dom as Element
        if (reusable.flags & TileFlag.Dirty)
          updateAttributes(dom, takeAttributes(reusable.dom as Element), shape.attrs)
        else if (!strict)
          updateAttributes(dom, (reusable as EltTile).elt.attrs, shape.attrs)
      }
      let tile = EltTile.of(shape, tag, flags, tag ? length : 0, dom)
      let afterContentInner = TileFlag.None
      for (let ch of shape.children) {
        if (ch === 0) {
          afterContentInner = TileFlag.AfterContent
          tile.flags |= TileFlag.PlotContent
        } else {
          tile.addChild(this.buildNodeShape(null, 0, typeof ch == "string" ? Widget.text.of(ch) : ch,
                                            reusable ? reusable.children : reuse, inEditable, afterContentInner))
        }
      }
      return tile
    } else { // Widget
      let reusable, dom: Element | Text | undefined
      if (reusable = this.findReusableTile(shape, reuse, false)) {
        this.reused.set(reusable, Reused.DOM)
        dom = reusable.dom
      } else {
        dom = shape.render(this.wg)
      }
      let flags = (tag ? TileFlag.Atom : TileFlag.Point | TileFlag.NodeInner) | afterContent
      if (inEditable && !shape.type.editable && setUneditable(dom))
        flags |= TileFlag.Uneditable
      let tile = new WidgetTile(shape, tag, flags, dom, tag ? length : 0)
      if (shape.type.connect) this.toConnect.push(tile)
      return tile
    }
  }

  copyEltStructure(tile: EltTile) {
    this.reused.set(tile, Reused.DOM)
    let copy = EltTile.of(tile.elt, tile.tag, tile.flags, tile.boundary * 2, tile.dom)
    for (let child of tile.children) if (child.isNodeInner) {
      if (child.flags & TileFlag.HasContent) {
        copy.addChild(this.copyEltStructure(child as EltTile))
      } else {
        this.reused.set(child, Reused.Full)
        copy.addChild(child)
      }
    }
    return copy
  }

  ensureHackNodes() {
    if (this.new.isPlotContent || this.new.isWrapper) {
      let {tag} = this.new.nearestNode()
      if (this.new.isPlotContent && tag.isPlot && (tag.isTextblock || tag.type.isInline))
        this.ensureTrailingHackNode(this.new)
      if (tag.isPlot && !tag.inlineContent)
        this.ensureBlockSeparators(this.new)
    }
  }

  ensureTrailingHackNode(target: CompositeTile) {
    // Textblocks get a trailing <br> if necessary
    let hasHack = -1, needsHack = true
    for (let parent = target, i = parent.children.length;;) {
      if (i > 0) {
        let next = parent.children[--i]
        if (next.isNodeInner || next instanceof WidgetTile && !next.widget.type.inFlow) {
        } else if (next instanceof WidgetTile && next.widget == Widget.br && parent == target) {
          hasHack = i
        } else if (next.dom.nodeName == "BR") {
          break
        } else if (next instanceof CompositeTile && !next.isAtom) {
          parent = next
          i = parent.children.length
        } else {
          needsHack = false
          break
        }
      } else if (parent == target) {
        break
      } else {
        i = parent.parent!.children.indexOf(parent)
        parent = parent.parent!
      }
    }

    if (hasHack > -1) {
      if (!needsHack) target.children.splice(hasHack, 1)
    } else if (needsHack) {
      target.addChild(new WidgetTile(Widget.br, null, TileFlag.Point | TileFlag.PointAfter, Widget.br.render(this.wg)))
    }
  }

  // These are added to prevent Chrome and WebKit from turning off
  // editing when the cursor lands between two uneditable block
  // elements (#108).
  ensureBlockSeparators(target: CompositeTile) {
    for (let i = 0, prev: Tile | null = null;; i++) {
      let next = i == target.children.length ? null : target.children[i]
      if (next && next.isNodeInner) continue
      if (!next && !prev) break
      if ((next || prev) &&
          (!next || ((next.flags & TileFlag.Uneditable) && !(next.flags & TileFlag.PointBefore))) &&
          (!prev || ((prev.flags & TileFlag.Uneditable) && !(prev.flags & TileFlag.PointAfter)))) {
        let widget = new WidgetTile(Widget.blockImg, null, TileFlag.Point | TileFlag.PointAfter,
                                    Widget.blockImg.render(this.wg))
        target.putChild(widget, i++)
      }
      if (!next) break
      prev = next
    }
  }

  up() {
    this.ensureHackNodes()
    this.new = this.new.parent!
  }

  leaveNode() {
    for (let inNode = true;;) {
      if (!inNode && (this.new.isNode || this.new.isDoc)) break
      if (inNode && this.new.isNodeOuter) inNode = false
      this.up()
    }
  }

  leaveWrappers() {
    while (!(this.new.isNode || this.new.isDoc)) this.up()
  }

  openWrappers(wrappers: readonly WrapperSource[], reuse: boolean) {
    for (let src of wrappers) {
      this.openWrapper(renderWrapper(src), src.spanning, reuse)
    }
  }

  openOldWrappers() {
    let found: EltTile[] | undefined
    let start = this.old.tile.isText ? this.old.parent! : this.old
    for (let {tile, parent} = start; !tile.isNode && !tile.isDoc; {tile, parent} = parent!) {
      ;(found || (found = [])).push(tile as EltTile)
    }
    if (found) for (let i = found.length - 1; i >= 0; i--) {
      this.openWrapper(found[i].elt, found[i].isSpanning, true)
    }
  }

  openWrapper(elt: DecoElt, spanning: boolean, reuse: boolean) {
    let span = spanning && this.enterSpanning(elt)
    if (span) {
      this.new = span
    } else {
      let match = reuse ? this.old.matchingWrapper(elt, spanning, this.reused) : null
      let tile = EltTile.of(elt, null, TileFlag.Wrapper | (spanning ? TileFlag.Spanning : 0), 0, match)
      this.new.addChild(tile)
      this.new = tile
    }
  }

  enterSpanning(elt: DecoElt) {
    let cur = this.new
    for (let i = cur.children.length - 1; i >= 0; i--) {
      let prev = cur.children[i] as EltTile
      if (prev.isPoint) continue
      if (!prev.isSpanning || !prev.elt.eq(elt)) break
      // If this is a node from the old tree, copy it
      if (prev.flags & TileFlag.Synced) {
        let copy = cur.children[i] = EltTile.of(elt, null, prev.flags, 0, prev.dom)
        for (let ch of prev.children) copy.addChild(ch)
        prev = copy
        prev.parent = cur
      }
      // Move any point tiles after the wrapper into it
      for (let j = i + 1; j < cur.children.length; j++) {
        prev.addChild(cur.children[j])
        cur.children.splice(j, 1)
      }
      return prev
    }
    return null
  }

  addText(text: string) {
    let last = this.new.lastChild
    if (!(last instanceof TextTile) || last.isComposition) {
      this.new.addChild(TextTile.of(text))
    } else if (last.flags & TileFlag.Synced) {
      this.new.children.pop()
      this.new.addChild(new TextTile(last.text + text, last.dom))
      this.reused.set(last, Reused.DOM)
    } else {
      last.text += text
      last.length += text.length
    }
  }

  finish() {
    while (!(this.new instanceof DocTile)) this.up()
    this.ensureHackNodes()
    return this.new
  }
}

function takeAttributes(elt: Element): Attributes {
  let attrs: string[] = []
  for (let i = 0; i < elt.attributes.length; i++) {
    let {name, value} = elt.attributes[i]
    Attributes.push(attrs, name, value)
  }
  return attrs.length ? attrs : Attributes.none
}

export function updateAttributes(dom: Element, a: Attributes, b: Attributes) {
  let changed = false
  for (let iA = 0, iB = 0;;) {
    let match = false
    if (iA < a.length && iB < b.length && a[iA] == b[iB]) {
      if (a[iA + 1] != b[iB + 1]) dom.setAttribute(b[iB], b[iB + 1])
      else match = true
      iA += 2; iB += 2
    } else if (iA < a.length && (iB == b.length || a[iA] < b[iB])) {
      dom.removeAttribute(a[iA])
      iA += 2
    } else if (iB < b.length) {
      dom.setAttribute(b[iB], b[iB + 1])
      iB += 2
    } else {
      break
    }
    if (!match) changed = true
  }
  return changed
}
