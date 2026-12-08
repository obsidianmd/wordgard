import {Node, Pos, ChangeSet, Plot} from "wordgard/doc"
import {Transaction} from "./transaction"
import {GardState} from "./state"

const enum CorrectionEvent {
  ChildList = 0,
  Content = 1,
  Marks = 2,
}

type PlanElt = {node: Pos.Node, correction: Correction}

function scanChanges(changes: ChangeSet, docA: Plot.Doc, docB: Plot.Doc, corrections: readonly Correction[]) {
  let buckets: Correction[][] = [[], [], []], [childList, content, marks] = buckets
  for (let c of corrections) buckets[c.event].push(c)
  let newNode = childList.concat(content).concat(marks)

  let plan: PlanElt[] = []
  let matchedContent: Set<number> = new Set, matchedChildList: Set<number> = new Set, inserted: Set<number> = new Set
  let {schema} = docB

  let changeWalker: Pos.Walker = {
    enterPlot(node, pos, parent, index) {
      matchedContent.add(pos)
      matchedChildList.add(pos)
      inserted.add(pos)
      this.skip(node, pos, parent, index)
    },
    skip(node, pos, parent, index) {
      if (node.isPlot) for (let correction of newNode) if (schema.matchNode(node.type, correction.query))
        plan.push({node: Pos.Plot.create(parent, node, pos, index), correction})
    },
    leavePlot() {}
  }
  let markWalker: Pos.Walker | undefined = marks.length ? {
    enterPlot(node, pos, parent, index) {
      this.skip(node, pos, parent, index)
    },
    skip(node, pos, parent, index) {
      for (let correction of marks) if (schema.matchNode(node.type, correction.query))
        plan.push({node: Pos.Node.create(parent, node, pos, index), correction})
    },
    leavePlot() {}
  } : undefined

  let posA = docA.resolve(0), posB = docB.resolve(0)
  for (let i = 0, {sections} = changes, offA = 0; i < sections.length;) {
    let len = sections[i++], ins = sections[i++]
    if (ins == -2) {
      offA += len
      posB = posB.advance(len, markWalker)
    } else if (ins == -1) {
      if (i == sections.length) break
      offA += len
      posB = posB.advance(len)
    } else {
      if (content.length) for (let {parent} = posB;; parent = parent.parent) {
        if (matchedContent.has(parent.start - 1)) break
        for (let correction of content) if (schema.matchNode(parent.type, correction.query))
          plan.push({node: parent, correction})
        matchedContent.add(parent.start - 1)
        if (!parent.parent) break
      }
      let endA = offA + len, endB = posB.pos + ins
      if (childList.length) {
        if (posA.pos < offA) posA = posA.advance(offA - posA.pos)
        let sawNew = false
        for (let parB = posB.parent, parA: Pos.Plot | null = posA.parent;; parB = parB.parent, parA = parA && parA.parent) {
          let pos = parB.start - 1
          if (!matchedChildList.has(pos)) {
            for (let correction of childList) if (schema.matchNode(parB.type, correction.query))
              plan.push({node: parB, correction})
            matchedChildList.add(pos)
          }
          if (inserted.has(pos)) sawNew = true
          if (!parB.parent) break
          let inChildB = posB.pos > parB.start && endB < parB.end
          let inChildA = !sawNew && parA && parA.type == parB.type && offA > parA.start && endA < parA.end
          if (inChildA && inChildB) break
        }
      }
      offA = endA
      posB = posB.walk(ins, changeWalker)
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
      planCache.set(tr, plan = scanChanges(tr.changes, tr.startState.doc, tr.newDoc, tr.startState.facet(corrections)))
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
  static check(changes: ChangeSet, docA: Plot.Doc, docB: Plot.Doc, corrections: readonly Correction[]) {
    if (!corrections.length || changes.empty) return null
    let plan = scanChanges(changes, docA, docB, corrections), changed: ChangeSet | null = null
    for (let c of corrections) for (let elt of plan) if (elt.correction == c) {
      let change = c.correct(elt.node)
      if (change) {
        let set = ChangeSet.create(docB, change)
        changed = changed ? changed.merge(docB, set) : set
      }
    }
    return changed
  }

  /// @internal
  toString() { return `Correction(${Node.queryToString(this.query)})` }
}
