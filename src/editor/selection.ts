import {GardSelection} from "wordgard/state"
import {Pos} from "wordgard/doc"
import {Wordgard} from "./editor"
import {type CoordPos} from "./tile"
import {isEquivalentPosition, getSelection, SelectionRange} from "./dom"

export function setDOMSelection(wg: Wordgard) {
  let {anchor, head, anchorSide, headSide} = wg.state.selection
  let anchorDOM = wg.docTile.resolve(anchor, anchorSide)
  let headDOM = head == anchor ? anchorDOM : wg.docTile.resolve(head, headSide)
  let domSel = getSelection(wg.root)
  if (!domSel) return
  if (domSel.focusNode &&
      isEquivalentPosition(anchorDOM.dom, anchorDOM.offset, domSel.anchorNode!, domSel.anchorOffset) &&
      isEquivalentPosition(headDOM.dom, headDOM.offset, domSel.focusNode!, domSel.focusOffset))
    return

  // Selection.extend can be used to create an 'inverted' selection
  // (one where the focus is before the anchor)
  domSel.collapse(anchorDOM.dom, anchorDOM.offset)
  let failed = false
  if (anchor != head) try {
    domSel.extend(headDOM.dom, headDOM.offset)
  } catch (_) {
    // Safari may raise an exception when the editor is hidden
    failed = true
  }
  if (!failed) wg.observer.setSelectionRange(anchorDOM, headDOM)
}

export function readDOMSelection(wg: Wordgard, range: SelectionRange) {
  let anchor = wg.posAtDOM(range.anchorNode!, range.anchorOffset)
  let head = range.anchorNode == range.focusNode && range.anchorOffset == range.focusOffset ? anchor
    : wg.posAtDOM(range.focusNode!, range.focusOffset)
  return GardSelection.range(anchor, head)
}

export function selectionFromTouch(event: TouchEvent, wg: Wordgard) {
  let pos = wg.posAtCoords({x: event.touches[0].clientX, y: event.touches[0].clientY})
  if (pos.target != null) {
    let target = wg.state.doc.nodeAt(pos.target)
    if (target && target.type.isSelectable && wg.state.isAtom(target.type))
      return GardSelection.node(pos.target, target)
  }
  return GardSelection.near(wg.state, pos.pos, pos.side)
}

export function rangeForClick(wg: Wordgard, pos: CoordPos, type: number): GardSelection {
  if (type < 3 && pos.target != null) {
    let target = wg.state.doc.nodeAt(pos.target)
    if (target && target.type.isSelectable && wg.state.isAtom(target.type))
      return GardSelection.node(pos.target, target)
  }
  if (type == 1) { // Single click
    return GardSelection.near(wg.state, pos.pos, pos.side, pos.side)
  } else if (type == 2) { // Double click
    let group = wg.state.groupAt(pos.pos, 0)
    return group ? GardSelection.undirectionalRange(group.from, group.to) : GardSelection.near(wg.state, pos.pos, pos.side)
  } else { // Triple click
    let cx = wg.state.doc.resolve(pos.pos), block = cx.textblockParent
    if (block) return GardSelection.undirectionalRange(block.start, block.end)
    else return GardSelection.near(wg.state, pos.pos, pos.side)
  }
}

const Y_STEP = 2

export function moveVertically(
  wg: Wordgard, start: GardSelection, forward: boolean,
  distance: number = 0, selectNode = false
): GardSelection | null {
  let editorRect = wg.contentDOM.getBoundingClientRect()
  let coords = wg.coordsAtPos(start.head, start.headSide)
  let baseLTR = wg.state.textLTR
  let goalColumn = start.goalColumn ?? (baseLTR ? coords.left - editorRect.left : editorRect.right - coords.left)
  let x = baseLTR ? editorRect.left + goalColumn : editorRect.right - goalColumn
  let y = forward ? coords.bottom + distance : coords.top - distance, startY = y
  for (let scan = start.head;;) {
    let pos = wg.state.doc.resolve(scan), block = pos.textblockParent
    if (block) {
      let blockTile = block.parent ? wg.docTile.nodeTile(block.before)! : wg.docTile
      let rect = (blockTile.dom as Element).getBoundingClientRect()
      if (forward ? y < rect.top : y > rect.bottom) y = forward ? rect.top : rect.bottom
      while (forward ? rect.bottom >= y : rect.top <= y) {
        let found = blockTile.posAtCoords(wg.viewState.flushedState, x, y)
        if (!found.vertOutside && found.pos != start.head) return GardSelection.cursor(found.pos, found.side, goalColumn)
        y += forward ? Y_STEP : -Y_STEP
      }
      if (!block.parent) return null
      scan = forward ? block.after - 1 : block.before + 1
    }

    let nextTarget = findTargetVertically(wg, scan, forward, x, goalColumn, selectNode)
    if (nextTarget == null) return null
    if (typeof nextTarget == "number") {
      scan = nextTarget
    } else {
      let coords = nextTarget instanceof GardSelection.Node ? wg.coordsForElement(nextTarget.from) : wg.coordsAtPos(nextTarget.head)
      if (coords && (forward ? coords.top >= startY : coords.bottom <= startY)) return nextTarget
      scan = nextTarget.to
    }
  }
}

// Scan through block structure vertically to find the next textblock,
// selectable block atom, or block cursor forthe given x position.
// Returns a plain number (the block's start or end) for a textblock,
// a selection otherwise.
function findTargetVertically(
  wg: Wordgard, from: number, forward: boolean,
  x: number, goal: number, allowNode: boolean
): GardSelection | number | null {
  let {parent, index, pos} = wg.state.doc.resolve(from), entering = false
  let nextNormal = GardSelection.cursor(from).nextNormalCursor(wg.state, forward)
  for (;;) {
    if (nextNormal && nextNormal.head == pos)
      return GardSelection.cursor(nextNormal.head, nextNormal.headSide, goal)
    if ((forward ? index == parent.content.length : !index) ||
        parent.type.orientation == "row" && !entering) {
      if (!parent.parent) return null
      index = parent.index + (forward ? 1 : 0)
      pos = forward ? parent.after : parent.before
      parent = parent.parent
      entering = false
    } else {
      let next = parent.content[index - (forward ? 0 : 1)]
      let nextPos = pos - (forward ? 0 : next.length)
      if (next.isLeaf || wg.state.isAtom(next.type)) {
        if (allowNode && next.type.isSelectable && wg.state.isAtom(next.type))
          return GardSelection.Node.create(nextPos, next, goal)
        index += forward ? 1 : -1
        pos += (forward ? 1 : -1) * next.length
        continue
      }
      let node = Pos.Plot.create(parent, next, nextPos, index - (forward ? 0 : 1))
      if (!next.inlineContent && next.type.orientation == "row") {
        // Find the child closest to the given x
        let closest = -1, closestPos = -1, closestDist = -1
        for (let chPos = nextPos + 1, i = 0; i < next.content.length; i++) {
          let ch = next.content[i]
          let tile = wg.docTile.nodeTile(chPos)!
          let rect = (tile.dom as Element).getBoundingClientRect()
          let dist = x < rect.left ? rect.left - x : x > rect.right ? x - rect.right : 0
          if (closestDist < 0 || dist < closestDist) {
            closestDist = dist
            closest = i + (forward ? 0 : 1)
            closestPos = chPos + (forward ? 0 : ch.length)
          }
          chPos += ch.length
        }
        parent = node
        index = closest
        pos = closestPos
        entering = true
      } else if (next.isTextblock) {
        return forward ? node.start : node.end
      } else {
        parent = node
        index = forward ? 0 : next.content.length
        pos += forward ? 1 : -1
      }
    }
  }
}

export function moveToLineBoundary(wg: Wordgard, start: GardSelection, forward: boolean) {
  let block = wg.state.doc.resolve(start.head).textblockParent
  if (!block) return null
  let startCoords = wg.coordsAtPos(start.head, start.headSide)
  let ltr = wg.state.textblockLTR(block.node)
  let y = (startCoords.top + startCoords.bottom) / 2, left = forward != ltr
  let {pos, side} = wg.posAtCoords({x: left ? -1e7 : 1e7, y})
  if (pos < block.start || pos > block.end) {
    let blockRect = (wg.docTile.nodeTile(block.before)!.dom as Element).getBoundingClientRect()
    let result = wg.posAtCoords({x: left ? blockRect.left + 0.2 : blockRect.right - 0.2, y})
    if (result.pos < block.start) { pos = block.start; side = -1 }
    else if (result.pos > block.end) { pos = block.end; side = 1 }
    else { ({pos, side} = result) }
  }
  return GardSelection.cursor(pos, side)
}
