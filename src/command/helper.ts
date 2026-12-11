import {Plot, Node, Mark, Pos, Leaf, Token, ChangeSet, Schema} from "wordgard/doc"
import {GardSelection, GardState, Transaction} from "wordgard/state"
import {findClusterBreak} from "@marijn/find-cluster-break"

export function replacementMarks(doc: Plot.Doc, from: number, to: number): Mark.Set {
  if (from >= to) return Mark.none
  let start = doc.resolve(from), end = doc.resolve(to), block = start.textblockParent
  if (!block || block.start != end.textblockParent?.start) return Mark.none
  let marks: Mark.Set | null = null
  doc.iterate(from, to, node => {
    if (node.isText) marks = marks ? marks.filter(mark => mark.isInSet(node.marks)) : node.marks
  })
  return marks || Mark.none
}

/// If the cursor is in an empty textblock that can be lifted out of a
/// parent, return a transaction that does this. Unless
/// `splitListItem` is set to false, if the block is part of a
/// continued list item, this function will split the item above the
/// block before it lifts it.
export function liftEmptyBlock(state: GardState, splitListItem = true): Transaction.Spec | false {
  if (!state.selection.isCursor) return false
  let sel = state.sel, block = sel.head.textblockParent
  if (!block || !sel.head.isAtStart(block) || !sel.head.isAtEnd(block)) return false

  if (splitListItem && block.parent?.parent && block.index && block.parent.parent.node.type.hasRole(Node.Role.List))
    return {
      changes: {from: block.before, insert: [Plot.End, block.parent.node.tag]},
      scrollIntoView: true,
      userEvent: "split.list"
    }

  return liftBlock(state, block)
}

/// Lift the textblock that the cursor is at the start of out of its
/// innermost parent, if possible.
export function liftTextblock(state: GardState): Transaction.Spec | false {
  if (!state.selection.isCursor) return false
  let {head} = state.sel, block = head.textblockParent
  return !block || !head.isAtStart(block) ? false : liftBlock(state, block)
}

function liftBlock(state: GardState, block: Pos.Plot): Transaction.Spec | false {
  let start = block.before, end = block.after, before: Token[] = [], after: Token[] = []
  for (let level = block.parent, index = block.index, atStart = true, atEnd = true, first = true;
       level; first = false, index = level.index, level = level.parent) {
    if (!first && state.schema.canContain(level.node.type, block.node.type)) return {
      changes: [
        {from: start, to: block.before, insert: before},
        {from: block.after, to: end, insert: after}
      ],
      scrollIntoView: true,
      userEvent: "unwrap"
    }
    if (level.node.isInline || level.node.type.isolating) break
    if (index) atStart = false
    if (atStart) start--
    else before.push(Plot.End)
    if (index < level.node.content.length - 1) atEnd = false
    if (atEnd) end++
    else after.unshift(atStart ? level.node.tag : level.node.tag.split(false))
  }
  return false
}

/// If the selection is in a {@link Plot.Spec.preserveWhitespace
/// `preserveWhitespace`} textblock, replace the selected content with
/// a {@link Schema.lineBreak line break}.
///
/// If the selection additionally is a cursor on an otherwise empty
/// line after a blank line, split or trunctate (if at end) the parent
/// textblock and create a blank default text block in place of the
/// empty line.
export function enterInCode(state: GardState): Transaction.Spec | false {
  let {sel} = state, {head} = sel
  if (!head.parent.node.inlineContent || !head.parent.node.type.preserveWhitespace ||
      head.parent.start != sel.anchor.parent.start || !state.schema.lineBreak) return false

  // If on empty line after two line breaks, split or truncate the block
  if (sel.selection.empty && head.parent.parent && !head.inText && head.index > 1 &&
      head.nodeBefore!.type == state.schema.lineBreak.type &&
      (head.pos == head.parent.end || head.nodeAfter!.type == state.schema.lineBreak.type) &&
      head.parent.node.content[head.index - 2].type == state.schema.lineBreak.type) {
    let textblock = state.schema.defaultContentPlot(head.parent.parent.node.type)
    if (textblock?.type.inlineContent) return {
      changes: {
        from: head.pos - 2, to: head.pos + 1,
        insert: head.pos == head.parent.end ? [Plot.End, textblock, Plot.End]
          : [Plot.End, textblock, Plot.End, head.parent.node.tag]
      },
      selection: GardSelection.cursor(head.pos, -1),
      scrollIntoView: true,
      userEvent: "split.textblock"
    }
  }

  return {
    changes: {from: sel.from.pos, to: sel.to.pos, insert: [state.schema.lineBreak]},
    selection: GardSelection.cursor(sel.from.pos + 1, -1),
    scrollIntoView: true,
    userEvent: "input"
  }
}

/// Split the textblock at the cursor position, if any. If the
/// textblock is the first child of a list item, also split that item,
/// unless `splitListItem` is false.
export function splitTextblock(state: GardState, splitListItem = true): Transaction.Spec | false {
  let {from, to} = state.sel, {schema} = state.doc
  let before = from.textblockParent
  if (!before || !before.parent || before.node.type.isolating) return false
  let tokens: Token[] = []
  for (let p = from.parent;; p = p.parent!) {
    tokens.push(Plot.End)
    if (p == before) break
  }

  if (splitListItem && !before.parent.node.type.hasRole(Node.Role.List) &&
      before.isFirst && before.parent.parent?.node.type.hasRole(Node.Role.List))
    tokens.push(Plot.End, before.parent.node.tag.split(false))

  let after = to.textblockParent
  if (after) {
    let atEnd = true, insert = tokens.length
    for (let p = to.parent, index = to.index;; index = p.index + 1, p = p.parent!) {
      if (index < p.node.content.length) atEnd = false
      let tag = p.node.tag.split(atEnd), nextTag = atEnd && !p.node.type.spec.preserveOnSplitAtEnd ? null : tag
      if (!nextTag || !schema.canContain(p.parent!.node.type, tag.type)) {
        if (!atEnd) return false
        let defaultType = schema.defaultContentPlot(p.parent!.node.type)
        if (defaultType) tag = schema.withMarksFrom(tag, defaultType)
        else return false
      }
      tokens.splice(insert, 0, tag)
      if (p == after) break
    }
  }
  let changes: ChangeSet.Spec[] = [{
    from: from.pos, to: to.pos,
    insert: tokens
  }]
  if (from.isAtStart(before)) {
    let deflt = schema.defaultContentPlot(before.parent.node.type)
    if (deflt && !deflt.eq(before.node.tag))
      changes.unshift({
        from: before.before, to: before.start,
        insert: [schema.withMarksFrom(before.node.tag, deflt)]
      })
  }
  let changeSet = ChangeSet.create(state.doc, {correct: changes, local: true})
  return {
    changes: changeSet,
    selection: GardSelection.cursor(changeSet.mapPos(to.pos, 1)),
    scrollIntoView: true,
    userEvent: "split.textblock"
  }
}

/// Returns a transaction that deletes the selection, or false if the
/// selection is empty.
export function deleteSelection(state: GardState): Transaction.Spec | false {
  let {ranges} = state.selection
  if (ranges.every(r => r.from == r.to)) return false
  return autoJoinBlocks(state, {
    changes: {
      correct: ranges.filter(r => r.from < r.to).map(r => ({from: r.from, to: r.to, fit: true})),
      local: true
    },
    selection: (cx, changes) => state.selection instanceof GardSelection.Text
      ? GardSelection.near(cx, changes.mapPos(state.selection.head, -1), -1)
      : state.selection.map(changes, cx),
    scrollIntoView: true,
    userEvent: "delete.selection"
  })
}

/// If the cursor is inside an empty plot, return a transaction that
/// deletes the entire plot. `dir` determines which way the cursor
/// moves after the deletion.
export function deleteEmptyPlot(state: GardState, dir: -1 | 1 = -1): Transaction.Spec | false {
  if (!state.selection.isCursor) return false
  let plot = state.sel.head.parent
  if (!plot.parent || plot.start < plot.end) return false
  // Check whether the deletion can be done without violating schema constraints
  for (let parent: Pos.Plot | null = plot.parent;; parent = parent.parent) {
    if (!parent || parent.node.type.isolating) return false
    if (parent.node.content.length > 1 || parent.node.type.canBeEmpty) break
  }
  return {
    changes: {from: plot.before, to: plot.after, fit: true},
    selection: (cx, changes) => GardSelection.near(cx, changes.mapPos(state.selection.head), dir, dir),
    scrollIntoView: true,
    userEvent: dir < 0 ? "delete.backward" : "delete.forward"
  }
}

/// If the cursor is at the start of a textblock that can be joined to
/// a textblock before it, return a transaction to performs this join.
export function joinBackward(state: GardState): Transaction.Spec | false {
  if (!state.selection.isCursor) return false
  let {head} = state.sel, block = head.textblockParent
  if (!block || !head.isAtStart(block) || block.node.type.isolating) return false
  let scan = block, target = scan.node
  while (!scan.index) {
    if (!scan.parent) return false
    scan = scan.parent
    if (scan.node.type.isolating || !scan.node.isBlock) return false
  }
  let before = scan.previousSibling!, parent = scan.parent!.node, pos = scan.start - 1
  while (before.isLeaf || !before.isTextblock) {
    if (before.isLeaf || state.isAtom(before.type) || before.type.isolating || !before.isBlock) return false
    let last = before.content.length - 1
    if (last < 0) return false
    parent = before
    before = before.content[last]
    pos--
  }
  let {schema} = state.doc
  let changes = [
    joinBlocks(state.doc.resolve(pos - 1).parent, block),
    clearNonFitting(schema, block, before.type)
  ]
  if (!before.content.length && !before.tag.eq(target.tag) && schema.canContain(parent.type, target.type))
    changes.push({
      from: pos - before.length, to: pos - before.length + 1,
      insert: [schema.withMarksFrom(before.tag, target.tag)]
    })
  let changeSet = ChangeSet.create(state.doc, changes)
  return {
    changes: changeSet,
    selection: GardSelection.cursor(changeSet.mapPos(head.pos), -1),
    scrollIntoView: true,
    userEvent: "join.backward"
  }
}

/// If the cursor is at the start of a list item that has another item
/// before it, return a transaction that joins those two items.
export function joinListItems(state: GardState): Transaction.Spec | false {
  if (!state.selection.isCursor) return false
  let {head} = state.sel
  if (head.index || head.inText) return false
  for (let scan = head.parent;;) {
    let next = scan.parent
    if (!next) return false
    if (scan.node.isBlock && next.node.type.hasRole(Node.Role.List)) {
      const prev = scan.previousSibling
      if (!prev || !prev.isLeaf && scan.node.content.some(ch => !state.schema.canContain(prev.type, ch.type))) return false
      return {
        changes: {from: scan.before - 1, to: scan.before + 1},
        userEvent: "join.backward.list",
        scrollIntoView: true
      }
    }
    if (scan.index) return false
    scan = next
  }
}

/// If the cursor is at the end of a textblock that can be joined to
/// the textblock after it, return a transaction that performs this
/// join.
export function joinForward(state: GardState): Transaction.Spec | false {
  if (!state.selection.isCursor) return false
  let {head} = state.sel, block = head.textblockParent
  if (!block || !head.isAtEnd(block) || block.node.type.isolating) return false
  let scan = block, target = scan.node
  for (;;) {
    if (!scan.parent) return false
    if (scan.index < scan.parent.node.content.length - 1) break
    scan = scan.parent
    if (scan.node.type.isolating || !scan.node.isBlock) return false
  }
  let after = scan.nextSibling!, parent = scan.parent.node, pos = scan.after
  while (after.isLeaf || !after.isTextblock) {
    if (after.isLeaf || after.type.isolating || state.isAtom(after.type) || !after.isBlock || !after.content.length)
      return false
    parent = after
    after = after.content[0]
    pos++
  }
  let blockAfter = state.doc.resolveNode(pos) as Pos.Plot
  let {schema} = state.doc
  let changes = [
    joinBlocks(block, blockAfter),
    clearNonFitting(schema, blockAfter, target.type)
  ]
  if (!target.content.length && !target.tag.eq(after.tag) && schema.canContain(parent.type, after.type))
    changes.push({
      from: block.before, to: block.start,
      insert: [schema.withMarksFrom(target.tag, after.tag)]
    })
  return {
    changes,
    scrollIntoView: true,
    userEvent: "join.forward"
  }
}

/// Create a transaction that deletes the atomic node or text
/// cluster/word in front of the cursor, if possible.
export function deleteBackward(state: GardState, word = false): Transaction.Spec | false {
  if (!state.selection.isCursor) return false

  let sel = state.sel
  let {parent: scan, index, pos} = sel.head
  if (!sel.head.inText) while (!index) {
    if (scan.node.type.isolating || !scan.parent || (!scan.node.contentLength && scan.node.isInline))
      return false
    index = scan.index
    scan = scan.parent
    pos--
  }
  let next = sel.head.inText ? sel.head.nodeBefore! : scan.node.content[--index]
  for (;;) {
    if (next.isPlot && next.type.isolating) return false
    if (next.isLeaf || state.isAtom(next.type) || !next.content.length) break
    next = next.content[next.content.length - 1]
    pos--
  }
  if (next.is(Leaf.Text)) {
    let size = 0
    if (word) {
      for (let i = next.param.length, type: "a" | "p" | undefined;;) {
        let ch = next.param[i - 1]
        if (/\s/.test(ch)) {
          if (type) break
        } else {
          let next: "a" | "p" = /[\p{Alphabetic}\p{Number}]/u.test(ch) ? "a" : "p"
          if (!type) type = next
          else if (type != next) break
        }
        i--; size++
        if (i == 0) {
          if (!index) break
          next = scan.node.content[--index]
          if (!next.is(Leaf.Text)) break
          i = next.param.length
        }
      }
    } else {
      size = next.length - findClusterBreak(next.param, next.length, false)
    }
    return {
      changes: {from: pos - size, to: pos},
      scrollIntoView: true,
      userEvent: "delete.backward"
    }
  }
  // Delete the next node, plus, if it's a block, all parents that contain only it.
  let from = pos - next.length, to = pos
  let parent: Pos.Plot | null = state.doc.resolve(pos).parent
  if (next.isBlock) while (parent && parent.node.isBlock && parent.node.content.length == 1) {
    if (!parent.parent) return false
    parent = parent.parent
    from--; to++
  }
  return {
    changes: {from, to},
    scrollIntoView: true,
    userEvent: "delete.backward"
  }
}

/// Return a transaction that deletes the element (text cluster or
/// leaf node) after the cursor, if any.
export function deleteForward(state: GardState, word = false): Transaction.Spec | false {
  if (!state.selection.isCursor) return false

  let sel = state.sel
  let {parent: scan, index, pos} = sel.head
  if (!sel.head.inText) while (index == scan.node.content.length) {
    if (scan.node.type.isolating || !scan.parent || (!scan.node.contentLength && scan.node.isInline)) return false
    index = scan.index + 1
    scan = scan.parent
    pos++
  }
  let next = sel.head.inText ? sel.head.nodeAfter! : scan.node.content[index]
  for (;;) {
    if (next.isPlot && next.type.isolating) return false
    if (next.isLeaf || state.isAtom(next.type) || !next.content.length) break
    next = next.content[0]
    pos++
  }
  if (next.is(Leaf.Text)) {
    let size = 0
    if (word) {
      for (let i = 0, type: "a" | "p" | undefined;;) {
        let ch = next.param[i]
        if (/\s/.test(ch)) {
          if (type) break
        } else {
          let next: "a" | "p" = /[\p{Alphabetic}\p{Number}]/u.test(ch) ? "a" : "p"
          if (!type) type = next
          else if (type != next) break
        }
        i++; size++
        if (i == next.param.length) {
          if (index == scan.node.content.length - 1) break
          next = scan.node.content[++index]
          if (!next.is(Leaf.Text)) break
          i = 0
        }
      }
    } else {
      size = findClusterBreak(next.param, 0)
    }
    return {
      changes: {from: pos, to: pos + size},
      scrollIntoView: true,
      userEvent: "delete.forward"
    }
  }
  // Delete the node ahead, plus all parents that it completely fills
  let from = pos, to = pos + next.length
  let parent: Pos.Plot | null = state.doc.resolve(pos).parent
  if (next.isBlock) while (parent && parent.node.isBlock && parent.node.content.length == 1) {
    if (!parent.parent) return false
    parent = parent.parent
    from--; to++
  }
  return {
    changes: {from, to},
    scrollIntoView: true,
    userEvent: "delete.forward"
  }
}

/// Get an array of all textblocks that contain part of the selection.
export function selectedTextblocks(state: GardState) {
  let textblocks: Pos.Plot[] = [], lastBlock = -1
  for (let {from, to} of state.selection.ranges) {
    state.doc.iterate(from, to, (node, pos, parent) => {
      if (node.isPlot && node.isTextblock && pos > lastBlock) {
        textblocks.push(state.doc.resolveNode(pos) as Pos.Plot)
        lastBlock = pos
      }
    })
  }
  return textblocks
}

/// Remove all content in `node` that is not allowed to appear in
/// `type`.
export function clearNonFitting(schema: Schema, node: Pos.Plot, type: Plot.Type): ChangeSet.Spec {
  let changes: ChangeSet.Spec[] = []
  for (let i = 0, pos = node.start; i < node.node.content.length; i++) {
    let child = node.node.content[i], end = pos + child.length
    if (!schema.canContain(type, child.type)) changes.push({from: pos, to: end})
    pos = end
  }
  return changes
}

/// Find a way to wrap the blocks betwen `from` and `to` in a node
/// with the given tag. Returns precise start and end positions where
/// a wrap is possible, or null if none is possible.
export function findWrappable(from: Pos, to: Pos, wrapper: Plot.Tag) {
  let dFrom = from.depth, dTo = to.depth
  let pFrom = from.parent, pTo = to.parent
  while (dFrom > dTo) { pFrom = pFrom.parent!; dFrom-- }
  while (dTo > dFrom) { pTo = pTo.parent!; dTo-- }
  let {schema} = from.doc
  for (;;) {
    if (!pFrom.parent || pFrom.node.type.isolating) return null
    if (pFrom.parent.start == pTo.parent!.start && schema.canContain(pFrom.parent.node.type, wrapper.type)) break
    pFrom = pFrom.parent; pTo = pTo.parent!
  }
  for (let i = pFrom.index; i < pTo.index + 1; i++) {
    let ch = pFrom.parent.node.content[i]
    if (!schema.findWrapping(wrapper.type, ch.type)) return null
  }
  return {from: Pos.create(pFrom.parent, pFrom.before, pFrom.index, 0),
          to: Pos.create(pFrom.parent, pTo.after, pTo.index + 1, 0)}
}

/// Wrap the given range in the given wrapper tag. The caller is
/// responsible for verifying that this is actually a valid wrapping.
/// It is recommended to use {@link findWrappable} for finding wrap
/// positions in non-trivial situations.
export function wrapBlockRange(range: {from: Pos, to: Pos}, wrapper: Plot.Tag) {
  let changes: ChangeSet.Spec[] = [], parent = range.from.parent.node
  for (let i = range.from.index, openWrappers = 0, pos = range.from.pos;; i++) {
    let tokens: Token[] = []
    for (let j = 0; j < openWrappers; j++) tokens.push(Plot.End)
    if (i == range.from.index) {
      tokens.push(wrapper)
    } else if (i == range.to.index) {
      tokens.push(Plot.End)
      changes.push({from: pos, insert: tokens})
      break
    }
    let child = parent.content[i]
    let {schema} = range.from.doc
    let wrapping = schema.findWrapping(wrapper.type, child.type)!
    for (let tag of wrapping) tokens.push(tag)
    openWrappers = wrapping.length
    changes.push({from: pos, insert: tokens})
    pos += child.length
  }
  return changes
}

function textblockChild(schema: Schema, type: Plot.Type) {
  let wrap = schema.findWrapping(type, Leaf.Text)
  return wrap && wrap.length == 1 ? wrap[0] : null
}

/// Find the set of block nodes around the given range that match the
/// predicate (if any) and can be unwrapped, meaning their content
/// gets moved out to a parent node.
export function findUnwrappable(schema: Schema, from: Pos, to: Pos, query?: Node.Query) {
  let dFrom = from.depth, dTo = to.depth
  let fromStart = from.parent.node.inlineContent ? from.parent.start : from.pos
  let fromTextblock = from.textblockParent?.node.type
  let toEnd = to.parent.node.inlineContent ? to.parent.end : to.pos
  let innerCandidates: Pos.Plot[] = []
  let outerCandidates: Pos.Plot[] = []
  let {doc} = from
  doc.iterate(fromStart, toEnd, (node, p, parent) => {
    if (node.isBlock && node.isPlot && !node.inlineContent && parent &&
        (fromTextblock ? doc.schema.canContain(parent.type, fromTextblock) : textblockChild(doc.schema, parent.type)) &&
        (!query || schema.matchNode(node.type, query))) {
      let pos = doc.resolveNode(p) as Pos.Plot, depth = pos.depth
      if (pos.before >= fromStart - (dFrom - depth + 1) && pos.after <= toEnd + (dTo - depth + 1))
        innerCandidates.push(pos)
      else
        outerCandidates.push(pos)
    }
  })
  let candidates = innerCandidates.length
    ? innerCandidates.sort((a, b) => (b.after - b.before) - (a.after - a.before))
    : outerCandidates.sort((a, b) => (a.after - a.before) - (b.after - b.before))
  if (!candidates.length) return null
  // Delete those that overlap earlier nodes
  for (let i = 1; i < candidates.length; i++) {
    let cur = candidates[i]
    for (let j = 0; j < i; j++) {
      let other = candidates[j]
      if (cur.after > other.before && cur.before < other.after) {
        candidates.splice(i--, 1)
        break
      }
    }
  }
  return candidates
}

/// Unwrap the given block node, or the node's children between `from`
/// and `to`.
export function doUnwrapBlock(block: Pos.Plot, from?: number, to?: number): ChangeSet.Spec {
  let changes: ChangeSet.Spec[] = [], {schema} = block.doc
  let outer = block.parent!.node, wrapText = textblockChild(schema, outer.type)

  // The start of the gap we're currently moving over
  let gapStart = block.before
  // Track the current depth relative to the start of the gap
  let skippedDepth = 0
  // Emit a change that replaces the current gap with the given tokens
  let replaceGap = (to: number, tokens: Token[]) => {
    for (let i = 0; i < skippedDepth; i++) tokens.unshift(Plot.End)
    skippedDepth = 0
    if (to > gapStart || tokens.length)
      changes.push({from: gapStart, to, insert: tokens})
  }

  // Scan through the block
  let parent = block, index = 0, pos = block.start
  for (;;) {
    if (index == parent.node.content.length) {
      if (parent == block) { // End of entire block, delete closing tokens
        let tokens: Token[] = []
        // If parent becomes empty, put in a default replacement block
        if (gapStart == block.before && outer.content.length == 1) {
          let deflt = schema.createDefault(outer.type)
          if (deflt) tokens.push(deflt)
        }
        replaceGap(block.after, tokens)
        break
      } else { // Move out of an inner block
        if (gapStart == pos && skippedDepth > 0) {
          gapStart++
          skippedDepth--
        }
        pos++
        index = parent.index + 1
        parent = parent.parent!
      }
    } else {
      let next = parent.node.content[index]
      // Can be lifted
      if (schema.canContain(outer.type, next.type) || wrapText && next.isPlot && next.inlineContent) {
        if (from != null && pos + next.length <= from) { // Before from
          pos += next.length
          gapStart = pos
          // Reset skippedDepth to the depth after this node
          skippedDepth = 1
          for (let cx = parent; cx != block; cx = cx.parent!) skippedDepth++
          index++
        } else if (to != null && pos >= to) { // After to
          let tokens: Token[] = [], upto = pos
          // Create open tokens for the end of the unwrap, and exit
          for (let cx = parent, i = tokens.length, atStart = !index;; cx = cx.parent!) {
            if (cx.index > 0) atStart = false
            if (atStart) upto--
            else tokens.splice(i, 0, cx.node.tag.split(false))
            if (cx == block) break
          }
          replaceGap(upto, tokens)
          break
        } else {
          // Make sure this element is removed from the unwrapped parent
          if (schema.canContain(outer.type, next.type)) {
            replaceGap(pos, [])
          } else {
            // If it doesn't fit directly but can be moved into a
            // different text block, do that
            replaceGap(pos + 1, [wrapText!])
            changes.push(clearNonFitting(schema, Pos.Plot.create(parent, next as Plot, pos, index), wrapText!.type))
          }
          pos += next.length
          index++
          gapStart = pos
        }
      } else if (next.isLeaf || next.type.isolating) {
        // Skip leaves and isolating nodes that cannot be moved up
        pos += next.length
        index++
      } else {
        // Enter anything else
        parent = Pos.Plot.create(parent, next, pos, index)
        index = 0
        pos++
      }
    }
  }
  return changes
}

/// Join two adjacent (only separated by first a sequence of block end
/// tokens and then a sequence of block open tokens) block plots.
export function joinBlocks(before: Pos.Plot, after: Pos.Plot): ChangeSet.Spec {
  let changes: ChangeSet.Spec[] = [{from: before.end, to: after.start}]
  let dBefore = before.depth, dAfter = after.depth
  let tokensAfter: Token[] = [], posAfter = after.after, end = posAfter
  if (dBefore > dAfter) {
    let extraContext: Plot.Tag[] = []
    for (let i = dBefore - dAfter, level = before.parent!; i > 0; i--, level = level.parent!)
      extraContext.push(level.node.tag)
    let nodeAfter = after.nextSibling
    for (let i = dBefore - dAfter - 1, joining = true; i >= 0; i--) {
      let context = extraContext[i]
      if (!joining || !nodeAfter || nodeAfter.isLeaf || nodeAfter.type != context.type || !context.type.spec.autoJoin ||
          (typeof context.type.spec.autoJoin == "function" && !context.type.spec.autoJoin(context, nodeAfter.tag)))
        joining = false
      if (joining) end++
      else tokensAfter.push(Plot.End)
    }
  } else if (dAfter > dBefore) {
    for (let i = dAfter - dBefore, level = after, atEnd = true; i > 0; i--, level = level.parent!) {
      if (level.nextSibling) atEnd = false
      if (atEnd) end++
      else tokensAfter.unshift(level.parent!.node.tag)
    }
  }
  if (tokensAfter.length || end > posAfter)
    changes.push({from: posAfter, to: end, insert: tokensAfter})
  return changes
}

/// Query whether the given range has any content to which the given
/// mark or mark type could be added.
export function canAddMarkInRange(doc: Plot.Doc, from: number, to: number, mark: Mark | Mark.Type) {
  let found = false, type = mark instanceof Mark.Type ? mark : mark.type
  doc.iterate(from, to, node => {
    if (found || mark.isInSet(node.tag.marks)) return false
    if (doc.schema.markAllowed(type, node.type)) found = true
    return true
  })
  return found
}

/// Post-process the given transaction spec to check for any block
/// boundaries touched by the changes in it that can be {@link
/// Plot.Spec.autoJoin auto-joined}. If any are found, the spec is
/// updated to perform those joins.
export function autoJoinBlocks(state: GardState, tr: Transaction.Spec): Transaction.Spec {
  if (!tr.changes) return tr
  let changes = ChangeSet.create(state.doc, tr.changes), doc = changes.apply(state.doc)
  if (changes.empty) return tr
  let append: ChangeSet.Spec[] = []
  let cursor = doc.resolve(0), check = (pos: number) => {
    cursor = cursor.advance(pos - cursor.pos)
    let before = cursor.nodeBefore, after = cursor.nodeAfter
    if (before && after && before.isPlot && before.isBlock && after.isPlot && after.type == before.type) {
      let {autoJoin} = after.type.spec
      if (autoJoin && (typeof autoJoin != "function" || autoJoin(before.tag, after.tag))) {
        let from = pos - 1, to = pos + 1
        for (;;) {
          let last: Node | null = before!.lastChild, first: Node | null = after!.firstChild
          if (!first || !last || first.isLeaf || last.isLeaf || first.type != last.type || first.isInline) break
          autoJoin = last.type.spec.autoJoin
          if (!autoJoin || (typeof autoJoin == "function" && !autoJoin(last.tag, first.tag))) break
          from--, to++
          before = last; after = first
        }
        append.push({from, to})
      }
    }
  }

  changes.iterGaps(() => {}, (_fromA, _toA, fromB, toB) => {
    check(fromB)
    if (toB > fromB) check(toB)
  })
  if (!append.length) return {...tr, changes}
  return Transaction.merge(state, tr, {changes: append, sequential: true})
}
