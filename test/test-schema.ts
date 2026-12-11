import ist from "ist"
import {Plot, Leaf, Mark, Node, Schema} from "wordgard/doc"
import {Doc, Paragraph, CodeBlock, Blockquote, Strong, Image} from "wordgard/types"
import {basicBuilders, basicSchema, builder} from "./schema.ts"
const {doc, p, strong, $img} = basicBuilders

describe("Schema", () => {
  it("allow querying of valid content", () => {
    ist(basicSchema.canContain(Paragraph.type, Image))
    ist(!basicSchema.canContain(Paragraph.type, Blockquote.type))
  })

  it("allows querying valid mark target", () => {
    ist(basicSchema.markAllowed(Strong.type, Leaf.Text))
    ist(!basicSchema.markAllowed(Strong.type, Paragraph.type))
  })

  it("disallows non-spanning marks on text", () => {
    let M = Mark.define("Mark", {
      target: Node.Group.Inline,
      shape: {attribute: "a", value: "b"}
    })
    let schema = Schema.define([Paragraph, Doc, M])
    ist(schema.markAllowed(M.type, Leaf.Text), false)
  })

  it("can determine whether plots share content", () => {
    ist(basicSchema.sharesContent(Paragraph.type, CodeBlock.type))
    ist(!basicSchema.sharesContent(Paragraph.type, Blockquote.type))
  })

  it("finds default content plot type", () => {
    ist(basicSchema.defaultContentPlot(Blockquote.type), Paragraph)
    ist(basicSchema.defaultContentPlot(Paragraph.type), null)
  })

  it("can match node types to group queries", () => {
    ist(basicSchema.matchNode(Paragraph.type, Node.Group.Textblock))
    ist(basicSchema.matchNode(Paragraph.type, Node.Group.Content))
    ist(!basicSchema.matchNode(Paragraph.type, Node.Group.Inline))
    ist(basicSchema.matchNode(Paragraph.type, [Node.Group.Inline, Node.Group.Textblock]))
    ist(!basicSchema.matchNode(Paragraph.type, {and: [Node.Group.Inline, Node.Group.Textblock]}))
    ist(basicSchema.matchNode(Paragraph.type, Paragraph))
    ist(!basicSchema.matchNode(Paragraph.type, Image))
  })

  it("supports overriding mark targets", () => {
    let s = Schema.define([
      Paragraph,
      Strong,
      Plot.defineDoc({blockContent: Paragraph}),
      Schema.Override.markTarget(Strong, Paragraph)
    ])
    ist(builder(s)(strong(p("hi"))).toString(), 'Doc(Paragraph[Strong]("hi"))')
    ist.throws(() => builder(s)(p(strong("hi"))))
  })

  it("supports overriding plot content", () => {
    let s = Schema.define([
      Paragraph,
      Image,
      Plot.defineDoc({blockContent: Paragraph}),
      Schema.Override.plotContent(Paragraph, Leaf.Text)
    ])
    builder(s)(p("hi"))
    ist.throws(() => builder(s)(p($img)))
  })

  describe("validate", () => {
    it("checks for tags not in the schema", () => {
      let Stranger = Plot.define("Stranger", {
        group: Node.Group.Content,
        inlineContent: true,
        shape: {element: "div"}
      })
      ist.throws(() => doc(Stranger.create()), /cannot contain/)
    })

    it("checks for marks not in the schema", () => {
      let Odd = Mark.define("Odd", {target: Node.Group.Content, shape: {attribute: "odd", value: "yes"}})
      let odd = builder(Odd)
      ist.throws(() => doc(odd(p())), /not in schema/)
    })
  })
})
