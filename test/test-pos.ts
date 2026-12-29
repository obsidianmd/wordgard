import ist from "ist"
import {Pos, Plot, Leaf, Mark} from "wordgard/doc"
import {basicBuilders, tag} from "./schema.ts"
const {doc, p, br, li, ul, $img, strong, a} = basicBuilders

function testPos(name: string, doc: Plot.Doc, ...contexts: ([string, number] | [string, number, number])[]) {
  it(name, () => {
    let p = tag(doc, 0), pos = doc.resolve(p)
    ist(pos.pos, p)
    ist(pos.depth, contexts.length - 1)
    for (let i = 0, {parent, index, inText} = pos; i < contexts.length; i++) {
      let [name, idx, txt = 0] = contexts[i]
      ist(parent.node.name, name)
      ist(index, idx)
      ist(inText, txt)
      index = parent.index
      inText = 0
      parent = parent.parent!
    }
  })
}

describe("Pos", () => {
  testPos("can find a top-level position", doc(p("one"), 0, p("two")), ["Doc", 1])

  testPos("can find a position in text", doc(p("on", 0, "e")), ["Paragraph", 0, 2], ["Doc", 0])

  testPos("can find a position in a nested block", doc(p(), ul(li(p(), p(0)))),
         ["Paragraph", 0], ["ListItem", 1], ["BulletList", 0], ["Doc", 1])

  it("can find the parent at each depth", () => {
    let d = doc(p(), ul(li(p(), p(0, "x")))), pos = d.resolve(tag(d, 0))
    ist(pos.depth, 3)
    ist(["Doc", "BulletList", "ListItem", "Paragraph"].map((_, d) => pos.parentAt(d).node.name).join(), "Doc,BulletList,ListItem,Paragraph")
  })

  it("can walk through a document", () => {
    let d = doc(p("one"), ul(li(p("a", br, "b"), p())))
    let cx = d.resolve(0)
    let tokens = "OPEN(Paragraph) o n e CLOSE OPEN(BulletList) OPEN(ListItem) OPEN(Paragraph) a LineBreak" +
      " b CLOSE OPEN(Paragraph) CLOSE CLOSE CLOSE"
    let found: string[] = []
    let walker: Pos.Walker = {
      enterPlot: n => { found.push(`OPEN(${n.name})`) },
      skip: n => { found.push(n.is(Leaf.Text) ? n.param : n.name) },
      leavePlot: () => { found.push("CLOSE") }
    }
    for (let i = 0; i < d.length; i++) cx = cx.advance(1, walker)
    ist(found.join(" "), tokens)
  })

  it("reports proper node positions", () => {
    let cx = doc(p(), ul(li(p(br)), li(p("ab"), p())), p()).resolve(11).parent
    ist(cx.start, 10)
    ist(cx.end, 12)
    ist(cx.before, 9)
    ist(cx.after, 13)
    ist(cx.parent!.start, 9)
    ist(cx.parent!.end, 15)
    ist(cx.parent!.parent!.start, 3)
    ist(cx.parent!.parent!.end, 16)
    ist(cx.parent!.parent!.parent!.start, 0)
    ist(cx.parent!.parent!.parent!.end, 19)
  })

  it("caches resolved contexts", () => {
    let d = doc(p("abc")), c1 = d.resolve(1), c2 = d.resolve(2)
    ist(d.resolve(1), c1)
    ist(d.resolve(2), c2)
  })

  it("can represent nodes", () => {
    let d = doc(p("abc", $img))
    ist(d.resolveNode(1), null)
    ist(d.resolveNode(5), null)
    let pPos = d.resolvePlot(0)!, iPos = d.resolveNode(4)!
    ist(pPos.before, 0)
    ist(pPos.start, 1)
    ist(pPos.after, 6)
    ist(iPos.before, 4)
    ist(iPos.after, 5)
  })

  describe("marks", () => {
    function markStr(m: Mark.Set) { return m.map(m => m.name).join() }

    it("finds the set of marks at the position", () => {
      let d = doc(p(strong("hi")))
      ist(markStr(d.resolve(2).marks()), "Strong")
      ist(markStr(d.resolve(1).marks()), "Strong")
      ist(markStr(d.resolve(3).marks()), "Strong")
    })

    it("uses the inclusive marks from the content before", () => {
      let d = doc(p(strong("a"), "b"))
      ist(markStr(d.resolve(2).marks()), "Strong")
      ist(markStr(d.resolve(3).marks()), "")
    })

    it("uses the inclusive marks from the content after at start of block", () => {
      ist(markStr(doc(p(strong("ab"))).resolve(1).marks()), "Strong")
    })

    it("doesn't use non-inclusive marks at their boundaries", () => {
      let d = doc(p(a("/", "ab"), "c", a("/", "d")))
      ist(markStr(d.resolve(1).marks()), "")
      ist(markStr(d.resolve(2).marks()), "Link")
      ist(markStr(d.resolve(3).marks()), "")
      ist(markStr(d.resolve(4).marks()), "")
      ist(markStr(d.resolve(5).marks()), "")
    })

    it("does use non-inclusive marks that continue after the node", () => {
      ist(markStr(doc(p(a("/", "ab"), strong(a("/", "cd")))).resolve(3).marks()), "Link")
    })

    it("uses the content inside the range as reference passing an end pos", () => {
      let d = doc(p(strong("a"), "b", strong("c")))
      ist(markStr(d.resolve(2).marks(d.resolve(3))), "")
    })
  })
})
