import ist from "ist"
import {PointSet} from "wordgard/set"
import {ChangeSet} from "wordgard/doc"

class V implements PointSet.Value {
  name: string
  side: number

  constructor(name = "x", side = 0) {
    this.name = name
    this.side = side
  }

  eq(other: PointSet.Value): boolean {
    return other instanceof V && other.side == this.side && other.name == this.name
  }

  get trackMode() { return "around" as const }

  static a = new V("a")
  static b = new V("b")
  static c = new V("c")
}

function str(set: PointSet<V>) {
  let values: string[] = []
  for (let c = set.cursor(); c.value; c.next()) values.push(c.value.name + "@" + c.from)
  return values.join(" ")
}

describe("PointSet", () => {
  it("stores points and values", () => {
    ist(str(PointSet.create([[V.a, 0], [V.b, 4]])), "a@0 b@4")
  })

  it("checks order on creation", () => {
    ist.throws(() => PointSet.create([[V.a, 2], [V.a, 1]]),
               /Points must be added in order/)
  })

  it("can add to", () => {
    ist(str(PointSet.create([[V.a, 0], [V.a, 3]]).modify({add: [[V.b, 2]]})),
        "a@0 b@2 a@3")
  })

  it("can filter", () => {
    ist(str(PointSet.create([[V.a, 0], [V.b, 1], [V.a, 3], [V.b, 4]]).modify({filter: (v, p) => !(p % 2)})),
        "a@0 b@4")
  })

  it("doesn't append to reused chunks", () => {
    let set = PointSet.create<V>(add => { for (let i = 0; i < 300; i++) add(V.a, 0) })
    let setStr = str(set)
    let modified = set.modify({add: [[new V("b", 1), 0], [new V("c", -1), 0]]})
    ist(str(modified), "c@0 " + setStr + " b@0")
    ist(str(set), setStr)
  })

  it("can be mapped", () => {
    let ps = PointSet.create<V>(add => {
      for (let i = 0; i < 12; i += 2) add(new V("v" + (i / 2), 1), i)
    })
    ps = ps.map(ChangeSet.new([3, 0, 2, -1, 0, 2, 3, -1, 0, 1, 5, -1], []))
    ist(str(ps), "v0@0 v2@1 v3@5 v4@8 v5@10")
  })

  it("can be mapped with negative side", () => {
    let ps = PointSet.create<V>([[new V("x", -1), 2]])
    ps = ps.map(ChangeSet.new([2, -1, 0, 2, 2, -1], []))
    ist(str(ps), "x@2")
  })

  it("properly maps points at the end of the document", () => {
    ist(str(PointSet.create([[V.a, 4]]).map(ChangeSet.new([0, 1, 4, -1], []))), "a@5")
  })

  it("can map with replacements", () => {
    let set = PointSet.create<V>((add) => {
      for (let i = 0; i <= 20; i += 2) add(new V("p" + i), i)
    })
    ist(str(set.map(ChangeSet.new([6, -1, 8, 4, 6, -1], []), [{from: 4, to: 12, add: [[V.a, 8]]}])),
        "p0@0 p2@2 a@8 p18@14 p20@16")
  })

  const chunkSize = 512

  it("preserves whole chunks during mapping", () => {
    let ps = PointSet.create<V>(add => {
      for (let i = 0; i < chunkSize * 2; i++) add(V.a, i)
    })
    let ps2 = ps.map(ChangeSet.new([chunkSize + 10, -1, 10, 0, chunkSize, -1], []))
    ist(ps.chunks[0].value, ps2.chunks[0].value)
  })

  it("can handle order change during mapping", () => {
    let set = PointSet.create<V>([[new V("a", 1), 0], [new V("b", -1), 1]])
    ist(str(set.map(ChangeSet.new([1, 0], []))), "b@0 a@0")
  })

  it("can compare sets", () => {
    let diff: number[] = []
    PointSet.create([[V.a, 0], [V.b, 2], [V.c, 4]]).compareRange(
      0, PointSet.create([[V.a, 1], [V.b, 3], [V.a, 3], [V.c, 6]]), 1, 20, p => diff.push(p))
    ist(diff.join(), "3,5,6")
  })

  it("cheaply compares identical chunks", () => {
    let setA = PointSet.create<V>(add => {
      for (let i = 0; i < chunkSize * 3; i++) add(V.a, i)
    })
    let setB = setA.map(ChangeSet.new([0, 1, chunkSize * 3, -1], []))
    let target = setB.chunks[1], values = target.value, accessCount = 0
    Object.defineProperty(target, "value", {
      get() { accessCount++; return values }
    })
    setA.compareRange(0, setB, 1, chunkSize * 3, () => ist(false))
    ist(accessCount, 10, "<")
  })

  it("moves a cursor over several sets with goto", () => {
    let cursor = PointSet.cursor([PointSet.create([[V.a, 2]]), PointSet.create([[V.b, 9]])])
    cursor.goto(9)
    ist(`${cursor.value!.name}@${cursor.from}`, "b@9")
  })

  it("can find the point at a position", () => {
    let set = PointSet.create<V>([[V.a, 10], [V.b, 20]])
    ist(set.at(5), undefined)
    ist(set.at(10), V.a)
    ist(set.at(15), undefined)
    ist(set.at(20), V.b)
    ist(set.at(25), undefined)
  })

  it("can find the point at a position in a big set", () => {
    let set = PointSet.create<V>(add => {
      for (let i = 0; i < chunkSize * 2; i++) add(V.a, i * 2)
    })
    ist(set.at(0), V.a)
    ist(set.at(1), undefined)
    ist(set.at(chunkSize * 2 + 100), V.a)
  })

  it("supports a predicate when finding a point", () => {
    let set = PointSet.create<V>([[V.a, 10], [V.b, 10]])
    ist(set.at(10, v => v.name == "a"), V.a)
    ist(set.at(10, v => v.name == "b"), V.b)
  })

  it("a cursor repeats points precisely at the target side after goto", () => {
    let cur = PointSet.create<V>([[V.a, 2], [V.b, 2]]).cursor(2, 0)
    ist(cur.value!.name, "a")
    cur.next()
    ist(cur.value!.name, "b")
    cur.goto(2, 0)
    ist(cur.value!.name, "a")
  })
})
