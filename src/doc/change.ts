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

// Used to represent the absence of the mark in SetMark (can't use a
// value like null because that may be a valid mark value)
const Clear = {}

function cmpValue(a: any, b: any) {
  return a === Clear || b === Clear ? a === b : compareDeep(a, b)
}

class Modification {
  constructor(
    readonly type: Mark.Type<unknown>,
    // For set-valued marks, rem and add are non-overlapping arrays
    // of values removed and added. For regular marks, they are the
    // removed value (or `Clear` if no value was removed) and the
    // value that replaces it (or `Clear` when removing). Only one
    // side can hold `Clear`.
    readonly rem: any,
    readonly add: any
  ) {}

  eq(other: Modification) {
    return other.type == this.type &&
      cmpValue(this.add, other.add) && cmpValue(this.rem, other.rem)
  }

  apply(marks: Mark.Set) {
    if (this.type.set) {
      if (this.rem.length) marks = this.type.of(this.rem).removeFromSet(marks)
      if (this.add.length) marks = this.type.of(this.add).addToSet(marks)
      return marks
    } else {
      return this.add === Clear ? this.type.of(this.rem).removeFromSet(marks) : this.type.of(this.add).addToSet(marks)
    }
  }

  toString() {
    return ((this.type.set ? this.add.length : this.add !== Clear) ? `+${this.type.of(this.add)}` : "") +
      ((this.type.set ? this.rem.length : this.rem != Clear) ? `-${this.type.of(this.rem)}` : "")
  }
}

function applyModifications(modifications: readonly Modification[], marks: Mark.Set, type: Node.Type) {
  return modifications.reduce((marks, mod) => mod.apply(marks), marks)
}

function invertModifications(mods: readonly Modification[]): readonly Modification[] {
  return mods.map(mod => new Modification(mod.type, mod.add, mod.rem))
}

function combineModifications(a: null | readonly Modification[], b: null | readonly Modification[]): null | readonly Modification[] {
  if (!a) return b
  if (!b) return a
  let result = a.slice()
  for (let mod of b) {
    let match = result.findIndex(m => m.type == mod.type)
    if (match < 0) {
      result.push(mod)
      continue
    }
    let other = result[match], {set} = mod.type
    if (set) {
      let plus = addSet(mod.add, other.add, set)
      let minus = addSet(mod.rem, other.rem, set)
      let shared = plus.filter(p => minus.some(m => set(p, m) == 0))
      if (shared.length) {
        plus = subtractSet(plus, shared, set)
        minus = subtractSet(minus, shared, set)
      }
      if (plus.length || minus.length) result[match] = new Modification(mod.type, minus, plus)
      else result.splice(match, 1)
    } else {
      if (other.rem === Clear && mod.add === Clear) result.splice(match, 1)
      else if (compareDeep(mod.rem, other.add)) result[match] = new Modification(mod.type, other.rem, mod.add)
    }
  }
  return result.length ? result : null
}

// Transform sets of modifications that start in the same doc across
// each other, so that applying `a` after `b` has the appropriate
// effect. `before` indicates whether `a` comes before `b` in the
// observeable change order.
function transformModifications(mods: null | readonly Modification[], over: null | readonly Modification[], before: boolean) {
  if (!mods || !over) return mods
  let result: Modification[] = []
  scan: for (let mod of mods) {
    let other = over.find(m => m.type == mod.type), {set} = mod.type
    if (!other || !before && mod.type.set) {
      result.push(mod)
    } else if (!before) {
      // Unless this is a removal of a mark that the other mod
      // changed, add an updated version that starts from `other.add`.
      if (mod.add !== Clear || other.add === Clear)
        result.push(new Modification(mod.type, other.add, mod.add))
    } else if (set) {
      let plus = subtractSet(subtractSet(mod.add, other.add, set), other.rem, set)
      let minus = subtractSet(subtractSet(mod.rem, other.add, set), other.rem, set)
      if (plus.length || minus.length) result.push(new Modification(mod.type, minus, plus))
    } else if (mod.add !== Clear && other.add === Clear) {
      // Other removes the mark, this one changes it to another value.
      // Add an add instead of the change.
      result.push(new Modification(mod.type, Clear, mod.add))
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
  let json: ModificationJSON = {mark: m.type.name}
  if (m.type.set ? m.rem.length : m.rem !== Clear) json.rem = m.rem
  if (m.type.set ? m.add.length : m.add !== Clear) json.add = m.add
  return json
}

function modificationFromJSON(schema: Schema, json: ModificationJSON): Modification {
  let {mark} = json, type: Mark.Type | undefined
  if (typeof mark != "string" || !(type = schema.getMark(mark)))
    throw new ValidationError("Invalid modification JSON")
  return new Modification(type, "rem" in json ? validate(type.spec.validate, json.rem) : type.set ? none : Clear,
                          "add" in json ? validate(type.spec.validate, json.add) : type.set ? none : Clear)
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
  get empty() { return this.sections.length == 0 || this.sections.length == 2 && this.sections[1] == -1 }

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
        if (val.length && typeof val[0] == "object" && "mark" in val[0]) {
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
  merge(doc: Plot.Doc, other: ChangeSet) { return merge(doc, this, other, true) }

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
        addSection(sections, data, len, mods ? -2 : -1, mods && invertModifications(mods))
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

  /// Create a change set from a description.
  static create(doc: Plot.Doc, spec: ChangeSet.Spec): ChangeSet {
    return createChangeSet(doc, spec)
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
  /// Representation of a single document change, as passed to {@link
  /// ChangeSet.create}. Changes can either affect marks (when `add`
  /// or `remove` is present), or replace a part of the document
  /// (otherwise). When neither a mark nor `insert` is present, the
  /// given range is deleted as if `insert: []` was given.
  export interface Change {
    /// The start position of the change.
    from: number
    /// The end position. When not given, this defaults to `from` for
    /// replacement changes, and `from + 1` for changes that add or
    /// remove marks.
    to?: number
    /// Replace the given range with precisely the given tokens.
    insert?: readonly Token[]
    /// Add the given mark to the given range.
    add?: Mark
    /// Remove the given mark from this range.
    remove?: Mark
  }

  /// A fitted change will fit its slice into or near the given
  /// document range. Will make sure the result is valid and the
  /// change doesn't unduly change the depth of content after it. When
  /// a slice with a {@link Slice.context context} is given, that will
  /// be used to inform the fit.
  export interface FittedChange {
    /// The start of the replaced range.
    from: number,
    /// The end of the replaced range. Defaults to `from`.
    to?: number,
    /// The content to insert.
    fit: Slice | readonly Token[]
  }

  /// Data type used to describe document changes, as argument to
  /// {@link ChangeSet.create} or the {@link Transaction.Spec.changes
  /// `changes` field} in a transaction spec. May take several forms:
  ///
  /// - A {@link ChangeSet.Change `Change` object} or array of such
  ///   objects, which describe a precise set of changes. These put
  ///   the responsibility for validity on the caller, and will not be
  ///   checked until they are applied.
  ///
  /// - A set of changes to be combined and then corrected, making
  ///   sure they add up to a valid set.
  ///
  /// - An existing change set.
  ///
  /// - A {@link ChangeSet.FittedChange fitted change}.
  ///
  /// - A group of change specs to resolve and {@link ChangeSet.merge merge}.
  ///
  /// All document positions in a given group of change specs refer to
  /// the document at the start of the change.
  export type Spec = ChangeSet |
    Change | readonly Change[] |
    {correct: Change | readonly Change[]} |
    FittedChange |
    {merge: readonly Spec[]}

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

type ModificationJSON = {mark: string, rem?: any, add?: any}

function sliceLen(tokens: readonly Token[]) {
  return tokens.reduce((l, e) => l + (e.tokenType == Token.Type.Node ? e.length : 1), 0)
}

function isArray<T>(val: readonly T[] | any): val is readonly T[] { return Array.isArray(val) }

function createChangeSet(doc: Plot.Doc, spec: ChangeSet.Spec): ChangeSet {
  if (isArray(spec)) return createPrecise(doc, spec)
  if (spec instanceof ChangeSet) return spec
  if ("merge" in spec) {
    let result: ChangeSet | undefined
    for (let input of spec.merge) {
      let set = input instanceof ChangeSet ? input : ChangeSet.create(doc, input)
      result = result ? result.merge(doc, set) : set
    }
    return result || ChangeSet.empty(doc.length)
  }
  if ("fit" in spec) {
    let {from, to, fit} = spec
    return fitChange(doc, from, to ?? from, fit instanceof Slice ? fit : Slice.of(fit))
  }
  if ("correct" in spec) return createPrecise(doc, isArray(spec.correct) ? spec.correct : [spec.correct]).correct(doc)
  return createPrecise(doc, [spec])
}

function createPrecise(doc: Plot.Doc, changes: readonly ChangeSet.Change[]): ChangeSet {
  let at = 0
  for (let change of changes) {
    if (change.from < at) {
      changes = changes.slice().sort((a, b) => a.from - b.from)
      break
    }
    at = change.to ?? change.from
  }

  let sections: number[] = [], data: SectionData[] = [], sectionPos = 0
  let section = (from: number, to: number, ins: number, d: SectionData) => {
    if (sectionPos < from) addSection(sections, data, from - sectionPos, -1, null)
    addSection(sections, data, to - from, ins, d)
    sectionPos = to
  }
  let spilled: ChangeSet.Change[] = []

  for (let change of changes) {
    let {from, to, insert, add, remove} = change
    if (from < sectionPos) {
      spilled.push(change)
    } else if (add || remove) {
      if (to == null) to = from + 1
      if (insert) throw new Error("A change cannot both change marks and replace content")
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
            section(from, to, -2, [new Modification(add.type, none, plus)])
          } else if (!has || !has.eq(add)) {
            section(from, to, -2, [new Modification(add.type, has ? has.value : Clear, add.value)])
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
            section(from, to, -2, [new Modification(remove.type as any, left, none)])
          } else {
            let is = remove.isInSet(node.tag.marks)
            if (!is) return false
            section(from, to, -2, [new Modification(remove.type, is.value, Clear)])
          }
          return true
        })
      }
    } else {
      if (to == null) to = from
      if (from < sectionPos) {
        spilled.push(change)
      } else {
        if (!insert) insert = []
        section(from, to, sliceLen(insert), insert)
      }
    }
  }
  if (sectionPos < doc.length) addSection(sections, data, doc.length - sectionPos, -1, null)
  let set = ChangeSet.new(sections, data)
  return spilled.length ? merge(doc, set, createPrecise(doc, spilled), false) : set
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
      let mods = transformModifications(a.mods, b.mods, before)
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

function merge(doc: Plot.Doc, a: ChangeSet, b: ChangeSet, fit: boolean) {
  if (a.empty) return b
  if (b.empty) return a
  let tr = transform(b, a, doc, false, fit)
  return a.compose(fit && tr.fix ? tr.set.compose(tr.fix) : tr.set)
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
  Synthetic = 2,  // Inserted as a fit wrapper
  Frozen = 4      // Must not be closed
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
      this.top.flags &= ~FitFlag.NeedsChild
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
      if (top.flags & FitFlag.Frozen) {
        this.patch(1)
      } else {
        if (top.flags & FitFlag.NeedsChild) this.patch(0, this.schema.createDefault(top.type))
        this.stack.pop()
        if (inserting) this.stackDelta--
      }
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

function finishFit(doc: Plot.Doc, from: Pos, to: Pos, tokens: readonly Token[], floor = -1) {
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
  if (end.parent.type.inlineContent && end.parent.parent) end = end.parent.posAfter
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
  let floorLevel = floor > -1 ? fitter.stack[fitter.stack.length - 1 - floor] : null
  if (floorLevel) floorLevel.flags |= FitFlag.Frozen
  addSection(sections, data, to.pos - from.pos, sliceLen(tokens), tokens)
  fitter.replaced(tokens, from.pos, to.pos)
  if (floorLevel) floorLevel.flags &= ~FitFlag.Frozen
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

  return finishFit(doc, fitted.from, fitted.to, content, findFitFloor(fitted.from, slice))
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

function getExcessAtomCloseTokens(slice: Slice): Plot.Type[] {
  if (!slice.context.length) return []
  let found: Plot.Type[] = [], depth = 0, minDepth = 0
  for (let token of slice.content) {
    if (token.tokenType == Token.Type.Open) depth++
    else if (token.tokenType == Token.Type.Close) minDepth = Math.min(--depth, minDepth)
  }
  for (let i = -1, index = slice.context.length - 1; i >= minDepth && index >= 0; i--, index--) {
    let plot = slice.context[index]
    if (plot.type.isolating) found.push(plot.type)
  }
  return found
}

// Find the closest isolating node around `from` that should never be
// closed by the slice's content. Return a depth offset.
function findFitFloor(from: Pos, slice: Slice) {
  let excess: Plot.Type[] | undefined
  for (let {parent} = from, off = 0; parent.parent; parent = parent.parent, off++) {
    if (parent.type.isolating) {
      if (!excess) excess = getExcessAtomCloseTokens(slice)
      if (excess.length && excess[0] == parent.type) excess.shift()
      else return off
    }
  }
  return -1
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
      replTo = cxTo.posAfter
    }
  }

  return finishFit(doc, replFrom, replTo, noTokens)
}
