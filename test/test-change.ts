import ist from "ist"
import {Plot, Mark, Leaf, Node, Slice, ChangeSet, type Token, Schema} from "wordgard/doc"
import {CodeBlockLanguage, Emphasis, Strong, Link, ImageAlt,
        Table, TableRow, BlockCell, Doc, Paragraph} from "wordgard/types"
import {permute, open, close, toks, rDoc, rChange} from "./generate.ts"
import {basicBuilders, basicSchema, builder, tag, maybeTag, eq} from "./schema.ts"
const {doc, p, h1, blockquote, ol, ul, li, pre, preLang, hr, img, imgAlt, $img, a, em, strong,
       table, tr, tdB} = basicBuilders

const tableSchema = Schema.define(basicSchema.elements.concat([Table, TableRow, BlockCell]))
const tdoc = builder(tableSchema)

type ChangeData = (Token | string)[] | {add: Mark} | {remove: Mark}

// Construct a change set starting from the given document, using
// pairs of tags (i*2, i*2+1 ?? i*2) as the extent of each change.
function mk(doc: Plot.Doc, changes: readonly ChangeData[]) {
  return ChangeSet.create(doc, changes.map((ch, i): ChangeSet.Change => {
    let from = tag(doc, i * 2)
    if (from == null) throw new Error(`No start position defined for change ${i}`)
    let to = maybeTag(doc, i * 2 + 1) ?? from
    if (Array.isArray(ch)) return {from, to, insert: toks(...ch)}
    let {add, remove} = ch as {add?: Mark, remove?: Mark}
    return add ? {from, to, add: add} : {from, to, remove: remove}
  }))
}

const IDs = Mark.Type.define<readonly string[]>("IDs", {
  set: {compare: (a, b) => a < b ? -1 : a > b ? 1 : 0},
  shape: {element: "id-mark", attributes: v => ({"data-ids": v.join(" ")})}
})
let idSchema = Schema.define([Doc, Paragraph, IDs, Strong, Link]), ids = builder(IDs), idDoc = builder(idSchema)

describe("ChangeSet", () => {
  describe("apply", () => {
    function testApply(doc: Plot.Doc, changes: ChangeData[], expect: Plot) {
      ist(mk(doc, changes).apply(doc), expect, eq)
    }

    it("can apply inline insertions", () => {
      testApply(doc(p("one ", 0, "three")), [["two "]], doc(p("one two three")))
    })

    it("can apply inline deletions", () => {
      testApply(doc(p("one ", 0, "two ", 1, "three")), [[]], doc(p("one three")))
    })

    it("can apply inline replacements", () => {
      testApply(doc(p("one ", 0, "two", 1, " three")), [["four"]], doc(p("one four three")))
    })

    it("can apply multiple inline replacements", () => {
      testApply(doc(p(0, " and ", 2)), [["one"], ["two"]], doc(p("one and two")))
    })

    it("can split a node", () => {
      testApply(doc(p("one", 0, "two")), [[close, open(p())]], doc(p("one"), p("two")))
    })

    it("can join a node", () => {
      testApply(doc(p("one", 0), p(1, "two")), [[]], doc(p("onetwo")))
    })

    it("can wrap a node", () => {
      testApply(doc(0, p("one"), 2), [[open(blockquote())], [close]], doc(blockquote(p("one"))))
    })

    it("can unwrap a node", () => {
      testApply(doc(p("a"), 0, blockquote(1, p("b"), 2), 3), [[], []], doc(p("a"), p("b")))
    })

    it("can add marks", () => {
      testApply(doc(p("one ", 0, "two", 1, " three")), [{add: Emphasis}], doc(p("one ", em("two"), " three")))
    })

    it("joins marked text when appropriate", () => {
      testApply(doc(p(em("one"), 0, "two", 1)), [{add: Emphasis}], doc(p(em("onetwo"))))
    })

    it("can remove marks", () => {
      testApply(doc(p(em("one ", 0, "two", 1, " three"))), [{remove: Emphasis}], doc(p(em("one "), "two", em(" three"))))
    })

    it("can add multiple marks", () => {
      testApply(doc(p("one ", 0, 2, "two", 1, " three", 3)), [{add: Emphasis}, {add: Strong}],
                doc(p("one ", strong(em("two"), " three"))))
    })

    it("can remove multiple marks", () => {
      testApply(doc(p(0, 2, em(strong("x")), 1, 3)), [{remove: Emphasis}, {remove: Strong}], doc(p("x")))
    })

    it("only adds marks where appropriate", () => {
      testApply(doc(0, p("one"), 1), [{add: Strong}], doc(p(strong("one"))))
    })

    it("can add to a set mark", () => {
      Plot.Doc.noValidate(() => {
        testApply(idDoc(p(0, "one", ids(["a"], "two"), 1)), [{add: IDs.of(["b", "c"])}],
                  idDoc(p(0, ids(["b", "c"], "one"), ids(["a", "b", "c"], "two"), 1)))
      })
    })

    it("can remove from a set mark", () => {
      Plot.Doc.noValidate(() => {
        testApply(idDoc(p(0, ids(["a"], "one"), ids(["a", "b"], "two"), 1)), [{remove: IDs.of(["a", "c"])}],
                  idDoc(p(0, "one", ids(["b"], "two"), 1)))
      })
    })

    it("can change node marks", () => {
      testApply(doc(p(0, imgAlt("A", img("a.png")), 1)), [{add: ImageAlt.of("B")}], doc(p(imgAlt("B", img("a.png")))))
    })

    it("complains on a mismatched length", () => {
      ist.throws(() => {
        mk(doc(p("12", 0, "34")), [["-"]]).apply(doc(p("123")))
      }, /Trying to apply/)
      ist.throws(() => {
        mk(doc(p("12", 0, "3")), [["-"]]).apply(doc(p("1234")))
      }, /Trying to apply/)
    })

    it("won't create empty block-child nodes", () => {
      ist.throws(() => {
        let d = doc(blockquote(0, p("a"), 1))
        mk(d, [[]]).apply(d)
      }, /may not be empty/)
      ist.throws(() => {
        mk(doc(0, p("a"), 1), [[]]).apply(doc(p("a")))
      }, /may not be empty/)
    })

    it("won't add children in invalid positions", () => {
      ist.throws(() => {
        let d = doc(blockquote(0, p("x")))
        mk(d, [[$img]]).apply(d)
      }, /cannot contain child/)
    })

    it("ignores marks on nodes that don't support them", () => {
      let d = doc(p("a"))
      let ch = ChangeSet.create(d, {add: Strong, from: 0, to: 1})
      ist(ch.apply(d), doc(p("a")), eq)
    })

    it("preserves marks against a sibling change that deletes them", () => {
      let d = doc(p(a("/y", "a")))
      let ch = ChangeSet.create(d, [{from: 1, to: 2, add: Link.of("/x")},
                                    {from: 1, to: 2, remove: Link.of("/y")}])
      ist(ch.apply(d), doc(p(a("/x", "a"))), eq)
    })

    it("lets a later spec replace a mark an earlier one changed", () => {
      let d = doc(p(a("/y", "a")))
      ist(ChangeSet.create(d, [{from: 1, to: 2, remove: Link.of("/y")},
                               {from: 1, to: 2, add: Link.of("/x")}]).apply(d),
          doc(p(a("/x", "a"))), eq)
      let e = doc(p("a"))
      ist(ChangeSet.create(e, [{from: 1, to: 2, add: Link.of("/x")},
                               {from: 1, to: 2, add: Link.of("/z")}]).apply(e),
          doc(p(a("/z", "a"))), eq)
    })
  })

  describe("fit", () => {
    it("can handle overlapping conflicting changes", () => {
      let d = doc(p("abc"), p("def"))
      let ch = ChangeSet.create(d, {merge: [
        [{from: 0, insert: [open(blockquote())]}, {from: 5, insert: [close]}],
        {from: 4, to: 6, fit: []}
      ]})
      ist(ch.apply(d), doc(blockquote(p("abc"), p("def"))), eq)
    })

    it("inserts required nodes", () => {
      let d = doc(blockquote(pre("x")))
      ist(ChangeSet.create(d, {from: 1, to: 4, fit: []}).apply(d), doc(p()), eq)
      ist(ChangeSet.create(d, {from: 0, to: 5, fit: []}).apply(d), doc(p()), eq)
    })

    it("adds wrapper nodes", () => {
      let d = doc(p())
      ist(ChangeSet.create(d, {from: 0, fit: toks(li(p("a")))}).apply(d),
          doc(ul(li(p("a"))), p()), eq)
    })

    it("exits wrapper nodes when possible", () => {
      let Inner = Leaf.define("Inner", {shape: {element: "inner"}})
      let Wrapper = Plot.define("Wrapper", {
        blockContent: [Inner, Node.Group.Content],
        group: Node.Group.Content,
        shape: {element: "wrapper"}
      })
      let schema = Schema.define([...basicSchema.nodes, Wrapper, Inner])
      let doc = schema.doc([p()]), ch = ChangeSet.create(doc, {from: 0, fit: toks(Inner)})
      ist(ch.apply(doc), schema.doc([Wrapper.create([Inner]), p()]), eq)
    })

    it("discards extra close tokens", () => {
      let d = doc(blockquote(p("a")))
      ist(ChangeSet.create(d, {from: 4, fit: toks(close, close, close)}).apply(d), d, eq)
    })

    it("can change the depth of existing content", () => {
      let d = doc(p("abc"))
      ist(ChangeSet.create(d, [
        {from: 1, insert: toks("x", close, open(blockquote()), open(p()))},
        {from: 5, insert: [close]}
      ]).apply(d), doc(p("x"), blockquote(p("abc"))), eq)
    })

    it("uses slice context for fitting", () => {
      let d = doc(p("a"))
      let src = doc(h1("hello"))
      ist(ChangeSet.create(d, {from: 3, fit: Slice.get(src, 1, 5)}).apply(d),
          doc(p("a"), h1("hell")), eq)
    })

    it("preserves the type of partially-deleted nodes", () => {
      let d = doc(p("one"), h1("two"))
      ist(ChangeSet.create(d, {from: 0, to: 7, fit: []}).apply(d),
          doc(h1("wo")), eq)
    })

    it("expands deletions to cover opening tokens", () => {
      let d = doc(h1("one"), p("two"))
      ist(ChangeSet.create(d, {from: 1, to: 7, fit: []}).apply(d),
          doc(p("wo")), eq)
    })

    it("expands deletions to cover multiple opening tokens", () => {
      let d = doc(blockquote(h1("one")), p("two"))
      ist(ChangeSet.create(d, {from: 2, to: 9, fit: []}).apply(d),
          doc(p("wo")), eq)
    })

    it("expands deletions covering an entire block-content node", () => {
      let d = doc(blockquote(p("one"), p("two")))
      ist(ChangeSet.create(d, {from: 2, to: 10, fit: []}).apply(d),
          doc(p()), eq)
    })

    it("expands deletions asymetrically covering an entire block-content node", () => {
      let d = doc(blockquote(p("one"), p("two")))
      ist(ChangeSet.create(d, {from: 1, to: 10, fit: []}).apply(d),
          doc(p()), eq)
      ist(ChangeSet.create(d, {from: 2, to: 11, fit: []}).apply(d),
          doc(p()), eq)
    })

    it("doesn't expand deletions covering a full textblock", () => {
      let d = doc(blockquote(p("one")))
      ist(ChangeSet.create(d, {from: 2, to: 5, fit: []}).apply(d),
          doc(blockquote(p())), eq)
    })

    it("expands replacements to use defining context", () => {
      let d = doc(p())
      let src = doc(ul(li(p("one")), li(p("two"))))
      ist(ChangeSet.create(d, {from: 1, fit: Slice.get(src, 3, 13)}).apply(d),
          doc(ul(li(p("one")), li(p("two")))), eq)
    })

    it("can join textblocks from different height", () => {
      let d = doc(p("ab"), blockquote(h1("cd")))
      ist(ChangeSet.create(d, {from: 2, to: 7, fit: toks("x")}).apply(d),
          doc(p("axd")), eq)
    })

    it("doesn't expand when not covering or closing the entire node", () => {
      let d = doc(p("hi"))
      let src = doc(h1("!"))
      ist(ChangeSet.create(d, {from: 1, to: 2, fit: Slice.get(src, 1, 2)}).apply(d),
          doc(p("!i")), eq)
    })

    it("expands placement into an empty textblock", () => {
      let d = doc(p())
      let src = doc(h1("!"))
      ist(ChangeSet.create(d, {from: 1, fit: Slice.get(src, 1, 2)}).apply(d),
          doc(h1("!")), eq)
    })

    it("doesn't leak increased depth after a fit", () => {
      let d = doc(p("a"), p("b"))
      ist(ChangeSet.create(d, {from: 3, fit: Slice.get(doc(blockquote(p("c"))), 0, 4)}).apply(d),
          doc(p("a"), blockquote(p("c")), p("b")), eq)
    })

    it("doesn't leak decreased depth after a fit", () => {
      let d = doc(ul(li(p("a")), li(p("b"))))
      ist(ChangeSet.create(d, {from: 5, fit: Slice.get(doc(ul(li(p())), p("c")), 3, 9)}).apply(d),
          doc(ul(li(p("a"))), p("c"), ul(li(p("b")))), eq)
    })

    it("properly closes fitted nodes", () => {
      let d = doc(p("a"), p("b"))
      let src = doc(ul(li(p("c"))))
      ist(ChangeSet.create(d, {from: 1, to: 2, fit: Slice.get(src, 2, 4)}).apply(d),
          doc(ul(li(p("c"))), p("b")), eq)
    })

    it("wraps text at the top level in a textblock", () => {
      let d = doc(p("ab"), p("cd"))
      ist(ChangeSet.create(d, {merge: [
        {from: 0, fit: toks("..")},
        {from: 8, fit: toks("..")},
      ]}).apply(d), doc(p(".."), p("ab"), p("cd"), p("..")), eq)
    })

    it("moves block insertions out of textblocks", () => {
      let d = doc(h1("abc"), p("def"))
      ist(ChangeSet.create(d, {from: 1, fit: [hr]}).apply(d),
          doc(hr, h1("abc"), p("def")), eq)
      ist(ChangeSet.create(d, {from: 4, fit: [hr]}).apply(d),
          doc(h1("abc"), hr, p("def")), eq)
    })

    it("prefers defining context over made-up wrappers", () => {
      let d = tdoc(table(tr(tdB(p())))), src = tdoc(ul(li(p("a")), li(p("b"))))
      let ch = ChangeSet.create(d, {from: 3, to: 5, fit: Slice.get(src, 3, 9)})
      ist(ch.apply(d), tdoc(table(tr(tdB(ul(li(p("a")), li(p("b"))))))), eq)
    })

    it("expands over close tokens that would unbalance the result", () => {
      let d = tdoc(table(tr(tdB(p("a")), tdB(0, table(tr(tdB(p("Sel")))), p(1))),
                         tr(tdB(p("c")), tdB(p("d")))))
      let ch = ChangeSet.create(d, {from: tag(d, 0), to: tag(d, 1), fit: []})
      ist(ch.apply(d), tdoc(table(tr(tdB(p("a")), tdB(p())), tr(tdB(p("c")), tdB(p("d"))))), eq)
    })

    it("drops inserted close tokens that would unbalance the result", () => {
      let d = doc(blockquote(p("a"), p("b")))
      let ch = ChangeSet.create(d, {from: 4, fit: [p("c"), Plot.End, Plot.End, Plot.End]})
      ist(ch.apply(d), doc(blockquote(p("a"), p("c"), p("b"))), eq)
    })

    it("doesn't allow excess close tokens to break up an isolating node", () => {
      let d = tdoc(table(tr(tdB(p("a")), tdB(p("b")))))
      let ch = ChangeSet.create(d, {from: 5, fit: doc(ul(li(p("x"))), p("y")).slice(3, 9)})
      ist(ch.apply(d), tdoc(table(tr(tdB(p("ax"), p("y")), tdB(p("b"))))), eq)
    })

    it("doesn't excess close tokens to break up an isolating node when they match it", () => {
      let d = tdoc(table(tr(tdB(p("a")), tdB(p("b")))))
      let ch = ChangeSet.create(d, {from: 5, fit: d.slice(4, 10)})
      ist(ch.apply(d), tdoc(table(tr(tdB(p("aa")), tdB(p("b")), tdB(p("b"))))), eq)
    })
  })

  describe("compose", () => {
    let d = doc(p("one ", em("two")), p("three"))
    let changes = {
      ins: ChangeSet.create(d, {from: 1, insert: toks("zero ")}),
      ins2: ChangeSet.create(d, {from: 5, insert: toks($img)}),
      del: ChangeSet.create(d, {from: 1, to: 4}),
      del2: ChangeSet.create(d, {from: 6, to: 7}),
      delP: ChangeSet.create(d, {from: 0, to: 9}),
      mark: ChangeSet.create(d, {from: 5, to: 15, add: Strong}),
      unmark: ChangeSet.create(d, {from: 5, to: 8, remove: Emphasis}),
      join: ChangeSet.create(d, {from: 8, to: 10}),
      split: ChangeSet.create(d, {from: 4, to: 5, insert: toks(close, open(p()))}),
      wrap: ChangeSet.create(d, [{from: 0, insert: toks(open(ol()), open(li()))}, {from: 16, insert: toks(close, close)}])
    }

    function testCompose(set: (keyof typeof changes)[], expect: Plot.Doc) {
      for (let order of permute(set)) {
        it(`correctly composes ${order.join("/")}`, () => {
          let ch = changes[order[0]]
          for (let i = 1; i < order.length; i++) ch = ch.compose(changes[order[i]].transform(d, ch))
          ist(ch.apply(d), expect, eq)
        })
      }
    }

    testCompose(["ins", "ins2"], doc(p("zero one ", $img, em("two")), p("three")))
    testCompose(["del", "ins"], doc(p("zero  ", em("two")), p("three")))
    testCompose(["del", "del2"], doc(p(" ", em("to")), p("three")))
    testCompose(["del", "delP"], doc(p("three")))
    testCompose(["ins", "delP"], doc(p("zero "), p("three")))
    testCompose(["ins", "mark"], doc(p("zero one ", strong(em("two"))), p(strong("three"))))
    testCompose(["del", "mark"], doc(p(" ", strong(em("two"))), p(strong("three"))))
    testCompose(["delP", "mark"], doc(p(strong("three"))))
    testCompose(["ins", "join"], doc(p("zero one ", em("two"), "three")))
    testCompose(["mark", "join"], doc(p("one ", strong(em("two"), "three"))))
    testCompose(["mark", "unmark"], doc(p("one ", strong("two")), p(strong("three"))))
    testCompose(["split", "join"], doc(p("one"), p(em("two"), "three")))
    testCompose(["ins", "split"], doc(p("zero one"), p(em("two")), p("three")))
    testCompose(["ins", "wrap"], doc(ol(li(p("zero one ", em("two")), p("three")))))
    testCompose(["join", "wrap"], doc(ol(li(p("one ", em("two"), "three")))))
    testCompose(["delP", "join"], doc(p("three")))
    testCompose(["join", "split", "wrap"], doc(ol(li(p("one"), p(em("two"), "three")))))
    testCompose(["join", "wrap"], doc(ol(li(p("one ", em("two"), "three")))))
    testCompose(["delP", "wrap"], doc(ol(li(p("three")))))
    testCompose(["join", "delP", "wrap"], doc(ol(li(p("three")))))

    it("keeps the effect of changes stable when composed", () => {
      for (let i = 0; i < 250; i++) {
        let doc = rDoc(20), startDoc = doc, changes: ChangeSet[] = []
        for (let j = 0; j < 5; j++) {
          let ch = rChange(doc, 2)
          doc = ch.apply(doc)
          changes.push(ch)
        }
        let composed = changes.reduce((a, b) => a.compose(b))
        try {
          ist(composed.apply(startDoc), doc, eq)
        } catch (e) {
          console.log(`Failed random compose test:\n  start doc: ${startDoc}\n  changes:\n    ${
                       changes.join("\n    ")}\n  composed: ${composed}`)
          throw e
        }
      }
    })

    it("can apply modifications to content inserted by earlier patches", () => {
      let d = doc(p("abcde"))
      let ch1 = ChangeSet.create(d, {from: 1, insert: toks("XY")})
      let d2 = ch1.apply(d)
      let ch2 = ChangeSet.create(d2, {from: 2, to: 5, add: Emphasis})
      let composed = ch1.compose(ch2)
      ist(ch2.apply(d2), composed.apply(d), eq)
    })

    it("can handle insertions in replaced content", () => {
      let d = doc(ol(0, li(p("a")), 1)), ch1 = mk(d, [[li(p())]])
      let d2 = ch1.apply(d), ch2 = ChangeSet.create(d2, [{from: 3, insert: toks("b")}])
      ist(ch1.compose(ch2).apply(d), ch2.apply(d2), eq)
    })

    it("works when a mark is replaced then deleted", () => {
      let d = doc(p(a("y", "abc")))
      let chA = ChangeSet.create(d, {from: 1, to: 4, add: Link.of("x")})
      let dA = chA.apply(d)
      let chB = ChangeSet.create(dA, {from: 1, to: 4, remove: Link.of("y")})
      let composed = chA.compose(chB)
      ist(composed.apply(d), chB.apply(dA), eq)
    })

    it("is associative", () => {
      for (let i = 0; i < 250; i++) {
        let d0 = rDoc(20), c1 = rChange(d0, 3)
        let d1 = c1.apply(d0), c2 = rChange(d1, 3)
        let d2 = c2.apply(d1), c3 = rChange(d2, 3)
        let d3 = c3.apply(d2)
        try {
          ist(c1.compose(c2).compose(c3).apply(d0), d3, eq)
          ist(c1.compose(c2.compose(c3)).apply(d0), d3, eq)
        } catch(e) {
          console.log(`Failed random associativity test:\n  start doc: ${d0}\n  changes:\n    ${
                       [c1, c2, c3].join("\n    ")}`)
          throw e
        }
      }
    })

    function testComposeMarks(init: Mark.Set, mods: ({add: Mark} | {remove: Mark})[], result: Mark.Set) {
      let doc = idDoc(p(Leaf.text("x", init))), startDoc = doc
      let changes: ChangeSet[] = []
      for (let mod of mods) {
        let ch = ChangeSet.create(doc, {from: 1, to: 2, ...mod})
        doc = ch.apply(doc)
        changes.push(ch)
      }
      ist((doc.firstChild as Plot).firstChild!.marks, result, Mark.sameSet)
      ist(changes.reduce((a, b) => a.compose(b)).apply(startDoc), doc, eq)
    }

    it("handles chains of simple mark modifications", () => {
      testComposeMarks([], [{add: Strong}, {remove: Strong}], [])
      testComposeMarks([Strong], [{remove: Strong}, {add: Strong}, {remove: Strong}, {add: Strong}], [Strong])
      testComposeMarks([], [{add: Link.of("1")}, {add: Link.of("2")}], [Link.of("2")])
      testComposeMarks([Link.of("3")], [{add: Link.of("1")}, {add: Link.of("2")}, {remove: Link.of("2")}], [])
      testComposeMarks([Strong], [{add: Link.of("1")}, {remove: Strong}, {add: Link.of("2")}, {add: Strong}], [Link.of("2"), Strong])
    })

    it("handles chains of set mark modifications", () => {
      testComposeMarks([], [{add: IDs.of(["2"])}, {add: IDs.of(["3"])}, {add: IDs.of(["4"])}], [IDs.of(["2", "3", "4"])])
      testComposeMarks([IDs.of(["1", "2"])], [
        {remove: IDs.of(["1"])}, {add: IDs.of(["3", "4"])}, {remove: IDs.of(["3"])}
      ], [IDs.of(["2", "4"])])
      testComposeMarks([Strong, IDs.of(["1", "2"])], [{add: IDs.of(["3"])}, {remove: IDs.of(["2"])}], [Strong, IDs.of(["1", "3"])])
    })
  })

  describe("transform", () => {
    it("converges when mapping pairs of changes", () => {
      for (let i = 0; i < 250; i++) {
        let doc = rDoc(10), a = rChange(doc, 2), b = rChange(doc, 2)
        try {
          let mapped = ChangeSet.transform(doc, a, b)
          let docAB = mapped.b.apply(a.apply(doc))
          let docBA = mapped.a.apply(b.apply(doc))
          ist(docAB, docBA, eq)
        } catch(e) {
          console.log(`Failed random convergence test:\n  start doc: ${doc}\n  change a: ${a}\n  change b: ${b}`)
          throw e
        }
      }
    })

    function runTriplet(doc: Plot.Doc, changes: [ChangeSet, ChangeSet, ChangeSet]) {
      let clients = changes.map(ch => ({doc: ch.apply(doc), unconf: ch as ChangeSet | null, syncedDoc: doc}))
      try {
        for (let sender of clients) {
          let change = sender.unconf!
          for (let receiver of clients) {
            if (receiver == sender) {
              receiver.unconf = null
            } else if (receiver.unconf) {
              let {doc, unconf, syncedDoc} = receiver
              let {a, b} = ChangeSet.transform(syncedDoc, change, unconf)
              receiver.unconf = b
              receiver.doc = a.apply(doc)
            } else {
              receiver.doc = change.apply(receiver.doc)
            }
            receiver.syncedDoc = change.apply(receiver.syncedDoc)
          }
        }
        for (let i = 0; i < 3; i++) {
          ist(clients[i].doc, clients[0].doc, eq)
          ist(clients[i].syncedDoc, clients[0].doc, eq)
        }
      } catch(e) {
        console.log(`Failed random triple-conflict test\n  doc:  ${doc}\n  changes:\n    ${changes.join("\n    ")}`)
        throw e
      }
    }

    it("converges when mapping triplets of changes", () => {
      for (let i = 0; i < 250; i++) {
        let doc = rDoc(20)
        runTriplet(doc, [rChange(doc, 2), rChange(doc, 2), rChange(doc, 2)])
      }
    })

    it("orders local mark modifications correctly", () => {
      let d = doc(0, pre(1, "a"))
      let a = mk(d, [{add: CodeBlockLanguage.of("x")}])
      let b = mk(d, [{add: CodeBlockLanguage.of("y")}])
      let mapped = ChangeSet.transform(d, a, b)
      let docAB = mapped.b.apply(a.apply(d))
      let docBA = mapped.a.apply(b.apply(d))
      ist(docAB, docBA, eq)
    })

    it("orders mark-adding modifications correctly", () => {
      let d = doc(p(0, "a", 1))
      let a = mk(d, [{add: Link.of("x")}]), b = mk(d, [{add: Link.of("y")}])
      let mapped = ChangeSet.transform(d, a, b)
      let docAB = mapped.b.apply(a.apply(d))
      let docBA = mapped.a.apply(b.apply(d))
      ist(docAB, docBA, eq)
    })

    it("adjusts a mark change so that it composes with later changes", () => {
      let d = doc(p("abc"))
      let x = ChangeSet.create(d, {from: 1, to: 4, add: Link.of("/x")})
      let z = ChangeSet.create(d, {from: 1, to: 4, add: Link.of("/z")}).transform(d, x)
      ist(x.compose(z).apply(d), doc(p(a("/z", "abc"))), eq)
      let theirs = ChangeSet.create(d, {from: 1, to: 4, add: Emphasis})
      let mine = ChangeSet.create(d, {from: 1, to: 4, add: Emphasis}).transform(d, theirs)
      let off = ChangeSet.create(mine.apply(theirs.apply(d)), {from: 1, to: 4, remove: Emphasis})
      ist(mine.compose(off).apply(theirs.apply(d)), d, eq)
    })

    it("handles overwritten open tokens", () => {
      let d = doc(p("x"), p("y"))
      let ch1 = ChangeSet.create(d, {from: 0, to: 1, insert: toks(open(h1()))})
      let ch2 = ChangeSet.create(d, {from: 0, to: 1, insert: toks(open(pre()))}).transform(d, ch1)
      ist(ch2.apply(ch1.apply(d)), doc(h1("x"), p("y")), eq)
    })

    it("doesn't leak surplus opening nodes", () => {
      let d = doc(0, blockquote(1, p("x")), p("y")), ch = mk(d, [[open(blockquote())]])
      let ch2 = ch.transform(d, ch) // Both delete the same opening token. Deletion collapsed, insertion preserved.
      ist(ch2.apply(ch.apply(d)), doc(blockquote(p("x")), p("y")), eq)
    })

    it("doesn't leak surplus closing nodes", () => {
      let d = doc(blockquote(p("x", 0), 1, p("y"))), ch = mk(d, [[close]])
      let ch2 = ch.transform(d, ch) // Both delete the same closing token
      ist(ch2.apply(ch.apply(d)), doc(blockquote(p("x"), p("y"))), eq)
    })

    it("converges on various combinations of set-valued mark changes", () => {
      let doc = idDoc(p(ids(["1", "2"], "a")))
      function markFor(bits: number) {
        let ids: string[] = []
        for (let i = 0; i < 4; i++) if (bits & (1 << i)) ids.push(String(i + 1))
        return IDs.of(ids)
      }
      // Bits 0 and 1 of i determine whether the changes add or remove
      // the mark. Bits 2-5 and 6-9 determine the IDs used in each change.
      for (let i = 0; i < 1024; i++) {
        let markA = markFor(i >> 2), markB = markFor(i >> 6)
        let chA = ChangeSet.create(doc, i & 1 ? {from: 1, to: 2, add: markA} : {from: 1, to: 2, remove: markA})
        let chB = ChangeSet.create(doc, i & 2 ? {from: 1, to: 2, add: markB} : {from: 1, to: 2, remove: markB})
        let mapped = ChangeSet.transform(doc, chA, chB)
        let docAB = mapped.b.apply(chA.apply(doc))
        let docBA = mapped.a.apply(chB.apply(doc))
        ist(docAB, docBA, eq)
      }
    })

    it("handles a mark being replaced and deleted", () => {
      let d = doc(p(a("y", "abc")))
      let chA = ChangeSet.create(d, {from: 1, to: 4, add: Link.of("x")})
      let chB = ChangeSet.create(d, {from: 1, to: 4, remove: Link.of("y")})

      let tr1 = ChangeSet.transform(d, chA, chB)
      ist(tr1.a.apply(chB.apply(d)), tr1.b.apply(chA.apply(d)), eq)
      let tr2 = ChangeSet.transform(d, chB, chA)
      ist(tr2.b.apply(chB.apply(d)), tr2.a.apply(chA.apply(d)), eq)
    })
  })

  describe("invert", () => {
    function testInv(doc: Plot.Doc, changes: ChangeData[]) {
      let ch = mk(doc, changes)
      let changed = ch.apply(doc), reverted = ch.invert(doc).apply(changed)
      ist(reverted, doc, eq)
    }

    it("can invert insertions", () => {
      testInv(doc(p("a", 0, "b"), 2, p("c")), [["x"], [p("y")]])
    })

    it("can invert deletions", () => {
      testInv(doc(p("a", 0, "x", 1, "b"), 2, p("y"), 3, p("c")), [[], []])
    })

    it("can invert replacements", () => {
      testInv(doc(p("a", 0), p(1, "b")), [["x"]])
    })

    it("can invert adding a mark", () => {
      testInv(doc(p(0, "abc", 1, " ", 2, "def", 3)), [{add: Emphasis}, {add: Link.of("/")}])
    })

    it("can invert removing a mark", () => {
      testInv(doc(p(0, em("abc"), 1)), [{remove: Emphasis}])
    })

    it("can invert replacing a mark with another version", () => {
      testInv(doc(p(0, a("1", "abc"), 1)), [{add: Link.of("2")}])
    })

    it("can invert changing a mark", () => {
      testInv(doc(0, preLang("js", pre("null"))), [{add: CodeBlockLanguage.of("c++")}])
    })

    it("lets a later spec replace a mark an earlier one changed", () => {
      let d = doc(p(a("/y", "a")))
      ist(ChangeSet.create(d, [
        {from: 1, to: 2, remove: Link.of("/y")},
        {from: 1, to: 2, add: Link.of("/x")}
      ]).apply(d), doc(p(a("/x", "a"))), eq)
      let e = doc(p("a"))
      ist(ChangeSet.create(e, [
        {from: 1, to: 2, add: Link.of("/x")},
        {from: 1, to: 2, add: Link.of("/z")}
      ]).apply(e), doc(p(a("/z", "a"))), eq)
    })

    it("can invert sequences of random changes", () => {
      for (let i = 0; i < 250; i++) {
        let startDoc = rDoc(4)
        let doc = startDoc, changes: ChangeSet[] = [], inverted: ChangeSet[] = []
        for (let i = 0; i < 2; i++) {
          let change = rChange(doc, 1)
          changes.push(change)
          inverted.push(change.invert(doc))
          doc = change.apply(doc)
        }
        try {
          for (let i = inverted.length - 1; i >= 0; i--)
            doc = inverted[i].apply(doc)
          ist(doc, startDoc, eq)
        } catch(e) {
          console.log(`Failed random invert test:\n  start doc: ${startDoc}\n  changes:\n    ${
                       changes.join("\n    ")}\n  inverted:\n    ${inverted.join("\n    ")}`)
          throw e
        }
      }
    })
  })

  describe("mapPos", () => {
    function ch(...changes: ChangeSet.Change[]) {
      return ChangeSet.create(doc(p("1234567890")), changes)
    }

    it("can map over a deletion", () => {
      let c = ch({from: 2, to: 4})
      ist(c.mapPos(5), 3)
      ist(c.mapPos(4), 2)
      ist(c.mapPos(3), 2)
      ist(c.mapPos(1), 1)
    })

    it("can map over an insertion", () => {
      let c = ch({from: 5, insert: [Leaf.text("--")]})
      ist(c.mapPos(1), 1)
      ist(c.mapPos(5), 5)
      ist(c.mapPos(5, 1), 7)
      ist(c.mapPos(6), 8)
    })

    it("can map over a replacement", () => {
      let c = ch({from: 4, to: 6, insert: [Leaf.text("--")]})
      ist(c.mapPos(1), 1)
      ist(c.mapPos(4, 1), 4)
      ist(c.mapPos(5), 4)
      ist(c.mapPos(5, 1), 6)
      ist(c.mapPos(6), 6)
      ist(c.mapPos(8), 8)
    })

    it("maps properly after another change", () => {
      let c = ch({from: 1, to: 4}, {from: 6, insert: [Leaf.text("!")]})
      ist(c.mapPos(6), 3)
      ist(c.mapPos(6, 1), 4)
      ist(c.mapPos(8), 6)
    })
  })

  describe("JSON", () => {
    function test(change: ChangeSet.Spec, d = doc(p("abc"))) {
      let ch = ChangeSet.create(d, change)
      ist(ChangeSet.fromJSON(d.schema, ch.toJSON()), ch, eq)
    }

    it("handles insertion", () => test({from: 1, insert: [Leaf.text("+")]}))

    it("handles deletion", () => test({from: 1, to: 4}))

    it("handles adding a mark", () => test({from: 1, to: 2, add: Strong}))

    it("handles removing a mark", () =>
      test({from: 1, to: 3, remove: Strong}, doc(p(strong("abc")))))

    it("handles removing a mark with parameter", () =>
      test({from: 1, to: 3, remove: Link.of("/")}, doc(p(a("/", "abc")))))

    it("handles adding a set mark", () =>
      test({from: 1, to: 3, add: IDs.of(["x", "y"])}, idDoc(p("abc"))))

    it("handles removing a set mark", () =>
      test({from: 1, to: 3, remove: IDs.of(["x"])}, idDoc(p(ids(["x", "y"], "abc")))))

    it("can serialize random changes", () => {
      for (let i = 0; i < 200; i++) {
        let d = rDoc(20), ch = rChange(d, 5)
        ist(ChangeSet.fromJSON(d.schema, ch.toJSON()), ch, eq)
      }
    })
  })

  describe("clip", () => {
    it("cuts off parts outside the range", () => {
      ist(mk(doc(p(0, "a", 1, "bc"), p("d", 2, "e", 3, "f"), p("ghi", 4)), [[], [], ["!"]]).clip(6, 9)!.sections.join(),
          "1,-1,1,0,1,-1")
    })

    it("won't clip changes that overlap the boundaries", () => {
      ist(mk(doc(p(0, "abc"), p("d", 1, "ef")), [[]]).clip(6, 9), null)
      ist(mk(doc(p("d", 0, "ef"), p(1)), [["/"]]).clip(1, 4), null)
      ist(mk(doc(p("abc", 0), p("def"), p(1, "ghi")), [[]]).clip(6, 9), null)
    })

    it("can clip updated ranges", () => {
      ist(mk(doc(p(0, "abcdef", 1)), [{add: Strong}]).clip(3, 5)!.sections.join(),
          "2,-2")
    })
  })
})
