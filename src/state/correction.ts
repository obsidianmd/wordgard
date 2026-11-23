import {Node, Pos, ChangeSet, Plot} from "wordgard/doc"
import {Transaction} from "./transaction"
import {GardState} from "./state"

const enum CorrectionEvent {
  ChildList = 0,
  Content = 1,
  Marks = 2,
}

type PlanElt = {node: Pos.Node, correction: Correction}

function scanChanges(changes: ChangeSet, doc: Plot.Doc, corrections: readonly Correction[]) {
  let buckets: Correction[][] = [[], [], []], [childList, content, marks] = buckets
  for (let c of corrections) buckets[c.event].push(c)

  let plan: PlanElt[] = []
  let queried: Set<number> = new Set, newNode = childList.concat(content)
  let updateWalker: Pos.Walker | undefined, {schema} = doc
  let checkMarks = (node: Node, pos: number, parent: Pos.Plot, index: number) => {
    for (let correction of marks) if (schema.matchNode(node.type, correction.query))
      plan.push({node: Pos.Node.create(parent, node, pos, index), correction})
  }
  if (marks.length) updateWalker = {
    enterPlot: checkMarks,
    skip(node: Node, pos: number, parent: Pos.Plot, index: number) {
      // Back up to the start of the node
      if (node.isText && !parent.node.content.includes(node)) {
        for (let off = parent.start, i = 0;; i++) {
          let next = parent.node.content[i], end = off + next.length
          if (end > pos) {
            node = next
            pos = off
            break
          }
          off = end
        }
        if (queried.has(pos)) return
        queried.add(pos)
      }
      checkMarks(node, pos, parent, index)
    },
    leavePlot() {}
  }
  let changeWalker: Pos.Walker = {
    enterPlot(node, pos, parent, index) {
      queried.add(pos)
      this.skip(node, pos, parent, index)
    },
    skip(node, pos, parent, index) {
      if (node.isPlot) for (let correction of newNode) if (schema.matchNode(node.type, correction.query))
        plan.push({node: Pos.Plot.create(parent, node, pos, index), correction})
    },
    leavePlot() {}
  }

  let pos = doc.resolve(0)
  for (let i = 0, {sections} = changes; i < sections.length;) {
    let len = sections[i++], ins = sections[i++]
    if (ins == -1 || ins == -2 && !updateWalker) {
      if (i == sections.length) break
      pos = pos.advance(len)
    } else if (ins == -2) {
      while (i < sections.length && sections[i + 1] == -2) { len += sections[i++]; i++ }
      pos = pos.walk(len, updateWalker!)
    } else {
      while (i < sections.length && sections[i + 1] >= 0) { len += sections[i++]; ins += sections[i++] }
      let start = pos.pos, end = start + ins
      for (let checkChildList = childList.length > 0, parent = pos.parent;;) {
        if (queried.has(parent.start - 1)) break
        queried.add(parent.start - 1)
        if (checkChildList) {
          for (let correction of childList)
            if (schema.matchNode(parent.node.type, correction.query)) plan.push({node: parent, correction})
          if (start >= parent.start && end <= parent.end) checkChildList = false
        }
        for (let correction of content)
          if (schema.matchNode(parent.node.type, correction.query)) plan.push({node: parent, correction})
        if (!parent.parent || !content.length && !checkChildList) break
        parent = parent.parent
      }
      pos = pos.walk(ins, changeWalker)
    }
  }
  return plan
}

const corrections = GardState.Facet.define<Correction>({name: "corrections"})

const planCache = new WeakMap<Transaction, PlanElt[]>()

/// The class representing a correction. Counts as an editor
/// extension.
///
/// Corrections install themselves as {@link Transaction.extender
/// transaction extenders} that check modified nodes and, if
/// necessary, apply fixes to enforce constraints. In normal
/// operation, this means that they guarantee the constraints
/// implemented in the transaction are enforced.
///
/// They do not activate for {@link Transaction.remote remote}
/// transactions, because acting on those can cause collaborative
/// editing setups to malfunction (for example, causing all peers to
/// repeatedly try to correct the same issue, causing an endless loop
/// of updates or other chaos). The collab module has special
/// provisions for integrating corrections in the step transformation
/// in a safe way, but that requires you to explicitly tell it to use
/// them, both on the {@link collab.Config.corrections client} and
/// the {@link collab.transformUpdate server}.
export class Correction {
  /// To take effect, corrections must be included in an editor
  /// configuration.
  extension: GardState.Extension

  private constructor(
    /// @internal
    readonly event: CorrectionEvent,
    /// @internal
    readonly query: Node.Query,
    /// @internal
    readonly correct: (node: Pos.Node) => ChangeSet.Spec | null
  ) {
    this.extension = [
      corrections.of(this as any),
      Transaction.extender.of(tr => this.extend(tr))
    ]
  }

  /// @internal
  extend(tr: Transaction) {
    if (!tr.docChanged || tr.annotation(Transaction.remote)) return null
    let plan = planCache.get(tr)
    if (!plan)
      planCache.set(tr, plan = scanChanges(tr.changes, tr.newDoc, tr.startState.facet(corrections)))
    let changes: ChangeSet | undefined
    for (let elt of plan) if (elt.correction == this) {
      let change = this.correct(elt.node)
      if (change) {
        let set = ChangeSet.create(tr.newDoc, change)
        changes = changes ? changes.merge(tr.newDoc, set) : set
      }
    }
    return changes ? {changes, sequential: true} : null
  }

  /// This method can be used to run a correction agains all matching
  /// nodes in an existing document. If the correction makes any
  /// changes, the method returns a transaction with those changes.
  scan(state: GardState) {
    let changes: ChangeSet | undefined
    state.doc.iterate((node, pos) => {
      if (state.schema.matchNode(node.type, this.query) && (this.event == CorrectionEvent.Marks || node.isPlot)) {
        let change = this.correct(state.doc.resolveNode(pos)!)
        if (change) {
          let set = ChangeSet.create(state.doc, change)
          changes = changes ? changes.merge(state.doc, set) : set
        }
      }
    })
    if (changes) return state.update({changes})
    return null
  }

  /// Create a correction that runs whenever the child list of a node
  /// that matches the given query changes, or such a node is inserted
  /// into the document.
  static onChildList(query: Node.Query, correct: (node: Pos.Plot) => ChangeSet.Spec | null) {
    return new Correction(CorrectionEvent.ChildList, query, correct as any)
  }

  /// Create a correction that runs whenever any content inside a node
  /// that matches the given query changes, or such a node is inserted
  /// into the document.
  static onContent(query: Node.Query, correct: (node: Pos.Plot) => ChangeSet.Spec | null) {
    return new Correction(CorrectionEvent.Content, query, correct as any)
  }

  /// Define a correction that runs whenever the set of marks on a
  /// matching tag changes.
  static onMarks(query: Node.Query, correct: (node: Pos.Node) => ChangeSet.Spec | null) {
    return new Correction(CorrectionEvent.Marks, query, correct)
  }

  /// Check the ranges touched by the given change set against the
  /// given list of corrections. Return a change set if any changes
  /// need to be made. (This isn't how you normally use corrections,
  /// but can be useful in a situation where you aren't working with
  /// an editor state transaction.)
  static check(changes: ChangeSet, doc: Plot.Doc, corrections: readonly Correction[]) {
    if (!corrections.length || changes.empty) return null
    let plan = scanChanges(changes, doc, corrections), changed: ChangeSet | null = null
    for (let c of corrections) for (let elt of plan) if (elt.correction == c) {
      let change = c.correct(elt.node)
      if (change) {
        let set = ChangeSet.create(doc, change)
        changed = changed ? changed.merge(doc, set) : set
      }
    }
    return changed
  }

  /// @internal
  toString() { return `Correction(${Node.queryToString(this.query)})` }
}
