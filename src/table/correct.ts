// This file defines a correction that normalizes tables, making sure
// no cells overlap (which can happen, if you have the wrong col- and
// rowspans). Uses the problems reported by `TableMap`.

import {Plot, ChangeSet} from "wordgard/doc"
import {Table, ColSpan, RowSpan} from "wordgard/types"
import {Correction} from "wordgard/state"
import {TableMap} from "./tablemap"

export const tableCorrection = Correction.onContent(Table, pos => {
  let map = TableMap.get(pos.node, pos.start)
  if (!map.data.problems) return null

  let {schema} = pos.doc
  // Track which rows we must add cells to, so that we can adjust that
  // when fixing collisions.
  let changes: ChangeSet.Change[] = []
  for (let i = 0; i < map.data.problems.length; i++) {
    let prob = map.data.problems[i]
    if (prob.type == "collision") {
      let pos = prob.pos + map.start, rect = map.cellRect(pos, false), cell = map.getCell(pos)
      if (!rect) {
        changes.push({from: pos, to: pos + cell.length})
        continue
      }
      let colSpan = ColSpan.isInSet(cell.marks), rowSpan = RowSpan.isInSet(cell.marks)
      if (colSpan) changes.push({from: pos, remove: colSpan})
      if (rowSpan) changes.push({from: pos, remove: rowSpan})
      let endRow = Math.min(map.height, rect.startRow + (rowSpan ? rowSpan.value : 1))
      let endCol = Math.min(map.width, rect.startCol + (colSpan ? colSpan.value : 1))
      for (let row = rect.startRow, first = true; row < endRow; row++) {
        for (let col = rect.startCol; col < endCol; col++) {
          if (first) {
            first = false
          } else if (map.cellAt(col, row) == pos) {
            let from = pos
            for (let scan = 0; from == pos; scan++) from = map.cellInsertionPos(col + scan, row)
            changes.push({from, insert: [schema.createAndFill(cell.type.default!)]})
          }
        }
      }
    } else if (prob.type == "missing") {
      let row = map.table.content[prob.row] as Plot
      changes.push({
        from: map.cellInsertionPos(prob.col, prob.row),
        insert: [schema.createAndFill(schema.defaultContentPlot(row.type)!)]
      })
    } else if (prob.type == "overlong_rowspan") {
      let cell = map.getCell(prob.pos + map.start), cur = RowSpan.isInSet(cell.marks)!, newVal = cur.value - prob.n
      let from = pos.start + prob.pos
      changes.push(newVal == 1 ? {from, remove: cur} : {from, add: RowSpan.of(newVal)})
    }
  }

  return changes
})
