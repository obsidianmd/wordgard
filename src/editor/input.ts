import {GardSelection, GardState, Transaction} from "wordgard/state"
import {Plot, Leaf, ChangeSet, Mark, Slice, Pos, ValidationError} from "wordgard/doc"
import {Command, undo, redo, insertLineBreak, enter, insertText,
        deleteWord, deleteUnit, deleteToLineEnd, deleteLine,
        toggleEmphasis, toggleStrong, toggleUnderline,
        createTextblock, transposeChars, deleteSelection,
        setAlignment, setDirection, replacementMarks} from "wordgard/command"
import {findClusterBreak} from "@marijn/find-cluster-break"
import {Wordgard} from "./editor"
import {rangeForClick} from "./selection"
import browser from "./browser"
import {getSelection, scrollableParents, DOMNode, textNodeBefore, textNodeAfter,
        domIndex, isElt, isText, clipMargins} from "./dom"
import {readClipboard, writeClipboard} from "./clipboard"
import {eqArray, logException} from "./util"
import {Tile, TextTile, WidgetTile, CoordPos} from "./tile"
import {KeyBinding} from "./keymap"

const LOG_input = false

export const eventHandler = GardState.Facet.define<
  {event: string, handler: (event: Event, wg: Wordgard) => boolean | void},
  Record<string, ((event: Event, wg: Wordgard) => boolean | void)[]>
>({
  name: "eventHandler",
  combine: handlers => {
    let result: Record<string, ((event: Event, wg: Wordgard) => boolean | void)[]> = Object.create(null)
    for (let {event, handler} of handlers)
      (result[event] || (result[event] = [])).push(handler)
    return result
  }
})

export const eventObserver = GardState.Facet.define<
  {event: string, observer: (event: Event, wg: Wordgard) => void},
  Record<string, ((event: Event, wg: Wordgard) => void)[]>
>({
  name: "eventObserver",
  combine: observers => {
    let result: Record<string, ((event: Event, wg: Wordgard) => void)[]> = Object.create(null)
    for (let {event, observer} of observers)
      (result[event] || (result[event] = [])).push(observer)
    return result
  }
})

type InputEventData = {
  inputType: string
  data: string | null
  domRange: {from: number, to: number, range: StaticRange} | null
}

// These are all covered by insertCompositionText in the post-2017
// spec, but Safari hasn't quite caught up to that cutting-edge change
// yet, and still fires the old types
const compositionInputTypes = new Set([
  "insertCompositionText",
  "deleteCompositionText",
  "insertFromComposition"
])

export class InputState {
  shiftKey = false
  lastKeyCode: number = 0
  lastKeyTime: number = 0
  lastTouchTime = 0
  lastTouchEvent: TouchEvent | null = null
  lastScrollTop = 0
  lastScrollLeft = 0
  lastFocus = 0

  lastContextMenu: number = 0
  scrollHandlers: ((event: Event) => boolean | void)[] = []

  handlers: {[event: string]: {
    observers: readonly HandlerFunction[],
    handlers: readonly HandlerFunction[]
  }} = Object.create(null)

  // Track the current composition. Count changes to determine whether
  // a given change is the first one, and track the text node that
  // composition is happening in.
  composing: null | {changes: number, target: Text | null, moved: boolean} = null
  // End time of the previous composition
  compositionEndedAt = 0
  // Used in a kludge to detect when an Enter keypress should be
  // considered part of the composition on Safari, which fires events
  // in the wrong order
  compositionPendingKey = false
  wrappingComposition: Mark.Set | null = null

  mouseSelection: MouseSelection | null = null
  // When a drag from the editor is active, this points at the range
  // being dragged.
  draggedContent: GardSelection | null = null

  notifiedFocused: boolean
  suppressEvents = false

  // Between beforeinput and input events, this holds information
  // about the event (because input events no longer provide range
  // information).
  pendingInputEvent: InputEventData | null = null
  // When input events have changed the DOM, this holds the updated
  // document, which we need for the mapping done in `addDOMChange`.
  domDoc: Plot.Doc
  // Mapping between `domDoc` and `state.doc`. See getter.
  _domMapping: ChangeSet
  // Tracks up to which index of `viewState.pending` `_domMapping` has
  // been updated.
  domMappingIndex: number = 0
  // Mapping between the doc at the last flush and `domDoc`.
  domChanges: ChangeSet | null = null

  constructor(readonly wg: Wordgard) {
    this.handleEvent = this.handleEvent.bind(this)
    this.notifiedFocused = wg.hasFocus
    // On Safari adding an input event handler somehow prevents an
    // issue where the composition vanishes when you press enter.
    if (browser.safari) wg.contentDOM.addEventListener("input", () => null)
    this.domDoc = wg.state.doc
    this._domMapping = ChangeSet.empty(this.domDoc.length)
  }

  handleEvent(event: Event) {
    if (this.suppressEvents) return
    if (!eventBelongsToEditor(this.wg, event) || this.ignoreDuringComposition(event)) return
    if (event.type == "keydown" && this.keydown(event as KeyboardEvent)) return
    if (event.type == "keyup" && (event as KeyboardEvent).keyCode == 16) this.shiftKey = false
    this.runHandlers(event.type, event)
  }

  runHandlers(type: string, event: Event) {
    let handlers = this.handlers[type]
    if (handlers) {
      for (let observer of handlers.observers) observer(this.wg, event)
      for (let handler of handlers.handlers) {
        if (event.defaultPrevented) break
        if (handler(this.wg, event)) { event.preventDefault(); break }
      }
    }
  }

  ensureHandlers(state: GardState) {
    let handlers = computeHandlers(state), prev = this.handlers, dom = this.wg.contentDOM
    for (let type in handlers) if (type != "scroll") {
      let passive = !handlers[type].handlers.length
      let exists: (typeof prev)["type"] | null = prev[type]
      if (exists && passive != !exists.handlers.length) {
        dom.removeEventListener(type, this.handleEvent)
        exists = null
      }
      if (!exists) dom.addEventListener(type, this.handleEvent, {passive})
    }
    for (let type in prev) if (type != "scroll" && !handlers[type])
      dom.removeEventListener(type, this.handleEvent)
    this.handlers = handlers
  }

  keydown(event: KeyboardEvent) {
    LOG_input && console.log("keydown", event.key, ["shift", "alt", "ctrl", "meta"].filter(k => (event as any)[k + "Key"]).join())
    // Must always run, even if a custom handler handled the event
    this.lastKeyCode = event.keyCode
    this.lastKeyTime = Date.now()
    this.shiftKey = event.keyCode == 16 || event.shiftKey
    if (this.composing && event.isComposing === false) compositionEnd(this.wg)
    return false
  }

  ignoreDuringComposition(event: Event): boolean {
    if (!/^key/.test(event.type)) return false
    if (this.composing && this.composing.changes) return true
    // See https://www.stum.de/2016/06/24/handling-ime-events-in-javascript/.
    // On some input method editors (IMEs), the Enter key is used to
    // confirm character selection. On Safari, when Enter is pressed,
    // compositionend and keydown events are sometimes emitted in the
    // wrong order. The key event should still be ignored, even when
    // it happens after the compositionend event.
    if (browser.safari && !browser.ios && this.compositionPendingKey && Date.now() - this.compositionEndedAt < 100) {
      this.compositionPendingKey = false
      return true
    }
    return false
  }

  startMouseSelection(mouseSelection: MouseSelection) {
    if (this.mouseSelection) this.mouseSelection.disconnect()
    this.mouseSelection = mouseSelection
  }

  update(update: Wordgard.Update) {
    if (this.mouseSelection) this.mouseSelection.update(update)
    if (this.draggedContent && update.docChanged) this.draggedContent = this.draggedContent.map(update.changes, update.state)
    if (update.transactions.length) this.lastKeyCode = 0
    this.domDoc = update.state.doc
    this._domMapping = ChangeSet.empty(this.domDoc.length)
    this.domMappingIndex = 0
    this.domChanges = null
  }

  // Create a position in `domDoc` from a DOM position. Needed in
  // order to interpret `beforeinput` event ranges and other DOM
  // positions when there are unflushed DOM changes.
  getDOMPos(node: Node, offset: number) {
    if (!this.domChanges) return this.wg.docTile.posFromDOM(node, offset)
    if (isElt(node) && offset && isText(node.childNodes[offset - 1])) {
      node = node.childNodes[offset - 1]
      offset = node.nodeValue!.length
    }
    let inText = isText(node) && !this.wg.docTile.nearest(node)?.isPoint
    let ref = this.wg.docTile.posFromDOM(node, inText ? 0 : offset)
    let dir: -1 | 1 = -1
    let textBefore = node.parentNode && textNodeBefore(node.parentNode, domIndex(node))
    let prev = textBefore && Tile.get(textBefore)
    if (prev instanceof TextTile && prev.length < prev.dom.nodeValue!.length) dir = 1
    if (this.domChanges) ref = this.domChanges.mapPos(ref, dir)
    return ref + (inText ? offset : 0)
  }

  // Get the current mapping from `domDoc` to `state.doc`. Updated
  // lazily so that `addDOMChange` gets a chance to notice when DOM
  // changes and transaction changes match.
  get domMapping() {
    let {pending} = this.wg.viewState
    while (this.domMappingIndex < pending.length)
      this._domMapping = this._domMapping.compose(pending[this.domMappingIndex++].changes)
    return this._domMapping
  }

  get unflushedSelection() {
    let {pending} = this.wg.viewState
    return pending.some(tr => tr.selection && !tr.isUserEvent("input"))
  }

  // Assign a position (in `state.doc`) to the given DOM position.
  // Takes unflushed DOM changes into account.
  posAtDOM(node: Node, offset: number, assoc: -1 | 1 = -1) {
    if (this.domMapping.empty && !this.domChanges)
      return this.wg.docTile.posFromDOM(node, offset)
    return this.domMapping.mapPos(this.getDOMPos(node, offset), assoc)
  }

  // Update the editor state for a beforeinput event.
  beforeInput(event: InputEvent, data: InputEventData) {
    if (this.composing && event.isComposing === false) compositionEnd(this.wg)

    let type = event.inputType, range: {from: number, to: number} | undefined
    let {wg} = this, sel = wg.state.selection
    if (data.domRange) {
      range = {from: this.domMapping.mapPos(data.domRange.from),
               to: this.domMapping.mapPos(data.domRange.to)}
      if (!this.domMapping.empty && type == "insertText" && !this.composing && range.from == range.to) {
        let fromMax = this.domMapping.mapPos(data.domRange.from, 1)
        if (range.from <= sel.from && fromMax >= sel.to)
          range = sel
      }
    }

    let command = inputTypeCommands[type]
    if (isDeletionInputEvent(type) && range &&
        (!command ||
         (range.from != range.to && // Always run the command for empty ranges
          !this.unflushedSelection && // Or if there is a selection-setting pending transaction
          (sel.empty
            ? !isSingleChar(this.domDoc, data.domRange!.from, data.domRange!.to) ||
              sel.head != (type == "deleteContentBackward" ? range.to : range.from)
            : sel.from != range.from || sel.to != range.to)))) {
      // The browser is firing a deleteContent event to delete a random range.
      if (!wg.state.readOnly)
        wg.dispatch({changes: {from: range.from, to: range.to, fit: []}, userEvent: "delete"})
    } else if (command) {
      Command.dispatch(wg, command)
    } else if (type == "insertText") {
      let insert = event.data!.replace(/\r\n?|\n/g, " ")
      let {from, to} = this.unflushedSelection ? wg.state.selection : range!
      Command.dispatch(wg, insertText, {from, to, insert, userEvent: "input.type"})
    } else if (type == "insertFromPaste") {
      let transfer = event.dataTransfer!
      if (!wg.state.readOnly)
        doPaste(wg, getHTML(transfer), getText(transfer), this.unflushedSelection ? wg.state.selection : range!,
                null, wg.inputState.shiftKey)
    } else if ((type == "insertReplacementText" || type == "insertFromYank")) {
      let transfer = event.dataTransfer!, text = getText(transfer)
      let read = readClipboard(wg.state, getHTML(transfer), text, wg.state.sel.head, true)
      let {from, to} = this.unflushedSelection ? wg.state.selection : range!
      let leaf = read?.content.length == 1 ? read.content[0] : null
      if (type == "insertReplacementText" && text && !/[\r\n]/.test(text) &&
          leaf instanceof Leaf && leaf.is(Leaf.Text) && !leaf.marks.length && !/[\r\n]/.test(leaf.param)) {
        let marks = replacementMarks(wg.state.doc, from, to)
        if (marks.length) read = Slice.of([leaf.withMarks(marks)], read!.context)
      }
      let sel = wg.state.selection, touchesSel = from <= sel.to && to >= sel.from
      if (read && !wg.state.readOnly) wg.dispatch({
        changes: {from, to, fit: read},
        selection: touchesSel ? (cx, changes) => {
          return GardSelection.near(cx, changes.mapPos(to, 1), -1)
        } : undefined,
        scrollIntoView: touchesSel,
        userEvent: "insert.replacementText"
      })
    } else if (compositionInputTypes.has(type)) {
      let compositionStart = true
      if (wg.inputState.composing) {
        compositionStart = !wg.inputState.composing!.changes
        wg.inputState.composing!.changes++
      }
      let sel = wg.observer.selectionRange
      if (!sel.focusNode) return false
      let userEvent = "input.type.compose" + (compositionStart ? ".start" : "")
      Command.dispatch(wg, insertText, {from: range!.from, to: range!.to, insert: event.data || "", userEvent})
    } else if (type == "formatSetBlockTextDirection") {
      if (event.data == "ltr" || event.data == "rtl")
        Command.dispatch(wg, setDirection, event.data)
    }
  }

  // Add a given DOM change (as made by an input event) to the tracked
  // DOM state. If there's a pending transaction that matches the
  // change, map `this._domMapping` and drop both. Otherwise, put the
  // inverse of this change at the start of `_domMapping`.
  addDOMChange(change: ChangeSet) {
    let {pending} = this.wg.viewState, {domDoc} = this
    try {
      this.domDoc = change.apply(domDoc)
    } catch (e) {
      if (!(e instanceof ValidationError)) throw e
      // Generated an invalid change from an input event. Force an
      // early flush.
      this.wg.flush()
      return
    }
    this.domChanges = this.domChanges ? this.domChanges.compose(change) : change
    while (this.domMappingIndex < pending.length) {
      let next = pending[this.domMappingIndex]
      if (!next.docChanged) {
        this.domMappingIndex++
      } else {
        let {a: mapping, b: expected} = ChangeSet.transform(domDoc, this._domMapping, change)
        if (next.changes.sections.length != expected.sections.length ||
            next.changes.sections.some((v, i) => v != expected.sections[i]))
          break
        this.domMappingIndex++
        this._domMapping = mapping
        return
      }
    }
    this._domMapping = change.invert(domDoc).compose(this._domMapping)
  }

  findComposition(prev: Text | null, node?: Node | null, offset = 0): Text | null {
    if (!node) ({focusNode: node, focusOffset: offset} = this.wg.observer.selectionRange)
    if (!node) return null
    let before = textNodeBefore(node, offset!), after = textNodeAfter(node, offset!)
    if (!before || !after || before == after) {
      return before || after
    } else {
      let tileBefore = Tile.get(before), tileAfter = Tile.get(after)
      if (tileBefore instanceof TextTile && tileBefore.text != before.nodeValue) return before
      if (tileAfter instanceof TextTile && tileAfter.text != after.nodeValue) return after
      return !tileBefore ? before : !tileAfter ? after : prev == after ? after : before
    }
  }

  getCompositionInfo(): CompositionInfo | null {
    let wrap = this.wrappingComposition, {state} = this.wg
    if (wrap) {
      let sel = state.selection.head
      return {
        fromB: sel, toB: sel,
        text: "",
        target: null,
        wrapCursor: wrap
      }
    }

    let comp = this.composing
    if (!comp || !(comp.target = this.findComposition(comp.target))) return null
    let value = comp.target.nodeValue!
    let fromB = this.posAtDOM(comp.target, 0, 1), toB = fromB + value.length
    if (toB > state.doc.length || state.doc.textContent({from: fromB, to: toB}) != value)
      return null
    let disrupted = false
    this.domMapping.iterChanges((fA, tA, fB, tB) => {
      if (fB < toB && tB > fromB) disrupted = true
    })
    return disrupted ? null : {fromB, toB, text: value, target: comp.target}
  }

  clearComposition() {
    let comp = this.composing
    if (!comp) return false
    this.composing = null
    this.compositionPendingKey = true
    this.compositionEndedAt = Date.now()
    if (!comp.target) return false
    let pos = this.posAtDOM(comp.target, 0, 1)
    this.wg.observer.addDirtyRange(pos, pos + comp.target.nodeValue!.length)
    return true
  }

  abortComposition() {
    if (!this.composing || !this.wg.hasFocus) return
    this.clearComposition()
    this.wg.win.setTimeout(() => {
      this.suppressEvents = true
      try {
	getSelection(this.wg.root)?.collapse(document.body, 0)
        let dummy = this.wg.win.document.body.appendChild(document.createElement("input"))
        dummy.focus()
        dummy.remove()
        this.wg.focus()
      } finally {
        this.suppressEvents = false
      }
    }, 0)
  }

  recordTouch(e: TouchEvent) {
    this.lastTouchTime = Date.now()
    this.lastTouchEvent = e
  }

  connect() {
    this.ensureHandlers(this.wg.state)
  }

  disconnect() {
    if (this.mouseSelection) this.mouseSelection.disconnect()
  }
}

function getHTML(data: DataTransfer) {
  return data.getData("text/html")
}

function getText(data: DataTransfer) {
  return data.getData("text/plain") || data.getData("Text") || data.getData("text/uri-list").replace(/\r?\n/g, " ")
}

function isSingleChar(doc: Plot.Doc, from: number, to: number) {
  if (to > from + 10) return false
  let after = doc.resolve(from).nodeAfter
  return !!after && after.is(Leaf.Text) && from + findClusterBreak(after.param, 0) == to
}

function inlineContext(doc: Plot.Doc, range: {from: number, to: number}) {
  let from = doc.resolve(range.from), to = doc.resolve(range.to)
  return from.parent.node.inlineContent && to.parent.start == from.parent.start
}

type HandlerFunction = (wg: Wordgard, event: Event) => boolean | void

function bindHandler(
  handler: (event: Event, wg: Wordgard) => boolean | void
): HandlerFunction {
  return (wg, event) => {
    try { return handler(event, wg) }
    catch (e) { logException(wg.state, e) }
  }
}

function computeHandlers(state: GardState) {
  let result: {[event: string]: {
    observers: HandlerFunction[],
    handlers: HandlerFunction[]
  }} = Object.create(null)
  function record(type: string) {
    return result[type] || (result[type] = {observers: [], handlers: []})
  }
  let h = state.facet(eventHandler), o = state.facet(eventObserver)
  for (let type in h) for (let handler of h[type]) record(type).handlers.push(bindHandler(handler))
  for (let type in o) for (let observer of o[type]) record(type).observers.push(bindHandler(observer))
  for (let type in baseHandlers) record(type).handlers.push((baseHandlers as any)[type])
  for (let type in baseObservers) record(type).observers.push((baseObservers as any)[type])
  return result
}

export function doPaste(
  wg: Wordgard, html: string, text: string,
  targetRange: {from: number, to: number} | null,
  event: ClipboardEvent | null,
  plain: boolean
) {
  let {from} = targetRange || wg.state.selection
  let slice = readClipboard(wg.state, html, text, wg.state.doc.resolve(from), plain)
  if (!targetRange) {
    if (!event) {
      event = new ClipboardEvent("paste", {clipboardData: new DataTransfer})
      event.clipboardData!.setData("text/html", html)
      event.clipboardData!.setData("text/plain", text)
    }
    if (wg.state.facet(pasteHandler).some(h => h(wg, event!, slice || Slice.empty, html, text)))
      return
  }
  if (slice) {
    wg.dispatch({
      changes: targetRange ? {from: targetRange.from, to: targetRange.to, fit: slice}
        : wg.state.selection.replaceWith(slice),
      selection: targetRange ? undefined : (cx, changes) => {
        let end = -1
        changes.iterChangedRanges((fromA, toA, fromB, toB) => { if (end < 0) end = toB })
        return end < 0 ? null : GardSelection.near(cx, end, -1)
      },
      userEvent: "input.paste",
      scrollIntoView: !targetRange
    })
  }
}

// Key codes for modifier keys
export const modifierCodes = [16, 17, 18, 20, 91, 92, 224, 225]

const dragScrollMargin = 6

export const mouseSelectionStyle = GardState.Facet.define<MakeSelectionStyle>({name: "mouseSelectionStyle"})

export type MakeSelectionStyle = (wg: Wordgard, event: MouseEvent) => Wordgard.MouseSelectionStyle | null

function dragScrollSpeed(dist: number) {
  return Math.max(0, dist) * 0.7 + 8
}

function dist(a: MouseEvent, b: MouseEvent) {
  return Math.max(Math.abs(a.clientX - b.clientX), Math.abs(a.clientY - b.clientY))
}

class MouseSelection {
  dragging: null | boolean
  extend: boolean
  lastEvent: MouseEvent
  scrollParents: {x?: Element, y?: Element}
  scrollSpeed = {x: 0, y: 0}
  scrolling = -1

  constructor(private wg: Wordgard,
              private startEvent: MouseEvent,
              private style: Wordgard.MouseSelectionStyle,
              private mustSelect: boolean) {
    this.lastEvent = startEvent
    this.scrollParents = scrollableParents(wg.contentDOM)
    let doc = wg.contentDOM.ownerDocument!
    doc.addEventListener("mousemove", this.move = this.move.bind(this))
    doc.addEventListener("mouseup", this.up = this.up.bind(this))

    this.extend = startEvent.shiftKey
    this.dragging = isInPrimarySelection(wg, startEvent) && startEvent.detail == 1 ? null : false
  }

  start(event: MouseEvent) {
    // When clicking outside of the selection, immediately apply the
    // effect of starting the selection
    if (this.dragging === false) this.select(event)
  }

  move(event: MouseEvent) {
    if (event.buttons == 0) return this.disconnect()
    if (this.dragging || this.dragging == null && dist(this.startEvent, event) < 10) return
    this.select(this.lastEvent = event)

    let left = 0, top = 0, right = this.wg.win.innerWidth, bottom = this.wg.win.innerHeight
    if (this.scrollParents.x) ({left, right} = this.scrollParents.x.getBoundingClientRect())
    if (this.scrollParents.y) ({top, bottom} = this.scrollParents.y.getBoundingClientRect())
    let clipped = clipMargins(new DOMRect(left, top, right - left, bottom - top), this.wg.getCoveredMargins())

    let sx = 0, sy = 0
    if (event.clientX <= clipped.left + dragScrollMargin)
      sx = -dragScrollSpeed(clipped.left - event.clientX)
    else if (event.clientX >= clipped.right - dragScrollMargin)
      sx = dragScrollSpeed(event.clientX - clipped.right)
    if (event.clientY <= clipped.top + dragScrollMargin)
      sy = -dragScrollSpeed(clipped.top - event.clientY)
    else if (event.clientY >= clipped.bottom - dragScrollMargin)
      sy = dragScrollSpeed(event.clientY - clipped.bottom)
    this.setScrollSpeed(sx, sy)
  }

  up(event: MouseEvent) {
    if (this.dragging == null) this.select(this.lastEvent)
    if (!this.dragging) event.preventDefault()
    this.disconnect()
  }

  disconnect() {
    this.setScrollSpeed(0, 0)
    let doc = this.wg.dom.ownerDocument
    doc.removeEventListener("mousemove", this.move)
    doc.removeEventListener("mouseup", this.up)
    this.wg.inputState.mouseSelection = this.wg.inputState.draggedContent = null
  }

  setScrollSpeed(sx: number, sy: number) {
    this.scrollSpeed = {x: sx, y: sy}
    if (sx || sy) {
      if (this.scrolling < 0) this.scrolling = setInterval(() => this.scroll(), 50)
    } else if (this.scrolling > -1) {
      clearInterval(this.scrolling)
      this.scrolling = -1
    }
  }

  scroll() {
    let {x, y} = this.scrollSpeed
    if (x && this.scrollParents.x) {
      this.scrollParents.x.scrollLeft += x
      x = 0
    }
    if (y && this.scrollParents.y) {
      this.scrollParents.y.scrollTop += y
      y = 0
    }
    if (x || y) this.wg.win.scrollBy(x, y)
    if (this.dragging === false) this.select(this.lastEvent)
  }

  select(event: MouseEvent) {
    let {wg} = this, selection = this.style.get(event, this.extend)
    if (this.mustSelect || !selection.eqPos(wg.state.selection))
      this.wg.dispatch({
        selection,
        userEvent: "select.pointer"
      })
    this.mustSelect = false
  }

  update(update: Wordgard.Update) {
    if (update.transactions.some(tr => tr.isUserEvent("input.type")))
      this.disconnect()
    else if (this.style.update(update))
      setTimeout(() => this.select(this.lastEvent), 20)
  }
}

export const dragBehavior = GardState.Facet.define<(event: MouseEvent) => boolean>({name: "dragBehavior"})

function dragMovesSelection(wg: Wordgard, event: MouseEvent) {
  let facet = wg.state.facet(dragBehavior)
  return facet.length ? facet[0](event) : browser.mac ? !event.altKey : !event.ctrlKey
}

function isInPrimarySelection(wg: Wordgard, event: MouseEvent) {
  let {selection} = wg.state
  if (selection.empty) return false
  // On boundary clicks, check whether the coordinates are inside the
  // selection's client rectangles
  let sel = getSelection(wg.root)
  if (!sel || sel.rangeCount == 0) return true
  let rects = sel.getRangeAt(0).getClientRects()
  for (let i = 0; i < rects.length; i++) {
    let rect = rects[i]
    if (rect.left <= event.clientX && rect.right >= event.clientX &&
      rect.top <= event.clientY && rect.bottom >= event.clientY) return true
  }
  return false
}

const focusEvents = new Set(["input", "beforeinput", "keydown", "keyup", "keypress", "copy", "cut", "paste"])

function eventBelongsToEditor(wg: Wordgard, event: Event): boolean {
  if (event.defaultPrevented) return false
  if (!event.bubbles) return true
  let active = wg.root.activeElement
  for (let node = event.target as DOMNode | null, tile; node != wg.contentDOM; node = node.parentNode)
    if (!node || node.nodeType == 11 ||
        (tile = Tile.get(node)) && tile.ignoreEvent(event) ||
        node == active && focusEvents.has(event.type))
      return false
  return true
}

function queryPos(wg: Wordgard, event: MouseEvent) {
  return wg.posAtCoords({x: event.clientX, y: event.clientY}) as CoordPos
}

function basicMouseSelection(wg: Wordgard, event: MouseEvent): Wordgard.MouseSelectionStyle {
  let start = queryPos(wg, event), type = event.detail
  let startSel = wg.state.selection
  return {
    update(update) {
      if (update.docChanged) {
        start = start.map(update.changes)
        startSel = startSel.map(update.changes, update.state)
      }
    },
    get(event, extend) {
      let cur = queryPos(wg, event), range = rangeForClick(wg, cur, type), {from, to} = range
      if (extend) {
        let startAnchor = !(startSel instanceof GardSelection.Text) || startSel.directional ? startSel.anchor
          : from < startSel.from ? startSel.to : startSel.from
        if (from < startSel.anchor)
          return GardSelection.range(startAnchor, from, from < to ? 1 : cur.side)
        else
          return GardSelection.range(startAnchor, to, from < to ? -1 : cur.side)
      }
      let {anchor, head} = range
      if (start.pos != cur.pos) {
        let startRange = rangeForClick(wg, start, type)
        let from = Math.min(range.from, startRange.from), to = Math.max(range.to, startRange.to)
        if (startRange.from < range.from) { anchor = from; head = to }
        else { anchor = to; head = from }
      }
      return anchor == range.anchor && head == range.head ? range
        : GardSelection.range(anchor, head, head == cur.pos ? cur.side : undefined)
    }
  }
}

export const dropHandler = GardState.Facet.define<(
  wg: Wordgard,
  event: DragEvent,
  pos: number,
  move: {from: number, to: number} | null,
  slice: Slice
) => boolean>({name: "dropHandler"})

export const pasteHandler = GardState.Facet.define<(
  wg: Wordgard,
  event: ClipboardEvent,
  slice: Slice, html: string, text: string
) => boolean>({name: "pasteHandler"})

function copy(wg: Wordgard, event: ClipboardEvent) {
  let {state} = wg
  if (!state.selection.empty && event.clipboardData) {
    let slice = state.selection.toSlice(state.doc)
    writeClipboard(state, slice, event.clipboardData)
    if (event.type == "cut" && !state.readOnly)
      wg.dispatch({
        changes: state.selection.replaceWith([]),
        selection: (cx, changes) => GardSelection.near(cx, changes.mapPos(state.selection.from, -1)),
        scrollIntoView: true,
        userEvent: "delete.cut"
      })
  }
  return true
}

export const isFocusChange = Transaction.Annotation.define<boolean>("focusChange")

function updateForFocusChange(wg: Wordgard) {
  setTimeout(() => {
    let focus = wg.hasFocus
    if (focus != wg.inputState.notifiedFocused) {
      wg.inputState.notifiedFocused = focus
      wg.dispatch({annotations: isFocusChange.of(focus)})
    }
  }, 10)
}

export type CompositionInfo = {
  fromB: number, toB: number,
  text: string,
  target: Text | null,
  wrapCursor?: Mark.Set | null
}

function compositionEnd(wg: Wordgard) {
  if (wg.inputState.composing && wg.inputState.clearComposition()) wg.flush()
}

function compositionUpdate(wg: Wordgard, event: CompositionEvent) {
  LOG_input && console.log(event.type, !!wg.inputState.composing)
  if (!wg.inputState.composing) {
    let moved = false
    // If we're not in a simple inline cursor position, try to fix that first
    if ((!wg.state.sel.from.parent.type.inlineContent || !wg.state.selection.empty) && !wg.state.readOnly) {
      let fix = createTextblock(wg.state) || deleteSelection(wg.state)
      if (fix) {
        let tr = wg.state.update(fix)
        if (wg.state.selection instanceof GardSelection.Text && wg.state.selection.marks)
          tr = wg.state.update({...fix, selection: {
            anchor: tr.newSelection.anchor, marks: wg.state.selection.marks
          }})
        wg.dispatch(tr)
        wg.flush()
        moved = true
      }
    }

    wg.inputState.composing = {changes: 0, target: null, moved}

    let wrap: Mark.Set | null = null
    if (!event.data) {
      let sel = wg.state.selection, rSel = wg.state.sel
      if (sel.empty && (sel instanceof GardSelection.Text && sel.marks || !rSel.head.inText && rSel.head.index) &&
          !eqArray(rSel.head.nodeBefore?.tag.marks, rSel.activeMarks) ||
          sel.empty && inlineBoundNear(wg.state.sel.head) ||
          !inEditableDOM(wg, wg.observer.selectionRange.focusNode))
        wrap = rSel.activeMarks
    }

    if (wrap) try {
      wg.inputState.wrappingComposition = wrap
      wg.flush()
    } finally { wg.inputState.wrappingComposition = null }
  }
}

function inlineBoundNear(pos: Pos) {
  let {parent, index, inText} = pos
  if (inText || !parent.node.inlineContent) return false
  return (index ? parent.node.content[index - 1].isPlot : parent.node.isInline) ||
    (index < parent.content.length ? parent.content[index].isPlot : parent.node.isInline)
}

function inEditableDOM(wg: Wordgard, node: DOMNode | null) {
  if (!node) return false
  let tile = wg.docTile.nearest(node)
  return tile ? !(tile.isPoint || tile instanceof WidgetTile) : false
}

// Return true if there is something other than a string of close
// tokens followed by open tokens for non-atomic plots between the
// given positions.
function isNextTo(pos: Pos, to: number) {
  if (pos.inText) return pos.pos == to
  let {parent, index, pos: at} = pos, dir = to > at ? 1 : -1
  while (at != to && parent.parent && (dir > 0 ? index == parent.content.length : index == 0)) {
    index = parent.index + (dir > 0 ? 1 : 0)
    parent = parent.parent
    at += dir
  }
  for (let {node} = parent; at != to && (dir > 0 ? index < node.content.length : index > 0);) {
    let next = node.content[index + (dir < 0 ? -1 : 0)]
    if (!next.isPlot || next.type.isAtom) break
    node = next
    index = dir > 0 ? 0 : next.content.length
    at += dir
  }
  return at == to
}

function isDeletionInputEvent(type: string) { return /^delete(Content|Word|ByComposition)/.test(type) }

const inputTypeCommands: {[inputType: string]: Command.Bound | Command} = {
  historyUndo: undo,
  historyRedo: redo,
  insertLineBreak: insertLineBreak,
  insertParagraph: enter,
  deleteContentBackward: Command.bind(deleteUnit, "backward"),
  deleteContentForward: Command.bind(deleteUnit, "forward"),
  deleteWordBackward: Command.bind(deleteWord, "backward"),
  deleteWordForward: Command.bind(deleteWord, "forward"),
  deleteSoftLineBackward: Command.bind(deleteToLineEnd, "backward"),
  deleteSoftLineForward: Command.bind(deleteToLineEnd, "forward"),
  deleteHardLineBackward: Command.bind(deleteToLineEnd, "backward"),
  deleteHardLineForward: Command.bind(deleteToLineEnd, "forward"),
  deleteContent: wg => {
    let tr = deleteSelection(wg.state)
    if (tr) wg.dispatch(tr)
    return !!tr
  },
  insertTranspose: transposeChars,
  deleteEntireSoftLine: deleteLine,
  formatBold: toggleStrong,
  formatItalic: toggleEmphasis,
  formatUnderline: toggleUnderline,
  formatJustifyCenter: Command.bind(setAlignment, "center"),
  formatJustifyLeft: Command.bind(setAlignment, "left"),
  formatJustifyRight: Command.bind(setAlignment, "right")
}

const baseHandlers: {[e in keyof HTMLElementEventMap]?: (wg: Wordgard, event: HTMLElementEventMap[e]) => boolean} = {
  keydown(wg, event) {
    if ((browser.ios || browser.android) && (event.key == "Backspace" || event.key == "Enter")) return false
    return KeyBinding.handle(wg, event)
  },

  mousedown(wg, event) {
    wg.inputState.shiftKey = event.shiftKey
    if (wg.inputState.lastTouchTime > Date.now() - 500 || // Ignore touch interaction
        !wg.focusable) return false
    let style: Wordgard.MouseSelectionStyle | null = null
    for (let makeStyle of wg.state.facet(mouseSelectionStyle)) {
      style = makeStyle(wg, event)
      if (style) break
    }
    if (!style && event.button == 0) style = basicMouseSelection(wg, event)
    if (style) {
      let mustFocus = !wg.hasFocus
      wg.inputState.startMouseSelection(new MouseSelection(wg, event, style, mustFocus))
      if (mustFocus) wg.observer.ignore(() => {
        wg.contentDOM.focus({preventScroll: true})
        let active = wg.root.activeElement
        if (active && !active.contains(wg.contentDOM)) (active as HTMLElement).blur()
      })
      let mouseSel = wg.inputState.mouseSelection
      if (mouseSel) {
        mouseSel.start(event)
        return mouseSel.dragging === false
      }
    }
    return false
  },

  dragstart(wg, event) {
    let {selection} = wg.state
    let {inputState} = wg
    if (inputState.mouseSelection) inputState.mouseSelection.dragging = true
    inputState.draggedContent = selection

    if (event.dataTransfer) {
      let slice = wg.state.selection.toSlice(wg.state.doc)
      writeClipboard(wg.state, slice, event.dataTransfer)
      event.dataTransfer.effectAllowed = "copyMove"
    }
    return false
  },

  dragend(wg) {
    wg.inputState.draggedContent = null
    return false
  },

  copy,
  cut: copy,

  paste(wg, event) {
    let data = event.clipboardData
    if (!data || wg.state.readOnly) return false
    doPaste(wg, getHTML(data), getText(data), null, event,
            // Shift held, but not shift-insert
            wg.inputState.shiftKey && wg.inputState.lastKeyCode != 45)
    return true
  },

  drop(wg, event) {
    let data = event.dataTransfer
    if (!data || wg.state.readOnly) return true
    let slice = readClipboard(wg.state, getHTML(data), getText(data), wg.state.sel.head, false)
    if (!slice) return false

    let dropPos = wg.posAtCoords({x: event.clientX, y: event.clientY}).pos
    let {draggedContent} = wg.inputState
    let del = draggedContent && dragMovesSelection(wg, event)
      ? {from: draggedContent.from, to: draggedContent.to, fit: []} : null
    if (wg.state.facet(dropHandler).some(f => f(wg, event, dropPos, del, slice)))
      return true
    let ins = {from: dropPos, fit: slice}
    let changes = ChangeSet.create(wg.state.doc, del ? {merge: [del, ins]} : ins)
    wg.focus()
    wg.dispatch({
      changes,
      selection: GardSelection.undirectionalRange(changes.mapPos(dropPos, -1), changes.mapPos(dropPos, 1)),
      userEvent: del ? "move.drop" : "input.drop"
    })
    wg.inputState.draggedContent = null
    return true
  },

  beforeinput(wg, event) {
    let type = event.inputType
    // Safari will occasionally forget to fire compositionend at the end of a dead-key composition
    if (browser.safari && type == "insertText" && wg.inputState.composing) compositionEnd(wg)
    if (compositionInputTypes.has(type) && !wg.inputState.composing)
      wg.inputState.composing = {changes: 0, target: null, moved: false}

    let data: InputEventData = {
      inputType: type,
      data: event.data,
      domRange: null,
    }
    let ranges = event.getTargetRanges(), editable = true
    if (ranges.length) {
      let r = ranges[0], empty = r.collapsed
      let from = wg.inputState.getDOMPos(r.startContainer, r.startOffset)
      let to = empty ? from : wg.inputState.getDOMPos(r.endContainer, r.endOffset)
      // Some browsers (Chrome, Safari) 'correct' target ranges when
      // the cursor isn't in an inline position, moving it to a nearby
      // inline position.
      if (wg.state.selection.from != from && !wg.state.sel.from.parent.type.inlineContent && isNextTo(wg.state.sel.from, from))
        from = wg.state.selection.from
      if (wg.state.selection.to != to && !wg.state.sel.to.parent.type.inlineContent && isNextTo(wg.state.sel.to, to))
        to = wg.state.selection.to
      data.domRange = {from, to, range: r}
      editable = inEditableDOM(wg, r.startContainer) && (empty || inEditableDOM(wg, r.endContainer))
    }
    wg.inputState.beforeInput(event, wg.inputState.pendingInputEvent = data)
    wg.scheduleFlush()
    // Composition cannot be canceled. Also let through simple
    // insertion and deletion to avoid confusing virtual keyboards and
    // Safari autocapitalize.
    let allow = compositionInputTypes.has(type) ||
      editable && (type == "insertText" || isDeletionInputEvent(type) &&
        data.domRange && inlineContext(wg.inputState.domDoc, data.domRange))
    LOG_input && console.log(`beforeinput ${data.inputType} ${data.domRange ? data.domRange.from + "-" + data.domRange.to : ""} ${
      data.data ? JSON.stringify(data.data) : ""}, allow=${allow}`)
    return !allow
  },

  input(wg, event) {
    let pending = wg.inputState.pendingInputEvent
    LOG_input && console.log(`input ${event.inputType}${pending && pending.inputType == event.inputType ? "" : " (missing)"}`)
    if (!pending || pending.inputType != event.inputType || !pending.domRange) return false
    wg.inputState.pendingInputEvent = null
    let change: ChangeSet.Change | undefined, composition = compositionInputTypes.has(event.inputType)
    if (composition || event.inputType == "insertText") {
      let text = pending.data || ""
      change = {from: pending.domRange.from, to: pending.domRange.to, insert: text ? [Leaf.text(text)] : undefined}
    } else if (isDeletionInputEvent(event.inputType)) {
      change = {from: pending.domRange.from, to: pending.domRange.to}
    } else {
      return false
    }
    wg.inputState.addDOMChange(ChangeSet.create(wg.inputState.domDoc, change))

    // If the composition was moved at its start, and the browser has
    // moved the selection away from it (Chrome and Safari tend to
    // reset it back to where they *think* it should have started,
    // instead of where it actually started), move it back again. See
    // #238.
    if (composition && wg.inputState.composing?.moved) {
      wg.inputState.composing.moved = false
      wg.observer.readSelectionRange()
      let range = wg.observer.selectionRange
      let head = wg.inputState.posAtDOM(range.focusNode!, range.focusOffset)
      let targetRange = pending.domRange.range
      let target = wg.inputState.findComposition(null, targetRange.endContainer, targetRange.endOffset)
      if (target) {
        let fromB = wg.inputState.posAtDOM(target, 0, 1), toB = fromB + target.nodeValue!.length
        if ((head < fromB || head > toB) && (pending.domRange.to >= fromB && pending.domRange.to <= toB))
          getSelection(wg.root)?.collapse(target, pending.domRange.from + (pending.data || "").length - fromB)
      }
    }

    return false
  }
}

const baseObservers: {[e in keyof HTMLElementEventMap]?: (wg: Wordgard, event: HTMLElementEventMap[e]) => void} = {
  scroll(wg) {
    wg.inputState.lastScrollTop = wg.scrollDOM.scrollTop
    wg.inputState.lastScrollLeft = wg.scrollDOM.scrollLeft
  },

  touchstart(wg, e) { wg.inputState.recordTouch(e) },
  touchmove(wg, e) { wg.inputState.recordTouch(e) },

  focus(wg) {
    // When focusing reset the scroll position, move it back to where it was
    if (!wg.scrollDOM.scrollTop && (wg.inputState.lastScrollTop || wg.inputState.lastScrollLeft)) {
      wg.scrollDOM.scrollTop = wg.inputState.lastScrollTop
      wg.scrollDOM.scrollLeft = wg.inputState.lastScrollLeft
    }
    wg.inputState.lastFocus = Date.now()
    updateForFocusChange(wg)
  },

  blur(wg) {
    updateForFocusChange(wg)
  },

  compositionstart: compositionUpdate,
  compositionupdate: compositionUpdate,

  compositionend(wg) {
    LOG_input && console.log("compositionend", !!wg.inputState.composing)
    compositionEnd(wg)
  },

  contextmenu(wg) {
    wg.inputState.lastContextMenu = Date.now()
  }
}
