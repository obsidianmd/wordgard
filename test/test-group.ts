import ist from "ist"
import {GardState} from "wordgard/state"
import {Plot} from "wordgard/doc"
import {basicBuilders, builder} from "./schema.ts"
const {doc, p, $img} = basicBuilders

describe("GardState.groupAt", () => {
  function grp(content: Plot, pos: number, bias: -1 | 0 | 1, result: string | null) {
    let found = GardState.create({doc: doc(content)}).groupAt(pos, bias)
    ist(found && `${found.from}-${found.to}:${found.type}`, result)
  }

  it("can find a word around", () => grp(p("abc def ghi"), 6, 0, "5-8:word"))

  it("can find a word after", () => grp(p("abc def"), 5, 1, "5-8:word"))

  it("can find a word before", () => grp(p("abc def"), 4, -1, "1-4:word"))

  it("prefers a word after", () => grp(p("abc def"), 5, 0, "5-8:word"))

  it("prefers a word before", () => grp(p("abc/def"), 4, 0, "1-4:word"))

  it("can find whitespace around", () => grp(p("abc  ghi"), 5, 0, "4-6:space"))

  it("can find space after", () => grp(p("abc def"), 4, 1, "4-5:space"))

  it("can find space before", () => grp(p("abc def"), 5, -1, "4-5:space"))

  it("can find other chars around", () => grp(p("abc /\\/\\ def"), 6, 0, "5-9:other"))

  it("can find other chars before", () => grp(p("abc $$ def"), 7, -1, "5-7:other"))

  it("can find other chars after", () => grp(p("abc $$ def"), 5, 1, "5-7:other"))

  it("prefers other chars over space after", () => grp(p("abc -- def"), 5, 0, "5-7:other"))

  it("prefers other chars over space before", () => grp(p("abc -- def"), 7, 0, "5-7:other"))

  it("stops at a non-text node", () => {
    grp(p("abc", $img, "def"), 4, 0, "1-4:word")
    grp(p("abc", $img, "def"), 5, 0, "5-8:word")
    grp(p("   ", $img, "def"), 4, 0, "1-4:space")
  })

  it("can handle inline plots", () => {
    const Mention = Plot.define("Mention", {
      inline: true,
      inlineContent: true,
      shape: {element: "span"}
    }), m = builder(Mention)
    Plot.Doc.noValidate(() => {
      grp(p("ab", m("cd"), "ef"), 4, 0, "4-6:word")
      grp(p("ab", m("cd"), "ef"), 6, 0, "4-6:word")
      grp(p("ab", m("cd"), "ef"), 7, 0, "7-9:word")
    })
  })

  it("segments English contractions", () => grp(p("aren't you"), 1, 0, "1-7:word"))

  it("segments English when pointing at apostrophe", () => grp(p("aren't you"), 5, 1, "1-7:word"))

  it("segments Chinese words", () => grp(p("兩個字"), 2, 0, "1-3:word"))

  it("segments Chinese words forward", () => grp(p("兩個字"), 3, 1, "3-4:word"))

  it("segments Chinese words backward", () => grp(p("兩個字"), 3, -1, "1-3:word"))
})
