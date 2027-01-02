import {Plot} from "wordgard/doc"
import {tables, TableMap} from "wordgard/table"
import {GardState} from "wordgard/state"
import ist from "ist"
import {tableSchema as schema, basicBuilders, builder, eq} from "./schema.ts"
const {table, tr, td, rowspan, colspan} = basicBuilders

const doc = builder(schema)

function test(doc: Plot.Doc, expect: Plot.Doc | null) {
  let state = GardState.create({doc})
  let tr = tables.correction.scan(state)
  if (expect) {
    ist(tr)
    let result = state.update(tr!).newDoc
    ist(result, expect, eq)
    ist(!TableMap.get(result.plotAt(0)!, 0).data.problems)
  } else {
    ist(!tr)
  }
}

describe("tables.correction", () => {
  it("adds cells to rows that are too short", () =>
    test(doc(table(tr(td("a"), td("b")), tr(td("c")))),
         doc(table(tr(td("a"), td("b")), tr(td("c"), td())))))

  it("prefers to add cells to the start of the first row", () =>
    test(doc(table(tr(td("a")), tr(td("b"), td("c")))),
         doc(table(tr(td(), td("a")), tr(td("b"), td("c"))))))

  it("notices when the missing cells aren't at the end of the row", () =>
    test(doc(table(tr(td("a"), rowspan(2, td("b"))), tr())),
         doc(table(tr(td("a"), rowspan(2, td("b"))), tr(td())))))

  it("notices rowspans sticking out", () =>
    test(doc(table(tr(td("a"), rowspan(2, td("b")), td("c")))),
         doc(table(tr(td("a"), td("b"), td("c"))))))

  it("fixes span collisions", () =>
    test(doc(table(tr(td("a"), rowspan(3, td("b")), td("c")), tr(colspan(3, td("d"))), tr(td("e"), td("f")))),
         doc(table(tr(td("a"), rowspan(3, td("b")), td("c")), tr(td("d"), td()), tr(td("e"), td("f"))))))

  it("adds missing cells in the middle", () =>
    test(doc(table(tr(td("a"), td("b")), tr(td("c")), tr(td("d"), td("e")))),
         doc(table(tr(td("a"), td("b")), tr(td("c"), td()), tr(td("d"), td("e"))))))

  it("can handle entirely covered colliding cells", () =>
    test(doc(table(tr(rowspan(2, td("a"))), tr(td("b")))),
         doc(table(tr(rowspan(2, td("a")), td()), tr(td("b"))))))

  // a b c
  // d x c
  // e e x
  it("can handle non-rectangular cell remnants", () =>
    test(doc(table(tr(td("a"), td("b"), rowspan(2, td("c"))),
                   tr(td("d"), rowspan(2, colspan(2, td("x")))),
                   tr(colspan(2, td("e"))))),
         doc(table(tr(td("a"), td("b"), rowspan(2, td("c"))),
                   tr(td("d"), td("x")),
                   tr(td("e"), td(), td())))))

  it("can correct an overlap that happens across several rows", () =>
    test(doc(table(tr(td("a"), rowspan(3, td("b")), td("c")),
                   tr(rowspan(2, colspan(2, td("d"))), td("e")),
                   tr(td("f")))),
         doc(table(tr(td("a"), rowspan(3, td("b")), td("c")),
                   tr(td("d"), td("e")),
                   tr(td(), td("f"))))))

  it("doesn't get confused by multiple cells sticking out of the table", () =>
    test(doc(table(tr(rowspan(3, td("a"))),
                   tr(rowspan(2, colspan(3, td("b")))),
                   tr(rowspan(3, td("c"))))),
         doc(table(tr(rowspan(3, td("a")), td(), td(), td(), td()),
                   tr(rowspan(2, colspan(3, td("b"))), td()),
                   tr(td("c"))))))

  it("can handle increasing width multiple times for a row", () =>
    test(doc(table(tr(td("a")), tr(td("b"), td("c"), td("d")))),
         doc(table(tr(td(), td(), td("a")), tr(td("b"), td("c"), td("d"))))))
})
