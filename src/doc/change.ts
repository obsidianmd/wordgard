import {Plot, Node, Leaf} from "./node"
import {Mark, subtractSet, addSet} from "./mark"
import {Schema} from "./schema"
import {Slice, SliceWalker, Token} from "./slice"
import {Pos} from "./pos"
import {validate, compareDeep, eqArray, none} from "./helper"
import {ValidationError} from "./error"

class BuildContext {
  children: Plot[] = []
  constructor(readonly tag: Plot.Tag, readonly parent: BuildContext | null) {}
}

const noTokens = Slice.empty.content

class Builder implements Pos.Walker, SliceWalker {
  stack: BuildContext
  modifications: readonly Modification[] | null = null
  schema: Schema

  constructor(doc: Plot.Doc) {
    this.schema = doc.schema
    this.stack = new BuildContext(doc.tag, null)
  }

  add(node: Node) {
    if (this.modifications) {
      if (node.isPlot) throw new ValidationError("Invalid modification on non-leaf node")
      node = node.withMarks(applyModifications(this.modifications, node.marks, node.type))
    }
    node.pushTo(this.stack.children)
  }

  enterPlot(plot: Plot) {
    this.open(plot.tag)
  }

  leavePlot() {
    if (this.modifications) throw new ValidationError("Invalid modification on close token")
    if (!this.stack.parent) throw new ValidationError("Surplus close token after " + this.stack.children)
    let top = this.stack
    this.stack = this.stack.parent
    this.add(top.tag.create(top.children))
  }

  skip(node: Node) {
    this.add(node)
  }

  open(tag: Plot.Tag) {
    if (this.modifications) tag = tag.withMarks(applyModifications(this.modifications, tag.marks, tag.type))
    this.stack = new BuildContext(tag, this.stack)
  }

  close() { this.leavePlot() }

  node(node: Node) { this.skip(node) }

  finish() {
    if (this.stack.parent) throw new ValidationError("Invalid change")
    return this.schema.doc(this.stack.children)
  }
}

const enum ModType { Set, Remove, Update }

class SetMark {
  constructor(readonly mark: Mark) {}

  get type() { return this.mark.type }

  get tag(): ModType.Set { return ModType.Set }

  eq(other: Modification) { return other.tag == ModType.Set && other.mark.eq(this.mark) }

  apply(marks: Mark.Set) { return this.mark.addToSet(marks) }

  toString() { return "+" + this.mark }
}

class RemoveMark {
  constructor(readonly type: Mark.Type) {}

  get tag(): ModType.Remove { return ModType.Remove }

  eq(other: Modification) { return other.tag == ModType.Remove && other.type == this.type }

  apply(marks: Mark.Set) { return this.type.removeFromSet(marks) }

  toString() { return "-" + this.type.name }
}

class UpdateMark<T> {
  constructor(
    readonly type: Mark.Type<readonly T[]>,
    // Plus and minus don't overlap
    readonly plus: readonly T[],
    readonly minus: readonly T[]
  ) {}

  get tag(): ModType.Update { return ModType.Update }

  eq(other: Modification) {
    return other.tag == ModType.Update && other.type == this.type &&
      compareDeep(this.plus, other.plus) && compareDeep(this.minus, other.minus)
  }

  apply(marks: Mark.Set) {
    if (this.minus.length) marks = this.type.of(this.minus).removeFromSet(marks)
    if (this.plus.length) marks = this.type.of(this.plus).addToSet(marks)
    return marks
  }

  toString() { return (this.plus.length ? `+${this.plus}` : "") + (this.minus.length ? `-${this.minus}` : "") }
}

type Modification = SetMark | RemoveMark | UpdateMark<unknown>

function applyModifications(modifications: readonly Modification[], marks: Mark.Set, type: Node.Type) {
  return modifications.reduce((marks, mod) => mod.apply(marks), marks)
}

function invertModifications(mods: readonly Modification[], marks: Mark.Set): readonly Modification[] {
  return mods.map(mod => {
    if (mod.tag == ModType.Update) return new UpdateMark(mod.type, mod.minus, mod.plus)
    let known = mod.type.isInSet(marks)
    return known ? new SetMark(known) : new RemoveMark(mod.type)
  })
}

function combineModifications(a: null | readonly Modification[], b: null | readonly Modification[]): null | readonly Modification[] {
  if (!a) return b
  if (!b) return a
  let result = a.slice()
  for (let mod of b) {
    let match = result.findIndex(m => m.type == mod.type)
    if (match < 0) {
      result.push(mod)
    } else if (mod.tag == ModType.Update) {
      let other = result[match] as UpdateMark<unknown>, set = mod.type.set!
      let plus = addSet(mod.plus, other.plus, set)
      let minus = addSet(mod.minus, other.minus, set)
      let shared = plus.filter(p => minus.some(m => set(p, m) == 0))
      if (shared.length) {
        plus = subtractSet(plus, shared, set)
        minus = subtractSet(minus, shared, set)
      }
      if (plus.length || minus.length) result[match] = new UpdateMark(mod.type, plus, minus)
      else result.splice(match, 1)
    } else {
      result[match] = mod
    }
  }
  return result.length ? result : null
}

// Transform sets of modifications across each other. The effect of
// applying b and then transformMods(a, b) should be the same as the
// effect of applying a and then b.
function transformModifications(mods: null | readonly Modification[], over: null | readonly Modification[]) {
  if (!mods || !over) return mods
  let result: Modification[] = []
  scan: for (let mod of mods) {
    let match = over.find(m => m.type == mod.type)
    if (!match) {
      result.push(mod)
    } else if (mod.tag == ModType.Update && match.tag == ModType.Update) {
      let plus = subtractSet(subtractSet(mod.plus, match.plus, mod.type.set!), match.minus, mod.type.set!)
      let minus = subtractSet(subtractSet(mod.minus, match.plus, mod.type.set!), match.minus, mod.type.set!)
      if (plus.length || minus.length) result.push(new UpdateMark(mod.type, plus, minus))
    }
  }
  return result.length ? result : null
}

function applyModsToSlice(tokens: readonly Token[], mods: readonly Modification[] | null) {
  if (!mods) return tokens
  let content: Token[] = []
  for (let tok of tokens) {
    if (tok.tokenType == Token.Type.Open) {
      content.push(tok.withMarks(applyModifications(mods, tok.marks, tok.type)))
    } else if (tok.tokenType == Token.Type.Node) {
      let node = tok.withMarks(applyModifications(mods, tok.marks, tok.type))
      if (content.length && content[content.length - 1].tokenType == Token.Type.Node)
        node.pushTo(content as Plot[])
      else
        content.push(node)
    } else {
      content.push(tok)
    }
  }
  return content
}

function modificationToJSON(m: Modification): ModificationJSON {
  if (m.tag == ModType.Set) return {set: m.type.name, value: m.mark.value}
  if (m.tag == ModType.Remove) return {remove: m.type.name}
  let result: {modify: string, plus?: readonly any[], minus?: readonly any[]} = {modify: m.type.name}
  if (m.plus.length) result.plus = m.plus
  if (m.minus.length) result.minus = m.minus
  return result
}

function modificationFromJSON(schema: Schema, json: ModificationJSON): Modification {
  let {set, remove, modify} = json as any, markName = set || remove || modify
  if (typeof markName != "string") throw new ValidationError("Invalid modification JSON")
  let mark = schema.getMark(markName)
  if (!mark) throw new ValidationError(`Unknown mark ${mark}`)
  if (set) return new SetMark(mark.of(validate(mark.spec.validate, (json as any).value)))
  if (remove) return new RemoveMark(mark)
  let {plus, minus} = json as any
  if (!mark.set || plus && !Array.isArray(plus) || minus && !Array.isArray(minus))
    throw new ValidationError("Invalid modification JSON")
  return new UpdateMark(mark as any, plus ? validate(mark.spec.validate, plus) : [],
                        minus ? validate(mark.spec.validate, minus) : [])
}

function isNatNum(value: any): value is number {
  return typeof value == "number" && Math.floor(value) == value && value >= 0
}

type SectionData = readonly Token[] | readonly Modification[] | null

const applyCache = new WeakMap<ChangeSet, {a: Plot.Doc, b: Plot.Doc}>()

/// A change set contains a series of changes to a given document that
/// produce a new document. They divide the document in a number of
/// sections that are either kept as-is, have marks added or removed,
/// or are replaced entirely by a {@link Slice} of new tokens.
///
/// Change sets store the length of their start document and will
/// raise an error if you try to apply them to a document with a
/// different length.
export class ChangeSet {
  private _length = -1
  private _newLength = -1

  private constructor(
    /// Pairs of integers, with the first one representing the length
    /// of the section in the start document, the second either -1 for
    /// a preserved, -2 for a marked range, or a non-negative
    /// insertion length for a replacement.
    readonly sections: ChangeSet.Sections,
    /// @internal
    readonly data: readonly SectionData[]
  ) {}

  /// @internal
  static new(sections: ChangeSet.Sections, data: readonly SectionData[]) { return new ChangeSet(sections, data) }

  /// The length of the start document.
  get length() {
    if (this._length < 0) {
      this._length = 0
      for (let i = 0; i < this.sections.length; i += 2) this._length += this.sections[i]
    }
    return this._length
  }

  /// The length of the updated document.
  get newLength() {
    if (this._newLength < 0) {
      this._newLength = 0
      for (let i = 0; i < this.sections.length; i += 2) {
        let ins = this.sections[i + 1]
        this._newLength += ins < 0 ? this.sections[i] : ins
      }
    }
    return this._newLength
  }

  /// Returns true if this set makes no changes.
  get empty() { return this.sections.length == 0 || this.sections.length == 2 && this.sections[1] < 0 }

  /// Compare this change set to another one.
  eq(other: ChangeSet) {
    if (other.sections.length != this.sections.length) return false
    for (let i = 0; i < this.sections.length; i++)
      if (this.sections[i] != other.sections[i]) return false
    for (let i = 0; i < this.data.length; i++) {
      let a = this.data[i] as any, b = (other as ChangeSet).data[i] as any
      if (a && !(this.sections[(i << 1) + 1] < 0 ? eqArray(a, b) : Slice.eq(a, b))) return false
    }
    return true
  }

  /// Apply the changes to the given document, producing a new
  /// document. Will raise an error if the document length doesn't
  /// match or the change is not well-formed for this document.
  ///
  /// The result of this method is cached, so applying the same change
  /// set to the same document multiple times is cheap.
  apply(doc: Plot.Doc) {
    if (this.length != doc.length)
      throw new ValidationError(`Trying to apply change of length ${this.length} to doc of length ${doc.length}`)
    if (this.empty) return doc
    let cached = applyCache.get(this)
    if (cached && doc.eq(cached.a)) return cached.b

    let builder = new Builder(doc)
    let cursor = doc.resolve(0)
    for (let i = 0, iS = 0; i < this.data.length; i++) {
      let lenA = this.sections[iS++], lenB = this.sections[iS++]
      if (lenB < 0) {
        builder.modifications = this.data[i] as (null | readonly Modification[])
        cursor = cursor.advance(lenA, builder)
        builder.modifications = null
      } else {
        cursor = cursor.advance(lenA)
        Slice.run(this.data[i] as readonly Token[], builder)
      }
    }
    if (cursor.pos != doc.length)
      throw new ValidationError("Change doesn't cover the entire document")

    let newDoc = builder.finish()
    applyCache.set(this, {a: doc, b: newDoc})
    return newDoc
  }

  /// Convert this change set to a JSON-serializeable representation.
  toJSON(): ChangeSet.JSON {
    let result: (number | [number, readonly Token.JSON[] | readonly ModificationJSON[]])[] = []
    for (let i = 0; i < this.data.length; i++) {
      let len = this.sections[i << 1], ins = this.sections[(i << 1) + 1]
      if (ins == -1)
        result.push(len)
      else if (ins == -2)
        result.push([len, (this.data[i] as readonly Modification[]).map(modificationToJSON)])
      else
        result.push([len, (this.data[i] as readonly Token[]).map(t => t.toJSON())])
    }
    return result
  }

  /// Parse a JSON representation into a change set.
  static fromJSON(schema: Schema, json: ChangeSet.JSON) {
    if (!Array.isArray(json)) throw new ValidationError("Invalid ChangeSet JSON")
    let sections: number[] = [], data: SectionData[] = []
    for (let elt of json) {
      if (isNatNum(elt)) {
        sections.push(elt, -1)
        data.push(null)
      } else {
        if (!Array.isArray(elt) || elt.length != 2 || !isNatNum(elt[0]) || !Array.isArray(elt[1]))
          throw new ValidationError("Invalid ChangeSet JSON")
        let [len, val] = elt
        if (val.length && typeof val[0] == "object" && ("set" in val[0] || "remove" in val[0] || "modify" in val[0])) {
          sections.push(len, -2)
          data.push(val.map(m => modificationFromJSON(schema, m)))
        } else {
          if (!Array.isArray(val)) throw new ValidationError("Invalid ChangeSet JSON")
          let tokens = val.map(v => Token.fromJSON(schema, v))
          sections.push(len, sliceLen(tokens))
          data.push(tokens)
        }
      }
    }
    return new ChangeSet(sections, data)
  }

  /// Perform an [operational
  /// transformation](https://en.wikipedia.org/wiki/Operational_transformation)
  /// on this change and the given other change. Both changes should
  /// start with the given document `doc`. Returns a modified version
  /// of the change that can be applied _after_ the other change has
  /// been applied to `doc`.
  ///
  /// By default, the semantics of conflicting changes are resolved as
  /// if `this` came after `other`. That means content inserted in the
  /// same position by both will put the content inserted by `this`
  /// last. You can set `before` to true to invert this, making `this`
  /// come before `other`. Setting this correctly is necessary to make
  /// the result of independently applied transformed changes converge.
  transform(doc: Plot.Doc, other: ChangeSet, before: boolean = false): ChangeSet {
    // FIXME avoid computing a fixup for obviously-safe transforms?
    let {set, fix} = transform(this, other, doc, before, true)
    return fix ? set.compose(fix) : set
  }

  /// Compose two change sets, where `other` starts from the document
  /// produced by `this`, into a single change set.
  compose(other: ChangeSet): ChangeSet {
    let {sections, data} = compose(this.sections, other.sections, this.data, other.data)
    return new ChangeSet(sections, data!)
  }

  /// Merge this change set with another one starting from the same
  /// document (`doc`) by transforming the other over this one and
  /// composing them.
  merge(doc: Plot.Doc, other: ChangeSet) {
    return this.compose(other.transform(doc, this))
  }

  /// Compute the inverse of this change set. `doc` is the document
  /// that the change starts from. For a given change `A`,
  /// `doc.apply(A).apply(A.invert(doc))` equals `doc`.
  invert(doc: Plot.Doc) {
    let sections: number[] = [], data: SectionData[] = []
    for (let i = 0, iS = 0, pos = 0; iS < this.sections.length; iS += 2, i++) {
      let len = this.sections[iS], ins = this.sections[iS + 1]
      if (ins >= 0) {
        addSection(sections, data, ins, len, doc.slice(pos, pos + len))
      } else {
        let mods = this.data[i] as readonly Modification[] | null
        let at = pos, end = pos + len
        if (mods) doc.iterate(pos, end, (node, nodePos) => {
          if (node.isLeaf || nodePos >= pos && nodePos < end) {
            let [from, to] = node.isText
              ? [Math.max(at, nodePos), Math.min(end, nodePos + node.length)]
              : [nodePos, nodePos + 1]
            if (at < from) addSection(sections, data, from - at, -1, null)
            addSection(sections, data, to - from, -2, invertModifications(mods!, node.tag.marks))
            at = to
          }
        })
        if (at < end) addSection(sections, data, end - at, -1, null)
      }
      pos += len
    }
    return new ChangeSet(sections, data)
  }

  /// Returns the change itself if it can be applied to this document
  /// and produce a valid new document, or a modified version of the
  /// change that _is_ correct.
  correct(doc: Plot.Doc) {
    let fitter = new ChangeFitter(doc)
    for (let i = 0, iS = 0, pos = 0; i < this.data.length; i++) {
      let len = this.sections[iS++], ins = this.sections[iS++]
      if (ins < 0) fitter.preserved(pos, pos += len)
      else fitter.replaced(this.data[i] as readonly Token[], pos, pos += len)
    }
    let fit = fitter.finish()
    return fit ? this.compose(fit) : this
  }

  /// Map a document position through this change, returning either
  /// the adjusted position, or `null` if a the tracked position is
  /// deleted.
  ///
  /// The `assoc` parameter, which defaults to `-1`, decides to which
  /// side the position sticks. When content is inserted precisely at
  /// the mapped position, it will stay before it when `assoc == -1`,
  /// and move after it when `assoc == 1`.
  ///
  /// By default, mapping will always return a new position, even if
  /// all the content around the position was deleted. You can pass a
  /// {@link ChangeSet.TrackMode tracking mode} to make it return null
  /// when either the token before, the token after, or both tokens
  /// around the position were deleted.
  mapPos(pos: number, assoc?: -1 | 1): number
  mapPos(pos: number, assoc: -1 | 1, track?: ChangeSet.TrackMode): number | null
  mapPos(pos: number, assoc = -1, track?: ChangeSet.TrackMode) {
    let posA = 0, posB = 0
    for (let i = 0; i < this.sections.length;) {
      let len = this.sections[i++], type = this.sections[i++], endA = posA + len
      if (type < 0) {
        if (endA > pos) return posB + (pos - posA)
        posB += len
      } else {
        if (track && endA >= pos &&
            (track == "around" && posA < pos && endA > pos ||
             track == "before" && posA < pos ||
             track == "after" && endA > pos)) return null
        if (endA > pos || endA == pos && assoc < 0 && !len)
          return pos == posA || assoc < 0 ? posB : posB + type
        posB += type
      }
      posA = endA
    }
    if (pos > posA) throw new RangeError(`Position ${pos} is out of range for changeset of length ${posA}`)
    return posB
  }

  /// Scan through the content inserted by this change until a tag
  /// that matches the predicate is found. If successful, return the
  /// position (in the new document) of the tag. This can be useful
  /// for when creating a new selection after a fitted change.
  findInserted(pred: (tag: Node.Tag) => boolean): number | null {
    let found: number | null = null
    this.iterChanges((_f, _t, pos, _to, inserted) => {
      if (found != null) return
      for (let tok of inserted) {
        if (tok.tokenType == Token.Type.Node) {
          if (pred(tok.tag)) return found = pos
          pos += tok.length
        } else {
          if (tok.tokenType == Token.Type.Open && pred(tok)) return found = pos
          pos++
        }
      }
    })
    return found
  }

  /// Returns true if any of the replaced ranges in this change set
  /// overlaps or is adjacent to the given range.
  touchesRange(from: number, to: number) {
    for (let i = 0, pos = 0; i < this.sections.length && pos <= to;) {
      let len = this.sections[i++], ins = this.sections[i++], end = pos + len
      if (ins >= 0 && pos <= to && end >= from) return pos < from && end > to ? "cover" : true
      pos = end
    }
    return false
  }

  /// Iterate over the ranges in this changeset, calling `replaced`
  /// for ranges that have been replaced, and `preserved` for ranges
  /// that are either preserved as-is (when `modifications` is null)
  /// or only have marks modified.
  iterChanges(replaced: (fromA: number, toA: number, fromB: number, toB: number, inserted: readonly Token[]) => void,
              preserved?: (fromA: number, toA: number, fromB: number, toB: number,
                           modifications: readonly Modification[] | null) => void) {
    for (let posA = 0, posB = 0, i = 0, iS = 0; i < this.data.length;) {
      let len = this.sections[iS++], ins = this.sections[iS++], data = this.data[i++]
      if (ins < 0) {
        if (preserved) preserved(posA, posA + len, posB, posB + len, data as any)
        posA += len; posB += len
      } else {
        replaced(posA, posA += len, posB, posB += ins, data as readonly Token[])
      }
    }
  }

  /// Iterate over the sections of the document this change leaves
  /// unchanged or which have only mark changes. `posA` provides the
  /// position of the range in the original document, `posB` the
  /// position in the changed document.
  iterGaps(gap: (fromA: number, toA: number, fromB: number, toB: number, last: boolean) => void,
           change?: (fromA: number, toA: number, fromB: number, toB: number) => void) {
    for (let i = 0, posA = 0, posB = 0; i < this.sections.length;) {
      let len = this.sections[i++], ins = this.sections[i++]
      if (ins < 0) {
        while (i < this.sections.length && this.sections[i + 1] < 0) {
          len += this.sections[i]
          i += 2
        }
        gap(posA, posA + len, posB, posB + len, i == this.sections.length)
        posB += len
      } else {
        while (i < this.sections.length && this.sections[i + 1] >= 0) {
          len += this.sections[i++]
          ins += this.sections[i++]
        }
        if (change) change(posA, posA + len, posB, posB + ins)
        posB += ins
      }
      posA += len
    }
  }

  /// Iterate over the ranges changed (either replaced or modified) by
  /// this change desc. Joins adjacent changed ranges together.
  iterChangedRanges(range: (fromA: number, toA: number, fromB: number, toB: number) => void) {
    for (let i = 0, posA = 0, posB = 0; i < this.sections.length;) {
      let len = this.sections[i++], ins = this.sections[i++]
      if (ins == -1) {
        posB += len
      } else {
        if (ins == -2) ins = len
        while (i < this.sections.length && this.sections[i + 1] != -1) {
          let addLen = this.sections[i++], addIns = this.sections[i++]
          len += addLen
          ins += addIns == -2 ? addLen : addIns
        }
        range(posA, posA + len, posB, posB + ins)
        posB += ins
      }
      posA += len
    }
  }

  /// Add skipped sections before and after this change set, so that
  /// it can apply to a larger document. Mostly useful when
  /// propagating changes from an editor displaying a smaller part of
  /// a document into the full document.
  pad(before: number, after: number) {
    if (this.empty) return ChangeSet.empty(this.length + before + after)
    let sections = this.sections.slice(), data = this.data.slice()
    if (before) {
      if (sections[1] == -1) {
        sections[0] += before
      } else {
        sections.splice(0, 0, before, -1)
        data.splice(0, 0, null)
      }
    }
    if (after) {
      if (sections[sections.length - 1] == -1) {
        sections[sections.length - 2] += after
      } else {
        sections.push(after, -1)
        data.push(null)
      }
    }
    return new ChangeSet(sections, data)
  }

  /// Clip the set to only a sub-region. This can fail if there are
  /// replacements across the region's sides, in which case the
  /// method returns null
  clip(from: number, to: number): ChangeSet | null {
    let sections: number[] = [], data: SectionData[] = []
    for (let i = 0, pos = 0; i < this.sections.length && pos <= to;) {
      let value = this.data[i >> 1], len = this.sections[i++], ins = this.sections[i++]
      let end = pos + len
      if (pos >= from && end <= to) {
        addSection(sections, data, len, ins, value)
      } else if (end > from && pos < to) {
        if (ins >= 0) return null
        addSection(sections, data, Math.min(end, to) - Math.max(pos, from), ins, value)
      }
      pos = end
    }
    return new ChangeSet(sections, data)
  }

  /// Create a change set. All positions in the given change
  /// description refer to positions in the starting document.
  static create(doc: Plot.Doc, spec: ChangeSet.Spec): ChangeSet {
    if (spec instanceof ChangeSet) return spec
    return createChangeSet(doc, Array.isArray(spec) ? spec : [spec])
  }

  /// Create a change set by combining the changes in the given array
  /// of specs.
  static merge(doc: Plot.Doc, specs: readonly ChangeSet.Spec[]): ChangeSet {
    let result: ChangeSet | undefined
    for (let spec of specs) {
      let set = ChangeSet.create(doc, spec)
      if (!set.empty) result = result ? result.merge(doc, set) : set
    }
    return result || ChangeSet.empty(doc.length)
  }

  /// Returns an empty change set for a document of the given length.
  static empty(length: number) {
    return length ? new ChangeSet([length, -1], [null]) : new ChangeSet([], [])
  }

  /// @internal
  toString() {
    let result = ""
    for (let i = 0, iS = 0, pos = 0; i < this.data.length; i++) {
      let len = this.sections[iS++], ins = this.sections[iS++], data = this.data[i]
      let text = ""
      if (ins >= 0) text += data
      else if (data) text += `[${data}]`
      if (text) result += `${result ? "," : ""}${pos}${len ? `-${pos + len}` : ""}${text}`
      pos += len
    }
    return result
  }

  /// @internal
  static composeSections(a: ChangeSet.Sections, b: ChangeSet.Sections): ChangeSet.Sections {
    return compose(a, b).sections
  }

  /// Transform two change set starting from the same document over
  /// each other, returning two transformed change sets. The returned
  /// `a` can be applied after the `b` passed in, and the returned `b`
  /// can be applied after the `a` passed in, resulting the same final
  /// document on both sides. `a` is taken to happen before `b` when insertions
  /// at the same position need to be merged.
  ///
  /// This method is slightly more efficient than transforming both steps
  /// separately.
  static transform(doc: Plot.Doc, a: ChangeSet, b: ChangeSet) {
    let {set: mA, fix} = transform(a, b, doc, true, true)
    let mB = transform(b, a, doc, false, false).set
    return fix ? {a: mA.compose(fix), b: mB.compose(fix)} : {a: mA, b: mB}
  }
}

export namespace ChangeSet {
  /// Representation of a single document change, as used in {@link
  /// ChangeSet.Spec}. Changes can either affect marks (when `add` or
  /// `remove` is present), or replace a part of the document
  /// (otherwise). When neither a mark nor `insert` or `fit` is
  /// present, the given range is deleted as if `insert: []` was
  /// given.
  export interface Change {
    /// The start position of the change.
    from: number
    /// The end position. When not given, this defaults to `from` for
    /// replacement changes, and `from + 1` for changes that add or
    /// remove marks.
    to?: number
    /// Replace the given range with precisely the given tokens.
    /// Replacements provided with `insert` are assumed to be valid,
    /// and aren't checked by the code that creates the change set. If
    /// you need a checked replacement, use `fit` instead.
    insert?: readonly Token[]
    /// Fit the given slice or tokens in the given range. Cannot be
    /// combined with `insert`. Unlike `insert`, this will make sure
    /// not to affect the content after the replaced range—the fitting
    /// make sure the document depth after the change stays the same.
    /// When given a {@link Slice}, the slice's context is used to
    /// help fitting.
    fit?: Slice | readonly Token[]
    /// Add the given mark to the given range.
    add?: Mark
    /// Remove the given mark from this range.
    remove?: Mark
  }

  /// This type is used to describe a {@link ChangeSet.create change
  /// set}. A spec can be a single change, an existing change set, or
  /// an array of changes.
  ///
  /// The {@link ChangeSet.Change.from `from`} and {@link
  /// ChangeSet.Change.to `to`} positions in the changes in a set spec
  /// all refer to the origin document. It is not necessary to
  /// 'compensate' for earlier changes in those specified later. If,
  /// for some reason, you have changes that should be applied after
  /// each other, create multiple change sets and {@link
  /// ChangeSet.compose compose} them.
  ///
  /// When providing an array of changes, the changes should be
  /// ordered by start position, in such a way that replacements do
  /// not overlap (though mark changes may overlap).
  ///
  /// If the spec contains any fitted changes, {@link
  /// ChangeSet.create} will {@link ChangeSet.correct correct} the
  /// resulting change set to make sure it produces a valid document.
  /// When only providing precise changes, the caller is responsible
  /// for making sure they add up to a coherent change.
  export type Spec = ChangeSet.Change | readonly ChangeSet.Change[] | ChangeSet

  /// The sections in a change set are represented as an array, with
  /// each pair of two numbers describing a changed section. The first
  /// number is the length of the section in the old document. The
  /// second number is `-1` for unchanged sections, `-2` for updated
  /// sections, and a non-negative number (the length of the inserted
  /// content) for replacements.
  export type Sections = readonly number[]

  /// The JSON representation of a change set.
  export type JSON = readonly (number | [number, readonly Token.JSON[] | readonly ModificationJSON[]])[]

  /// Modes available in {@link ChangeSet.mapPos} to control whether
  /// `null` is returned on nearby deletions.
  export type TrackMode = "before" | "after" | "around"
}

type ModificationJSON = {set: string, value: any} |
  {remove: string} |
  {modify: string, plus?: readonly any[], minus?: readonly any[]}

function sliceLen(tokens: readonly Token[]) {
  return tokens.reduce((l, e) => l + (e.tokenType == Token.Type.Node ? e.length : 1), 0)
}

// FIXME this is still too fuzzy and confusing
function createChangeSet(doc: Plot.Doc, spec: readonly ChangeSet.Change[]): ChangeSet {
  let sections: number[] = [], data: SectionData[] = [], sectionPos = 0
  let section = (from: number, to: number, ins: number, d: SectionData) => {
    if (sectionPos < from) addSection(sections, data, from - sectionPos, -1, null)
    addSection(sections, data, to - from, ins, d)
    sectionPos = to
  }
  let spilled: ChangeSet.Change[] = [], sets: ChangeSet[] = []

  let floor = 0
  for (let i = 0; i < spec.length; i++) {
    // FIXME drop this in a couple of versions
    let test = spec[i] as any
    if (Array.isArray(test) || test.correct || test instanceof ChangeSet || test.insert instanceof Slice ||
        test.fit === true || test.fit && test.insert)
      throw new Error("Passing a pre-0.8.0-type change spec to ChangeSet.create")
    let {from, to, insert, fit, add, remove} = spec[i]
    if (add || remove) {
      if (to == null) to = from + 1
      if (insert || fit) throw new Error("A change cannot both change marks and replace content")
      if (from < floor) throw new Error("Change specs not sorted")
      if (from < sectionPos) {
        spilled.push(spec[i])
      } else {
        if (add) {
          markableSections(doc, from, to, add.type.spanning, (node, from, to) => {
            if (!doc.schema.markAllowed(add.type, node.type)) return false
            let has = add.type.isInSet(node.tag.marks)
            if (add.type.set) {
              let plus = add.value as readonly unknown[]
              if (has) {
                plus = subtractSet(add.value as any[], has.value as any[], add.type.set)
                if (!plus.length) return false
              }
              section(from, to, -2, [new UpdateMark(add.type as any, plus, none)])
            } else if (!has || !has.eq(add)) {
              section(from, to, -2, [new SetMark(add)])
            }
            return true
          })
          if (remove) spilled.push({from, to, remove})
        } else if (remove) {
          markableSections(doc, from, to, remove.type.spanning, (node, from, to) => {
            if (remove.type.set) {
              let has = remove.type.isInSet(node.tag.marks)
              if (!has) return false
              let left = (remove.value as any[]).filter(a => (has.value as any[]).some(b => remove.type.set!(a, b) == 0))
              if (!left.length) return false
              section(from, to, -2, [new UpdateMark(remove.type as any, none, left)])
            } else {
              if (!remove.isInSet(node.tag.marks)) return false
              section(from, to, -2, [new RemoveMark(remove.type)])
            }
            return true
          })
        }
      }
      floor = from
    } else {
      if (to == null) to = from
      if (fit) {
        sets.push(fitChange(doc, from, to, fit instanceof Slice ? fit : Slice.of(fit)))
      } else {
        if (from < sectionPos) throw new Error("Change specs not sorted")
        if (!insert) insert = []
        section(from, to, sliceLen(insert), insert)
        floor = to
      }
    }
  }
  if (spilled.length) sets.push(createChangeSet(doc, spilled))
  if (sections.length) {
    if (sectionPos < doc.length) addSection(sections, data, doc.length - sectionPos, -1, null)
    sets.push(ChangeSet.new(sections, data))
  }
  if (sets.length == 1) return sets[0]
  if (!sets.length) return ChangeSet.empty(doc.length)
  return sets.reverse().reduce((a, b) => a.merge(doc, b))
}

// Produce a version of setA that applies to the document after setB
// has been applied. Assumes both start at the same document (`doc`).
function transform(setA: ChangeSet, setB: ChangeSet, doc: Plot.Doc, before: boolean, fit: boolean) {
  if (setA.length != doc.length || setB.length != doc.length)
    throw new ValidationError("Transforming a change that doesn't match the start document")
  let sections: number[] = [], data: SectionData[] = []
  let fitter = fit ? new ChangeFitter(doc) : null
  let a = new SectionIter(setA.sections, setA.data), b = new SectionIter(setB.sections, setB.data)
  // Tracks the position in the start document
  let pos = 0
  // Iterate over both sets in parallel. inserted tracks, for changes
  // in A that have to be processed piece-by-piece, whether their
  // content has been inserted already, and refers to the section
  // index.
  for (let inserted = -1;;) {
    if (a.keep && b.keep) {
      // Move across ranges skipped by both sets.
      let len = Math.min(a.len, b.len)
      let mods = before ? transformModifications(a.mods, b.mods) : a.mods
      addSection(sections, data, len, mods ? -2 : -1, mods)
      a.forward(len)
      b.forward(len)
      if (fitter) fitter.preserved(pos, pos + len)
      pos += len
    } else if (b.ins >= 0 && (a.ins < 0 || inserted == a.i || a.off == 0 && (b.len < a.len || b.len == a.len && !before))) {
      // If there's a change in B that comes before the next change in
      // A (ordered by start pos, then len, then before flag), skip
      // that (and process any changes in A it covers).
      let end = pos + b.len
      addSection(sections, data, b.ins, -1, null)
      if (fitter) fitter.replaced(b.tokens, pos, end)
      while (pos < end) {
        if (a.done) throw new ValidationError("Mismatched change sets")
        let piece = Math.min(a.len, end - pos)
        if (a.ins >= 0 && inserted < a.i && a.len <= piece) {
          addSection(sections, data, 0, a.ins, a.tokens)
          if (fitter) fitter.replaced(a.tokens, pos - a.off, pos + a.len)
          inserted = a.i
        }
        a.forward(piece)
        pos += piece
      }
      b.next()
    } else if (a.ins >= 0) {
      // Process the part of a change in A up to the start of the next
      // non-deletion change in B (if overlapping).
      let start = pos, end = pos + a.len, len = 0
      while (pos < end) {
        if (b.keep) {
          let piece = Math.min(end - pos, b.len)
          pos += piece
          len += piece
          b.forward(piece)
        } else if (b.ins == 0 && pos + b.len < end) {
          if (fitter) fitter.replaced(b.tokens, pos, pos + b.len)
          pos += b.len
          b.next()
        } else {
          break
        }
      }
      if (inserted < a.i) {
        addSection(sections, data, len, a.ins, a.tokens)
        if (fitter) fitter.replaced(a.tokens, start - a.off, start + a.len)
        inserted = a.i
      } else {
        addSection(sections, data, len, 0, noTokens)
      }
      a.forward(pos - start)
    } else {
      return {
        set: ChangeSet.new(sections, data),
        fix: fitter && fitter.finish()
      }
    }
  }
}

function compose(
  sectionsA: ChangeSet.Sections, sectionsB: ChangeSet.Sections,
  dataA?: readonly SectionData[], dataB?: readonly SectionData[]
): {sections: ChangeSet.Sections, data: readonly SectionData[] | null} {
  let sections: number[] = [], data: SectionData[] | null = dataA ? [] : null
  let a = new SectionIter(sectionsA, dataA), b = new SectionIter(sectionsB, dataB)
  for (let open = false;;) {
    if (a.done && b.done) {
      return {sections, data}
    } else if (a.ins == 0) { // Deletion in A
      addSection(sections, data, a.len, 0, a.tokens, open)
      a.next()
    } else if (b.len == 0 && !b.done) { // Insertion in B
      addSection(sections, data, 0, b.ins, b.tokens, open)
      b.next()
    } else if (a.done || b.done) {
      throw new ValidationError("Mismatched change set lengths")
    } else {
      let len = Math.min(a.len2, b.len), sectionLen = sections.length
      if (a.keep && b.keep) {
        let mods = combineModifications(a.mods, b.mods)
        addSection(sections, data, len, (data ? mods : a.ins == -2 || b.ins == -2) ? -2 : -1, mods, open)
      } else if (a.keep) {
        addSection(sections, data, len, b.off ? 0 : b.ins, b.off ? noTokens : b.tokens, open)
      } else if (b.keep) {
        addSection(sections, data, a.off ? 0 : a.len, len, data ? applyModsToSlice(a.slicePart(len), b.mods) : null, open)
      } else {
        addSection(sections, data, a.off ? 0 : a.len, b.off ? 0 : b.ins, b.off ? noTokens : b.tokens, open)
      }
      open = (a.ins > len || b.ins >= 0 && b.len > len) && (open || sections.length > sectionLen)
      a.forward2(len)
      b.forward(len)
    }
  }
}

const enum FitFlag {
  None = 0,
  NeedsChild = 1,
  Synthetic = 2
}

class FitLevel {
  flags: FitFlag

  constructor(readonly type: Plot.Type, flags = FitFlag.None) {
    this.flags = flags | (this.type.canBeEmpty ? FitFlag.None : FitFlag.NeedsChild)
  }
}

// Helper to count the difference between open and close token count
// in some piece of document.
const counter = {
  count: 0,
  skip() {},
  enterPlot() { this.count++ },
  leavePlot() { this.count-- },
  countDelta(pos: Pos, distance: number) {
    this.count = 0
    return pos.advance(distance, this)
  }
}

// Helper class to check and correct a change that may not produce a
// valid document.
class ChangeFitter implements Pos.Walker, SliceWalker {
  // The current new-document position
  pos = 0
  // The parent plots at this position
  stack: FitLevel[]
  // Patches emitted to make the change valid
  patches: {from: number, to: number, insert: Token[]}[] = []

  // The difference between the depth of the current stack and the
  // depth of the original document at the current position.
  stackDelta = 0
  // The difference between the number of open tokens and close tokens
  // in inserted content seen so far, or the depth added by that content.
  inputDelta = 0

  // The context at the start of the current preserved range
  activeContext: Pos | null = null
  activeContextPos = -1

  schema: Schema

  constructor(doc: Plot.Doc) {
    this.schema = doc.schema
    this.stack = [new FitLevel(doc.tag.type)]
    this.inputPos = this.delInputPos = doc.resolve(0)
  }

  // Positions into the start document. Moved forward in the process
  // of the scan.
  inputPos: Pos
  delInputPos: Pos

  get top() { return this.stack[this.stack.length - 1] }

  // Get a resolved position at the given old-document pos
  getPos(at: number) {
    let {inputPos, delInputPos} = this
    if (inputPos.pos == at) return inputPos
    if (delInputPos.pos == at) return delInputPos
    return inputPos.advance(at - inputPos.pos)
  }

  // Move past an unchanged range
  preserved(from: number, to: number, sync?: boolean) {
    let inputPos = this.getPos(from)
    if (sync ?? (!this.inputDelta && !this.doubleDeleteDelta && this.stackDelta)) {
      this.syncToContext(inputPos)
      this.stackDelta = 0
    }

    this.activeContext = inputPos
    this.activeContextPos = this.pos
    this.inputPos = inputPos.advance(to - from, this)
  }

  // Track the last range covered by a replacement, in order to be
  // able to determine double deletion
  lastCoverFrom = -1
  lastCoverTo = -1
  // When > 0, indicates that we're transforming changes that both
  // overwrote the same opening tokens. When < 0, closing tokens were
  // overwritten twice. This would cause unintended depth changes in
  // the output, so the fitter compensates by swallowing some tokens
  // to restore the depth balance.
  doubleDeleteDelta = 0

  // Move past a replaced range. `from`-`to` provides the range of the
  // old document
  replaced(tokens: readonly Token[], from: number, to: number) {
    if (from != to) {
      let overlapFrom = Math.max(from, this.lastCoverFrom)
      let overlapTo = Math.min(to, this.lastCoverTo)
      if (overlapFrom < overlapTo) {
        counter.countDelta(this.getPos(overlapFrom), overlapTo - overlapFrom)
        this.doubleDeleteDelta += counter.count
      } else {
        this.lastCoverFrom = from
        this.lastCoverTo = to
      }

      this.delInputPos = counter.countDelta(this.getPos(from), to - from)
      this.inputDelta -= counter.count
    }
    Slice.run(tokens, this, this.pos)
    if (from != to) {
      this.stackDelta = this.stack.length - (this.delInputPos.depth + 1)
    }
  }

  // Find a place to fit the given tag. Will adjust the context if
  // necessary and return true if a fit is found. Will make no changes
  // and return false otherwise.
  fit(tag: Node.Tag) {
    if (this.schema.canContain(this.top.type, tag.type)) return true
    let fix: {leave: number, enter: readonly Plot.Tag[], cost: number, context: boolean} | null = null
    // The difference between the current stack depth (relative to the
    // start doc) and the depth the inserted content tried to
    // add/remove is used to bias the search towards the likely
    // intended depth.
    let dDelta = this.stackDelta - this.inputDelta
    // Scan down the stack trying to find a place where the tag fits,
    // using a cost heuristic to compare different positions.
    for (let depth = this.stack.length - 1, leave = 0, leaveCost = 0; depth >= 0; depth--, leave++) {
      if (fix && leaveCost > fix.cost) break
      let level = this.stack[depth]
      let enter = this.schema.findWrapping(level.type, tag.type)
      if (enter) {
        let cost = leaveCost + enter.length * 2 - Math.max(0, Math.min(-dDelta, enter.length))
        if (!fix || fix.cost > cost && !fix.context)
          fix = {leave, enter, cost, context: false}
      }
      // At the start of a preserved section, bias towards syncing up
      // with the original context if possible
      if (this.activeContextPos == this.pos) {
        let top = this.activeContext?.parent || null
        for (let cx = top, i = 1; cx; cx = cx.parent, i++) {
          if (this.schema.canContain(level.type, cx.node.type)) {
            let cost = leaveCost + i * 2 - Math.max(0, Math.min(-dDelta, i))
            if (!fix || fix.cost > cost || !fix.context) {
              let enter: Plot.Tag[] = []
              for (let scan = top;; scan = scan!.parent) {
                enter.unshift(scan!.node.tag)
                if (scan == cx) break
              }
              fix = {leave, enter, cost, context: true}
            }
            break
          }
        }
      }
      leaveCost += level.flags & FitFlag.Synthetic ? 0 : dDelta > leave ? 1 : 2
    }
    if (!fix) return false
    for (let i = 0; i < fix.leave; i++) {
      this.insertClose()
      this.stackDelta--
    }
    for (let wrapper of fix.enter) {
      this.patch(0, wrapper)
      this.top.flags &= ~FitFlag.NeedsChild
      this.stack.push(new FitLevel(wrapper.type, FitFlag.Synthetic))
      this.stackDelta++
    }
    return true
  }

  // Force the current depth and context back to that of the old doc
  // at this position.
  syncToContext(context: Pos) {
    let sync = []
    for (let level: Pos.Plot | null = context.parent; level; level = level.parent) sync.push(level.node.tag)
    sync.reverse()

    let depth = this.stack.length
    while (depth > sync.length) { this.insertClose(); depth-- }
    for (let d = 1; d < Math.min(sync.length, depth); d++) {
      if (!this.schema.sharesContent(sync[d].type, this.stack[d].type)) {
        while (depth > d) { this.insertClose(); depth-- }
        break
      }
    }
    for (let i = depth; i < sync.length; i++) {
      let tag = sync[i]
      this.stack.push(new FitLevel(tag.type))
      this.patch(0, tag)
    }
  }

  insertClose() {
    let {top} = this
    if (top.flags & FitFlag.NeedsChild) this.patch(0, this.schema.createDefault(top.type), Plot.End)
    else this.patch(0, Plot.End)
    this.stack.pop()
  }

  // Emit a patch that deletes `length` tokens at `this.pos` and
  // optionally replaces them with the given tokens.
  patch(length: number, ...insert: Token[]) {
    let prev = this.patches.length ? this.patches[this.patches.length - 1] : null
    if (prev && prev.to == this.pos) {
      prev.to += length
      for (let tok of insert) prev.insert.push(tok)
    } else {
      this.patches.push({from: this.pos, to: this.pos + length, insert})
    }
  }

  // Try to enter a plot, adding it to `this.stack`. If
  // `doubleDeleteDelta` is positive or the plot does not fit, just
  // drop it.
  enter(tag: Plot.Tag, inserting: boolean) {
    if (this.doubleDeleteDelta > 0) {
      this.doubleDeleteDelta--
      this.patch(1)
    } else if (this.fit(tag)) {
      this.top.flags &= ~FitFlag.NeedsChild
      this.stack.push(new FitLevel(tag.type))
      if (inserting) this.stackDelta++
    } else {
      this.patch(1)
    }
    this.pos++
  }

  // Try to leave a plot.
  leave(inserting: boolean) {
    if (this.doubleDeleteDelta < 0) {
      this.doubleDeleteDelta++
      this.patch(1)
    } else if (this.stack.length > 1) {
      let {top} = this
      if (top.flags & FitFlag.NeedsChild) this.patch(0, this.schema.createDefault(top.type))
      this.stack.pop()
      if (inserting) this.stackDelta--
    } else {
      this.patch(1)
    }
    this.pos++
  }

  // Try to insert a node at the current position.
  insert(node: Node) {
    if (this.fit(node.tag))
      this.top.flags &= ~FitFlag.NeedsChild
    else
      this.patch(node.length)
    this.pos += node.length
  }

  // These next three methods form the SliceWalker interface, called
  // by Slice.run from replaced.
  open(tag: Plot.Tag) {
    this.inputDelta++
    this.enter(tag, true)
  }
  close() {
    this.inputDelta--
    this.leave(true)
  }
  node(node: Node) { this.insert(node) }

  // These three are called by Pos.advance while moving through an
  // unchanged range (Pos.Walker interface)

  skip(node: Node) { this.insert(node) }
  enterPlot(node: Plot) { this.enter(node.tag, false) }
  leavePlot() { this.leave(false) }

  // Finish the patch. Returns null if nothing has to be changed, or a
  // change set that starts from the document after the input change
  // set, containing the patch.
  finish(): ChangeSet | null {
    for (let d = this.stack.length - 1; d >= 0; d--) {
      let level = this.stack[d]
      if (level.flags & FitFlag.NeedsChild) {
        this.patch(0, this.schema.createDefault(level.type))
        level.flags &= ~FitFlag.NeedsChild
      }
      if (d) this.patch(0, Plot.End)
    }
    if (!this.patches.length) return null
    let sections: number[] = [], data: SectionData[] = [], pos = 0
    for (let {from, to, insert} of this.patches) {
      addSection(sections, data, from - pos, -1, null)
      addSection(sections, data, to - from, sliceLen(insert), insert)
      pos = to
    }
    addSection(sections, data, this.pos - pos, -1, null)
    return ChangeSet.new(sections, data)
  }
}

function markableSections(doc: Plot.Doc, from: number, to: number, spanning: boolean,
                          f: (n: Node, from: number, to: number) => boolean) {
  doc.iterate(from, to, (node, pos) => {
    if ((pos >= from && pos + (spanning ? node.length : 1) <= to) || node.isText) {
      if (node.isText ? f(node, Math.max(pos, from), Math.min(pos + node.length, to)) : f(node, pos, pos + 1))
        return false
    }
  })
}

class SectionIter {
  i = 0
  len!: number
  off!: number
  ins!: number

  constructor(readonly sections: ChangeSet.Sections, readonly data?: readonly SectionData[]) {
    this.next()
  }

  next() {
    let {sections} = this
    this.off = 0
    if (this.i < sections.length) {
      this.len = sections[this.i++]
      this.ins = sections[this.i++]
      if (this.len == 0 && this.ins < 0) this.next()
    } else {
      this.len = 0; this.ins = -3
    }
  }

  get keep() { return this.ins == -1 || this.ins == -2 }

  get done() { return this.ins == -3 }

  get len2() { return this.ins < 0 ? this.len : this.ins }

  get mods() {
    return this.data ? this.data[(this.i - 2) >> 1] as readonly Modification[] | null : null
  }

  get tokens() {
    return this.data ? this.data[(this.i - 2) >> 1] as readonly Token[] : noTokens
  }

  slicePart(len?: number) {
    return Slice.slice(this.tokens, this.off, len == null ? undefined : this.off + len)
  }

  forward(len: number) {
    if (len == this.len) this.next()
    else { this.len -= len; this.off += len }
  }

  forward2(len: number) {
    if (this.keep) this.forward(len)
    else if (len == this.ins) this.next()
    else { this.ins -= len; this.off += len }
  }
}

function addSection(sections: number[], data: SectionData[] | null,
                    len: number, ins: number, value: SectionData,
                    forceJoin = false) {
  if (len == 0 && ins <= 0) return
  let last = sections.length - 2
  if (last >= 0 && ins <= 0 && ins == sections[last + 1]) {
    // Deletion or preserved section that matches the last element in `sections`
    let lastValue = data ? data[data.length - 1] : null
    let match = ins == 0 ? true
      : value ? lastValue && eqArray(lastValue as readonly Modification[], value as readonly Modification[])
      : !lastValue
    if (match) {
      sections[last] += len
      return
    }
  }
  if (forceJoin || last >= 0 && len == 0 && sections[last] == 0) {
    // Insertion or replacement joinable to another insertion
    sections[last] += len
    sections[last + 1] += ins
    if (data) data[data.length - 1] = Slice.concat(data[data.length - 1] as readonly Token[], value as readonly Token[])
  } else {
    sections.push(len, ins)
    if (data) data.push(value)
  }
}

function isFitBarrier(plot: Plot.Type) {
  return plot.isolating || plot.isInline
}

function finishFit(doc: Plot.Doc, from: Pos, to: Pos, tokens: readonly Token[]) {
  // Use difference between the depth introduced by the tokens and the
  // depth difference of the replaced range to drop close tokens when
  // needed.
  let deltaTokens = 0
  for (let t of tokens) {
    if (t.tokenType == Token.Type.Open) deltaTokens++
    else if (t.tokenType == Token.Type.Close) deltaTokens--
  }
  let end = to
  let deltaEnd = end.depth - from.depth
  while (deltaTokens < deltaEnd && tokens.length && tokens[tokens.length - 1].tokenType == Token.Type.Close) {
    tokens = tokens.slice(0, tokens.length - 1)
    deltaTokens++
  }
  while (end.parent.type.isInline) end = end.parent.posAfter
  if (end.parent.type.inlineContent) end = end.parent.posAfter
  let joinPos = end.pos
  while (deltaTokens < deltaEnd && end.isAtEnd(end.parent) && end.parent.parent) {
    deltaEnd--
    end = end.parent.posAfter
  }

  let sections: number[] = [], data: SectionData[] = []
  let fitter = new ChangeFitter(doc)
  if (from.pos) {
    addSection(sections, data, from.pos, -1, null)
    fitter.preserved(0, from.pos, false)
  }
  addSection(sections, data, to.pos - from.pos, sliceLen(tokens), tokens)
  fitter.replaced(tokens, from.pos, to.pos)
  if (joinPos > to.pos) {
    fitter.preserved(to.pos, joinPos, false)
    addSection(sections, data, joinPos - to.pos, -1, null)
  }
  if (end.pos > joinPos) {
    fitter.replaced([], joinPos, end.pos)
    addSection(sections, data, end.pos - joinPos, 0, noTokens)
  }
  if (end.pos < doc.length) {
    fitter.preserved(end.pos, doc.length, true)
    addSection(sections, data, doc.length - end.pos, -1, null)
  }

  let set = ChangeSet.new(sections, data)
  let fit = fitter.finish()
  return fit ? set.compose(fit) : set
}

function fitChange(doc: Plot.Doc, fromPos: number, toPos: number, slice: Slice): ChangeSet {
  let from = doc.resolve(fromPos), to = doc.resolve(toPos)
  let {content, context} = slice

  if (from.parent.node.type.isTextblock && to.parent.node.type.isTextblock && (from.nodeBefore || to.nodeAfter) &&
      content.every(c => c.tokenType == Token.Type.Node && c.isInline)) {
    let joined = fitJoin(doc, from, to, slice)
    if (joined) return joined
  }

  if (!content.length) return fitDeletion(doc, from, to)

  let fitted = placeChange(doc, from, to, content, context)

  if (fitted.useContext)
    content = (context.slice(0, fitted.useContext) as Token[]).reverse().concat(content)
  return finishFit(doc, fitted.from, fitted.to, content)
}

// Fit a change that spans across two textblocks, and should join them
// together
function fitJoin(doc: Plot.Doc, from: Pos, to: Pos, slice: Slice) {
  let {parent} = from, {content, context} = slice
  // Expand start out of parents that it is at the start of, if `to`
  // is outside of them.
  let start = from
  while (from.isAtStart(parent) && to.pos > parent.end) {
    if (!parent.parent) break
    start = parent.posBefore
    parent = parent.parent
  }
  let innerType = parent.node.type
  if (parent != from.parent) {
    let fit: readonly Plot.Tag[] | undefined | null
    for (let i = 0; i < context.length; i++) {
      if (doc.schema.canContain(innerType, context[i].type)) {
        fit = context.slice(0, i + 1)
        break
      }
    }
    if (!fit) fit = doc.schema.findWrapping(parent.node.type, Leaf.Text)
    if (!fit) return null
    content = (fit.slice() as Token[]).reverse().concat(content)
    innerType = fit[0].type
  }
  return finishFit(doc, start, to, content)
}

function endsIn(pos: Pos, parent: Pos.Plot) {
  for (let cur = pos.parent, at = pos.pos;; at++) {
    if (cur.start == parent.start) return at
    if (cur.end != at) return null
    let next = cur.parent
    if (!next) return null
    cur = next
  }
}

// Apply a number of heuristics to improve the fit for a given change
// by moving the start/end position or indicating that some of the
// context should be used.
function placeChange(doc: Plot.Doc, from: Pos, to: Pos, tokens: readonly Token[], context: readonly Plot.Tag[]) {
  // Don't try to move bounds or use context for slices starting in a close token
  if (tokens.length && tokens[0].tokenType == Token.Type.Close)
    return {from, to, useContext: 0}

  let preferredContext = -1
  for (let i = 0; i < context.length; i++) {
    let next = context[i]
    if (next.type.defining) preferredContext = i
    else if (!next.isTextblock) break
  }
  let firstType = null, closeCount = 0
  // Find the number of nodes this slice closes, relative to its
  // start depth.
  for (let i = 0, opened = 0; i < tokens.length; i++) {
    let tok = tokens[i]
    if (tok.tokenType == Token.Type.Close) {
      if (opened) opened--
      else closeCount++
    } else {
      if (!i) firstType = tok.type
      if (tok.tokenType == Token.Type.Open) opened++
    }
  }

  // Scan over nodes either covered entirely, or covered from their
  // start and closed by the slice, see if the slice or one of its
  // contexts can be inserted instead of that node. If so, replace the
  // node.
  let found: {from: Pos, to: Pos, useContext: number} | undefined, foundCost = 1e8
  let neutral = true
  scan: for (let start = from; start.isAtStart(start.parent);) {
    let {parent} = start
    let toEnd = endsIn(to, parent)
    if (toEnd == null && !closeCount) break
    if (!parent.type.neutral) neutral = false
    for (let i = -1, type; i < context.length; i++) {
      if (i >= 0) type = context[i].type
      else if (!firstType) continue
      else type = firstType
      if (doc.schema.canContain(parent.type, type)) {
        let cost = (neutral ? 0 : 2) + (i < preferredContext ? context.length - i : i - preferredContext) + (toEnd ? 0 : 1e7)
        if (foundCost > cost) {
          found = {from: start, to: toEnd == null ? to : doc.resolve(toEnd), useContext: i + 1}
          foundCost = cost
        }
      }
    }
    if (isFitBarrier(parent.type) || !parent.parent) break
    start = parent.posBefore
  }
  if (found) return found

  // If the replacement range is an empty range at the start or end of
  // a plot, see if moving it out of the plot improves the fit.
  if (from.pos == to.pos && !from.inText) {
    let cx: Pos.Plot = from.parent

    for (let before = from.index ? null : from, after = from.isAtEnd(from.parent) ? from : null; before || after;) {
      for (let i = -1; i < context.length; i++) {
        let type = i >= 0 ? context[i].type : firstType
        if (!type) continue
        if (doc.schema.canContain(cx.node.type, type)) {
          let pos = before || after!
          return {from: pos, to: pos, useContext: i + 1}
        }
      }
      if (isFitBarrier(cx.node.type) || !cx.parent) break
      before = before && !before.index ? cx.posBefore : null
      after = after && after.pos == cx.end ? cx.posAfter : null
      cx = cx.parent
    }
  }

  return {from: from, to: to, useContext: 0}
}

function fitDeletion(doc: Plot.Doc, from: Pos, to: Pos) {
  let toDepth = to.depth
  let replFrom = from, replTo = to

  // Walk up the contexts (catching up on cxTo whenever depth reaches
  // its depth), tracking whether there is any content between the
  // current depth's start/end and from/to by counting tokens.
  for (let cx = from.parent, cxTo = to.parent, depth = from.depth, start = from.pos, end = to.pos;
       cx.parent; start--, cx = cx.parent, depth--) {
    // If there is content before from, or this is an isolating node, stop
    if (cx.start != start || isFitBarrier(cx.node.type)) break
    while (toDepth > depth) { cxTo = cxTo.parent!; toDepth--; end++ }
    let toAtEnd = toDepth == depth && cxTo.end == end // Check for content before to
    // Else if this is a completely covered set of siblings with
    // non-inline content, and the range isn't inside a single
    // textblock, pick the outermost such range and delete it
    // entirely.
    if (!cx.node.inlineContent && toAtEnd && cx.parent.start == cxTo.parent!.start &&
        !(from.parent.start == to.parent.start && from.parent.node.inlineContent)) {
      replFrom = cx.posBefore
      replTo = cx.posAfter
    }
  }

  return finishFit(doc, replFrom, replTo, noTokens)
}
