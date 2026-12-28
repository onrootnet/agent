import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { AgentRuntime, creation, type AgentProcess } from "../src/index.ts"

function folder(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), "rootnet-look-"))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}
const natural = (id: string) => creation({ type: "natural", id, model: null })
function look(actor: AgentProcess, target: string) {
  const index = actor.act({ function: "look", args: { target } })
  return actor.resolve([index + 1])[0]!
}

test("tail lookups freeze inclusive references before the action, including creation", t => {
  const agent = new AgentRuntime().create(folder(t), [natural("a")])
  const initial = look(agent, "@a/stream[-100:]")
  assert.deepEqual(initial.content, { reference: "@a/stream[0-0]" })
  assert.deepEqual(initial.resolved, [{ index: 0, ...agent.stream.read(0) }])
  agent.thought("first")
  agent.thought("second")
  const tail = look(agent, "@a/stream[-2:]")
  assert.deepEqual(tail.content, { reference: "@a/stream[3-4]" })
  assert.deepEqual(tail.resolved, agent.resolve([[3, 4]]))
  agent.thought("newest")
  assert.deepEqual(look(agent, "@a/stream[-1]").content, { reference: "@a/stream[7]" })
  assert.deepEqual(agent.resolve([tail.index])[0], tail)
  for (const selector of ["-100", "-0:", "-999999999999999999:", "1-0", "999", "bad name"]) {
    agent.act({ function: "look", args: { target: "@a/stream[" + selector + "]" } })
    assert.equal(agent.stream.read(agent.stream.length - 1).metadata.failed, true, selector)
  }
})

test("pointers survive rebuild, reassignment, edits and clearing without copying the pointed content", t => {
  const dir = folder(t)
  const runtime = new AgentRuntime()
  const agent = runtime.create(dir, [natural("a"), { type: "action",
    content: { function: "updatePointer", args: { name: "draft", selection: [0] } }, metadata: { timestamp: new Date().toISOString() } }])
  assert.equal(agent.metadata.pointers.draft, 1)
  const index = agent.thought("original")
  const definition = agent.act({ function: "updatePointer", args: { name: "draft", selection: [index] } })
  const ref = look(agent, "@a/stream[draft]")
  assert.deepEqual(ref.content, { reference: "@a/stream[2]" })
  agent.act({ function: "updatePointer", args: { name: "draft", selection: [999] } })
  assert.equal(agent.metadata.pointers.draft, definition)
  const proto = agent.act({ function: "updatePointer", args: { name: "__proto__", selection: [0] } })
  assert.deepEqual(look(agent, "@a/stream[__proto__]").content, { reference: "@a/stream[0]" })
  assert.equal(look(agent, "@a/stream[constructor]").content, null)
  const next = new AgentRuntime().open(dir)
  assert.deepEqual(next.metadata, agent.metadata)
  next.act({ function: "updatePointer", args: { name: "draft", selection: null } })
  assert.equal(look(next, "@a/stream[draft]").content, null)
  next.act({ function: "editExperience", args: { index, content: "corrected" } })
  assert.deepEqual(next.resolve([ref.index])[0]!.resolved, next.resolve([index]))
  next.act({ function: "editExperience", args: { index, content: "" } })
  assert.deepEqual(next.resolve([ref.index])[0]!.resolved, next.resolve([index]))
  assert(!JSON.stringify(next.resolve([ref.index])).includes("original"))
  const restored = new AgentRuntime().open(dir)
  assert.equal(restored.metadata.pointers.draft, undefined)
  assert.equal(restored.metadata.pointers.__proto__, proto)
})

test("dynamic references respect stream authority and resolution checks current grants", t => {
  const runtime = new AgentRuntime()
  const owner = runtime.create(folder(t), [natural("a")])
  const reader = runtime.create(folder(t), [natural("b")])
  const index = owner.thought("note")
  owner.act({ function: "updatePointer", args: { name: "draft", selection: [index] } })
  const grant = { to: reader.address, permission: "look" } as const
  owner.act({ function: "grant", args: { ...grant, target: "@a/stream[0]" } })
  for (const selector of ["draft", "-1:"]) {
    assert.equal(look(reader, "@a/stream[" + selector + "]").metadata.failed, true)
  }
  const permission = owner.act({ function: "grant", args: { ...grant, target: "@a/stream" } })
  const ref = look(reader, "@a/stream[draft]")
  assert.deepEqual(ref.resolved, owner.resolve([index]))
  const page = look(reader, "@a/stream[-2:]")
  assert.deepEqual(page.content, { reference: "@a/stream[3-4]" })
  owner.act({ function: "revoke", args: { index: permission } })
  for (const entry of reader.resolve([ref.index, page.index])) {
    assert.deepEqual(entry.resolved, { error: "reference unavailable" })
  }
})

test("ancestor looks resolve current model inputs and listen without changing the descendant", async t => {
  const runtime = new AgentRuntime({ async *streamModel() {} })
  const me = runtime.create(folder(t), [natural("me")])
  me.act({ function: "createSubagent", args: [creation({ type: "artificial", id: "π", model: { provider: "test", name: "test" } })] })
  const pi = runtime.get("@me/@π")
  const note = pi.thought("past")
  pi.act({ function: "updateAttention", args: [[2, null]] })
  look(pi, pi.address + "/stream[1]")
  const before = pi.stream.length
  const attention = look(me, pi.address + "/attention")
  assert.deepEqual(attention.content, { reference: pi.address + "/attention" })
  assert.deepEqual(attention.resolved, pi.buildRequest().attention)
  const event = pi.address + "/events/experience/end"
  me.act({ function: "listen", args: { event } })
  assert.equal(pi.stream.length, before)
  pi.act({ function: "editExperience", args: { index: note, content: "corrected" } })
  await runtime.idle()
  assert.equal(me.stream.read(me.stream.length - 1).metadata.source, event)
  const end = me.stream.length
  assert.deepEqual(me.resolve([attention.index])[0]!.resolved, pi.buildRequest().attention)
  assert.equal(me.stream.length, end)
  await runtime.stop()
})

test("context references check nested authority and revocation, and stop cycles", t => {
  const runtime = new AgentRuntime()
  const a = runtime.create(folder(t), [natural("a")])
  const b = runtime.create(folder(t), [natural("b")])
  const c = runtime.create(folder(t), [natural("c")])
  c.thought("confidential")
  c.act({ function: "grant", args: { permission: "look", target: "@c/stream", to: "@b" } })
  look(b, "@c/stream[1]")
  const grant = b.act({ function: "grant", args: { permission: "look", target: "@b/attention", to: "@a" } })
  const ref = look(a, "@b/attention")
  assert.match(JSON.stringify(ref.resolved), /reference unavailable/)
  assert.doesNotMatch(JSON.stringify(ref.resolved), /confidential/)
  b.act({ function: "revoke", args: { index: grant } })
  assert.deepEqual(a.resolve([ref.index])[0]!.resolved, { error: "reference unavailable" })
  assert.match(JSON.stringify(look(a, "@a/attention").resolved), /reference unavailable/)
  a.act({ function: "listen", args: { event: "@b/events/experience/end" } })
  assert.equal(a.subscriptions.length, 0)
})

test("attention keeps order and duplicates, follows pointers, and leaves prior looks frozen", t => {
  const dir = folder(t)
  const agent = new AgentRuntime().create(dir, [natural("a")])
  const one = agent.thought("one"), two = agent.thought("two")
  const point = (selection: number[] | null) =>
    agent.act({ function: "updatePointer", args: { name: "focus", selection } })
  point([one])
  const old = look(agent, "@a/stream[focus]")
  const start = agent.stream.length
  agent.act({ function: "updateAttention", args: [two, "focus", [one, two], [start, null]] })
  const selected = () => agent.attention().map(row => row.index)
  assert.deepEqual(selected(), [two, one, one, two, start])
  point([two])
  assert.deepEqual(selected(), [two, two, one, two, start, start + 1])
  assert.deepEqual(agent.resolve([old.index])[0]?.resolved, agent.resolve([one]))
  const blocked = point(null)
  assert.equal(agent.stream.read(blocked).metadata.rejected, true)
  assert.deepEqual(selected().slice(0, 4), [two, two, one, two])
  const invalid = agent.act({ function: "updateAttention", args: ["missing", [0, null]] })
  assert.equal(agent.stream.read(invalid).metadata.rejected, true)
  assert.equal(agent.metadata.attention, start)
  assert.deepEqual(new AgentRuntime().open(dir).attention(), agent.attention())
})

test("nested pointers follow changes in attention but freeze ranges and duplicates in look results", t => {
  const dir = folder(t)
  const a = new AgentRuntime().create(dir, [natural("a")])
  a.thought("one")
  a.thought("two")
  a.act({ function: "updatePointer", args: { name: "plan", selection: [[1, 2], 1] } })
  a.act({ function: "updatePointer", args: { name: "work", selection: ["plan", 0, "plan"] } })
  const start = a.act({ function: "updateAttention", args: ["work", [a.stream.length, null]] })
  assert.deepEqual(a.attention().map(r => r.index), [1, 2, 1, 0, 1, 2, 1, start])
  assert.deepEqual(look(a, "@a/pointers/work").content, ["plan", 0, "plan"])
  const ref = look(a, "@a/stream[work]")
  assert.deepEqual(ref.content, { reference: "@a/stream[1-2,1,0,1-2,1]" })
  a.act({ function: "updatePointer", args: { name: "plan", selection: [2] } })
  a.act({ function: "editExperience", args: { index: 1, content: "edited" } })
  const restored = new AgentRuntime().open(dir)
  assert.deepEqual(restored.attention().slice(0, 4).map(r => r.index), [2, 0, 2, start])
  assert.deepEqual(restored.resolve([ref.index])[0]!.resolved, a.resolve([1, 2, 1, 0, 1, 2, 1]))
})

test("invalid updates preserve definitions; deletion lists only current direct users", t => {
  const a = new AgentRuntime().create(folder(t), [natural("a")])
  const set = (name: string, selection: unknown) => a.act({ function: "updatePointer", args: { name, selection } })
  const original = set("plan", [0])
  set("work", ["plan"])
  set("review", ["work", "plan"])
  a.act({ function: "updateAttention", args: ["plan", "review", [0, null]] })
  for (const invalid of [["plan"], ["review"], ["missing"], [[1, 0]], [[0, 999]], [], [[1, null]]]) {
    set("plan", invalid)
    assert.equal(a.stream.read(a.stream.length - 1).metadata.failed, true)
    assert.equal(a.metadata.pointers.plan, original)
  }
  const blocked = set("plan", null)
  assert.deepEqual(a.stream.read(blocked + 1).content, {
    error: "cannot delete plan: referenced by pointer work, pointer review, attention"
  })
  a.act({ function: "updateAttention", args: ["review", [0, null]] })
  set("review", ["work"])
  assert.equal(a.stream.read(set("plan", null)).metadata.rejected, true)
  set("work", [0])
  set("plan", null)
  assert.equal(look(a, "@a/pointers/plan").content, null)
  assert.deepEqual(a.resolve(["review"]), a.resolve([0]))
})

test("old point actions replay without rewriting history, including cleared attention slots", t => {
  const dir = folder(t)
  new AgentRuntime().create(dir, [natural("a")])
  const metadata = { timestamp: new Date().toISOString() }
  const actions = [
    { function: "point", args: { name: "plan", index: 0 } },
    { function: "point", args: { name: "old", index: 1 } },
    { function: "updateAttention", args: ["old", "plan", [4, null]] },
    { function: "point", args: { name: "old", index: null } }
  ]
  for (const content of actions) {
    appendFileSync(join(dir, "stream", "lines.jsonl"), JSON.stringify({ type: "action", content, metadata }) + "\n")
  }
  const a = new AgentRuntime().open(dir)
  assert.deepEqual(a.stream.read(1).content, actions[0])
  assert.deepEqual(a.attention().map(r => r.index), [0, 4])
  assert.deepEqual(look(a, "@a/pointers/plan").content, [0])
  a.act({ function: "updatePointer", args: { name: "plan", selection: [1, 0] } })
  assert.deepEqual(new AgentRuntime().open(dir).attention().map(r => r.index), [1, 0, 4, 5, 6, 7])
})
