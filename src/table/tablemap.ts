import {Plot} from "wordgard/doc"
import {Table, ColSpan, RowSpan} from "wordgard/types"

type Problem =
  | {type: "collision", pos: number}
  | {type: "missing", row: number, col: number}
  | {type: "overlong_rowspan", pos: number, n: number}

class MapData {
  constructor(
    readonly table: Plot,
    readonly width: number,
    readonly height: number,
    readonly map: number[],
    readonly problems: Problem[] | null,
    readonly cellEnds: Map<number, number>
  ) {}
}

let cache = new WeakMap<Plot, MapData>()

/// A table map describes the structore of a given table.
export class TableMap {
  /// Get a table map for the given table node. Will reuse known
  /// structure of unchanged tables across document changes.
  static get(table: Plot, start: number): TableMap {
    let data = cache.get(table)
    if (!data) cache.set(table, data = computeMap(table))
    return new TableMap(start, data)
  }

  private constructor(
    /// The start position of the table's content.
    readonly start: number,
    /// @internal
    readonly data: MapData
  ) {}


  /// The number of columns in this table.
  get width() { return this.data.width }
  /// The number of rows in the table.
  get height() { return this.data.height }
  /// The table plot.
  get table() { return this.data.table }
  /// The document position before the table.
  get tablePos() { return this.start - 1 }

  /// Find the dimensions of the cell at the given position.
  cellRect(pos: number): TableMap.Rect
  cellRect(pos: number, required: false): TableMap.Rect | null
  cellRect(pos: number, required = true) {
    let localPos = pos - this.start, {map, width, height} = this.data
    for (let i = 0; i < map.length; i++) if (map[i] == localPos) {
      let startCol = i % width, startRow = (i / width) | 0
      let endCol = startCol + 1, endRow = startRow + 1
      for (let j = 1; endCol < width && map[i + j] == localPos; j++) endCol++
      for (let j = 1; endRow < height && map[i + (width * j)] == localPos; j++) endRow++
      return new TableMap.Rect(startCol, startRow, endCol, endRow)
    }
    if (!required) return null
    throw new RangeError(`No cell with offset ${pos} found`)
  }

  /// @internal
  nearestCell(pos: number, bias: -1 | 1) {
    let localPos = pos - this.start, after = -1, before = -1
    let {map, cellEnds} = this.data
    for (let i = 0; i < map.length; i++) {
      let cellPos = map[i]
      if (cellPos > 0) {
        if (cellPos >= localPos && (after < 0 || after > cellPos)) after = cellPos
        if (cellPos < localPos && before < cellPos) before = cellPos
      }
    }
    if (before > -1) {
      if (cellEnds.get(before)! > localPos || after < 0 || bias < 0)
        return before + this.start
    }
    return after + this.start
  }

  /// Find the end position of the given cell.
  cellEnd(pos: number) {
    let end = this.data.cellEnds.get(pos - this.start)
    if (end == null) throw new Error(`No cell with offset ${pos} found`)
    return end + this.start
  }

  /// Get the rectangle spanning the two given cells.
  rectBetween(a: number, b: number) {
    let {startCol: startColA, endCol: endColA, startRow: startRowA, endRow: endRowA} = this.cellRect(a)
    let {startCol: startColB, endCol: endColB, startRow: startRowB, endRow: endRowB} = this.cellRect(b)
    return new TableMap.Rect(Math.min(startColA, startColB), Math.min(startRowA, startRowB),
                             Math.max(endColA, endColB), Math.max(endRowA, endRowB))
  }

  /// Return the position of all cells that overlap the given
  /// rectangle.
  cellsInRect(rect: TableMap.Rect) {
    let result: number[] = [], {map, width} = this.data
    for (let row = rect.startRow; row < rect.endRow; row++) {
      for (let col = rect.startCol; col < rect.endCol; col++) {
        let index = row * width + col, pos = map[index]
        if (pos > 0 && result.indexOf(pos + this.start) < 0)
          result.push(pos + this.start)
      }
    }
    return result.sort((a, b) => a - b)
  }

  /// Return the position of the cell that occupies the position at the
  /// given row and column (which must be in bounds for the table).
  cellAt(col: number, row: number) {
    let {width, map} = this.data
    let pos = map[col + row * width]
    return pos ? pos + this.start : null
  }

  /// Get the position at the start of the given row (which may be
  /// `width` to query the position after the last row).
  rowPos(row: number) {
    let {start} = this, {table} = this.data
    for (let r = 0; r < row; r++) start += table.content[r].length
    return start
  }

  /// Get the position where a cell would have to be inserted to
  /// appear at the given column and row.
  cellInsertionPos(col: number, row: number) {
    let {width, height, map} = this.data
    if (col > width || row > height) throw new Error("Position out of bounds")
    for (let scan = col;; scan++) {
      if (scan == width) return this.rowPos(row + 1) - 1
      let index = scan + row * width, pos = map[index]
      if (pos && (!row || pos != map[index - width] && (!col || pos != map[index - 1]))) return pos + this.start
    }
  }

  /// Get the node for the cell at the given position.
  getCell(pos: number): Plot {
    let found = this.data.table.plotAt(pos - this.start)
    if (!found) throw new Error("Invalid cell position")
    return found
  }

  /// Check whether any cells stick out of the given rectangle.
  /// @internal
  cellsOverlapRectangle(rect: TableMap.Rect) {
    let {width, height, map} = this.data
    let indexTop = rect.startRow * width + rect.startCol, indexBefore = indexTop
    let indexBottom = (rect.endRow - 1) * width + rect.startCol, indexAfter = indexTop + (rect.endCol - rect.startCol - 1)
    for (let i = rect.startRow; i < rect.endRow; i++) {
      if (rect.startCol > 0 && sameCell(map[indexBefore], map[indexBefore - 1]) ||
        rect.endCol < width && sameCell(map[indexAfter], map[indexAfter + 1])) return true
      indexBefore += width; indexAfter += width
    }
    for (let i = rect.startCol; i < rect.endCol; i++) {
      if (rect.startRow > 0 && sameCell(map[indexTop], map[indexTop - width]) ||
        rect.endRow < height && sameCell(map[indexBottom], map[indexBottom + width])) return true
      indexTop++; indexBottom++
    }
    return false
  }
}

export namespace TableMap {
  /// Data type used for a rectangular area in a table.
  export class Rect {
    constructor(
      /// Starting column of the rectangle.
      readonly startCol: number,
      /// Starting row.
      readonly startRow: number,
      /// The end column. Non-inclusive. Always higher than
      /// `startCol`.
      readonly endCol: number,
      /// The end row. Non-inclusive. Always higher than `startRow`.
      readonly endRow: number
    ) {}
  }
}

function sameCell(a: number, b: number) {
  return a != 0 && a == b
}

// Compute a table map.
function computeMap(table: Plot) {
  if (table.type != Table.type) throw new RangeError(`Not a table node: ${table.type.name}`)
  let width = (table.content[0] as Plot).content.reduce((w, c) => w + (c.mark(ColSpan) ?? 1), 0)
  let height = table.content.length
  let map: number[] = [], problems: Problem[] | null = null
  for (let i = 0, e = width * height; i < e; i++) map[i] = 0
  let cellEnd = new Map<number, number>()

  for (let row = 0, pos = 0; row < height; row++) {
    let rowNode = table.content[row] as Plot, rowStart = row * width, mapPos = rowStart
    pos++
    for (let i = 0;; i++) {
      while (mapPos < rowStart + width && map[mapPos] != 0) mapPos++
      if (i == rowNode.content.length) break
      let cellNode = rowNode.content[i]
      cellEnd.set(pos, pos + cellNode.length)
      let colSpan = cellNode.mark(ColSpan) ?? 1, rowSpan = cellNode.mark(RowSpan) ?? 1
      let exceed = (mapPos - rowStart) + colSpan - width
      if (exceed > 0) {
        map = growMap(map, width, height, exceed)
        width += exceed
        mapPos += row * exceed
        rowStart = row * width
      }
      let didCollide = false
      for (let h = 0; h < rowSpan; h++) {
        if (h + row >= height) {
          (problems || (problems = [])).push({type: "overlong_rowspan", pos, n: rowSpan - h})
          break
        }
        let start = mapPos + (h * width)
        for (let w = 0; w < colSpan; w++) {
          if (map[start + w] == 0) map[start + w] = pos
          else didCollide = true
        }
      }
      if (didCollide) (problems || (problems = [])).push({type: "collision", pos})
      mapPos += colSpan
      pos += cellNode.length
    }
    pos++
  }
  for (let row = 0, i = 0; row < height; row++) {
    for (let col = 0; col < width; col++) if (map[i++] == 0) {
      let probCol = col
      // If we are on the first row, and there are there are no filled
      // cells after this one, and no row-spanning ones before, prefer
      // to insert at the start of the row.
      move: if (row == 0) {
        for (let j = 0; j < width; j++) {
          let mapPos = row * width + j
          if (j > col && map[mapPos] != 0) break move
          if (j < col &&
              (row < height - 1 && map[mapPos + width] == map[mapPos] || row > 0 && map[mapPos - width] == map[mapPos]))
            break move
        }
        probCol = 0
      }
      ;(problems || (problems = [])).push({type: "missing", row, col: probCol})
    }
  }

  return new MapData(table, width, height, map, problems, cellEnd)
}

function growMap(map: number[], width: number, height: number, count: number) {
  let newMap: number[] = []
  for (let row = 0, i = 0; row < height; row++) {
    for (let col = 0; col < width; col++) newMap.push(map[i++])
    for (let j = 0; j < count; j++) newMap.push(0)
  }
  return newMap
}
