import {Wordgard} from "wordgard/editor"
import {Slice, Leaf} from "wordgard/doc"
import {basicBuilders, eq} from "./schema.ts"
import ist from "ist"
import {tempEditor} from "./tempview.ts"

const {doc, p} = basicBuilders

describe("clipboard", () => {
  it("runs HTML filters", () => {
    let wg = tempEditor(doc(p(0)), Wordgard.clipboardInputHTMLFilter.of(h => h.replace(/o/g, "a")))
    wg.paste("hello")
    ist(wg.state.doc, doc(p("hella")), eq)
  })

  it("runs text filters", () => {
    let wg = tempEditor(doc(p(0)), Wordgard.clipboardInputTextFilter.of(h => h.replace(/o/g, "a")))
    wg.paste("", "hello")
    ist(wg.state.doc, doc(p("hella")), eq)
  })

  it("runs input filters", () => {
    let wg = tempEditor(doc(p(0)), Wordgard.clipboardInputFilter.of(s => Slice.of([Leaf.text("!")])))
    wg.paste("hello")
    ist(wg.state.doc, doc(p("!")), eq)
  })

  it("runs paste handlers", () => {
    let wg = tempEditor(doc(p(0)), Wordgard.pasteHandler.of((wg, event, slice, html, text) => {
      ist(html, "<strong>hello</strong>")
      ist(text, "hello")
      wg.dispatch({changes: {from: 1, insert: [Leaf.text("?")]}})
      return true
    }))
    wg.paste("<strong>hello</strong>", "hello")
    ist(wg.state.doc, doc(p("?")), eq)
  })

  it("supports plain-text pasting", () => {
    let wg = tempEditor(doc(p(0)))
    wg.paste("<strong>foo</strong>", "bar", true)
    ist(wg.state.doc, doc(p("bar")), eq)
  })

  it("doesn't get confused by Windows clipboard noise", () => {
    let wg = tempEditor(doc(p(0)))
    wg.paste(`<html>
<body>
<!--StartFragment-->ab<!--EndFragment-->
</body>
</html>`)
    ist(wg.state.doc, doc(p("ab")), eq)
  })
})
