import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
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
    content: { function: "point", args: { name: "draft", index: 0 } }, metadata: { timestamp: new Date().toISOString() } }])
  assert.equal(agent.metadata.pointers.draft, 0)
  const index = agent.thought("original")
  agent.act({ function: "point", args: { name: "draft", index } })
  const ref = look(agent, "@a/stream[draft]")
  assert.deepEqual(ref.content, { reference: "@a/stream[2]" })
  agent.act({ function: "point", args: { name: "draft", index: 999 } })
  assert.equal(agent.metadata.pointers.draft, index)
  agent.act({ function: "point", args: { name: "__proto__", index: 0 } })
  assert.deepEqual(look(agent, "@a/stream[__proto__]").content, { reference: "@a/stream[0]" })
  assert.equal(look(agent, "@a/stream[constructor]").content, null)
  const next = new AgentRuntime().open(dir)
  assert.deepEqual(next.metadata, agent.metadata)
  next.act({ function: "point", args: { name: "draft", index: null } })
  assert.equal(look(next, "@a/stream[draft]").content, null)
  next.act({ function: "editExperience", args: { index, content: "corrected" } })
  assert.deepEqual(next.resolve([ref.index])[0]!.resolved, next.resolve([index]))
  next.act({ function: "editExperience", args: { index, content: "" } })
  assert.deepEqual(next.resolve([ref.index])[0]!.resolved, next.resolve([index]))
  assert(!JSON.stringify(next.resolve([ref.index])).includes("original"))
  const restored = new AgentRuntime().open(dir)
  assert.equal(restored.metadata.pointers.draft, undefined)
  assert.equal(restored.metadata.pointers.__proto__, 0)
})

test("dynamic references respect stream authority and resolution checks current grants", t => {
  const runtime = new AgentRuntime()
  const owner = runtime.create(folder(t), [natural("a")])
  const reader = runtime.create(folder(t), [natural("b")])
  const index = owner.thought("note")
  owner.act({ function: "point", args: { name: "draft", index } })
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
  const point = (index: number | null) => agent.act({ function: "point", args: { name: "focus", index } })
  point(one)
  const old = look(agent, "@a/stream[focus]")
  const start = agent.stream.length
  agent.act({ function: "updateAttention", args: [two, "focus", [one, two], [start, null]] })
  const selected = () => agent.attention().map(row => row.index)
  assert.deepEqual(selected(), [two, one, one, two, start])
  point(two)
  assert.deepEqual(selected(), [two, two, one, two, start, start + 1])
  assert.deepEqual(agent.resolve([old.index])[0]?.resolved, agent.resolve([one]))
  point(null)
  assert.deepEqual(selected(), [two, one, two, start, start + 1, start + 2])
  const invalid = agent.act({ function: "updateAttention", args: ["missing", [0, null]] })
  assert.equal(agent.stream.read(invalid).metadata.rejected, true)
  assert.equal(agent.metadata.attention, start)
  assert.deepEqual(new AgentRuntime().open(dir).attention(), agent.attention())
})
