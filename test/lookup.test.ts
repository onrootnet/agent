import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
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

test("tail lookups capture inclusive selections before the action, including creation", t => {
  const agent = new AgentRuntime().create(folder(t), [natural("a")])
  const initial = look(agent, "@a/stream[-100:]")
  assert.deepEqual(initial.content, [{ index: 0, ...agent.stream.read(0) }])
  agent.thought("first")
  agent.thought("second")
  const tail = look(agent, "@a/stream[-2:]")
  assert.deepEqual(tail.content, agent.resolve([[3, 4]]))
  agent.thought("newest")
  assert.deepEqual(look(agent, "@a/stream[-1]").content, agent.resolve([7]))
  assert.deepEqual(agent.resolve([tail.index])[0], tail)
  for (const selector of ["-100", "-0:", "-999999999999999999:", "1-0", "999", "bad name"]) {
    agent.act({ function: "look", args: { target: "@a/stream[" + selector + "]" } })
    assert.equal(agent.stream.read(agent.stream.length - 1).metadata.failed, true, selector)
  }
})

test("pointer looks preserve content through rebuild, reassignment and clearing", t => {
  const dir = folder(t)
  const runtime = new AgentRuntime()
  const agent = runtime.create(dir, [natural("a"), { type: "action",
    content: { function: "updatePointer", args: { name: "draft", selection: [0] } }, metadata: { timestamp: new Date().toISOString() } }])
  assert.equal(agent.metadata.pointers.draft, 1)
  const index = agent.thought("original")
  const definition = agent.act({ function: "updatePointer", args: { name: "draft", selection: [index] } })
  const ref = look(agent, "@a/stream[draft]")
  assert.deepEqual(ref.content, agent.resolve([index]))
  agent.act({ function: "updatePointer", args: { name: "draft", selection: [999] } })
  assert.equal(agent.metadata.pointers.draft, definition)
  const proto = agent.act({ function: "updatePointer", args: { name: "__proto__", selection: [0] } })
  assert.deepEqual(look(agent, "@a/stream[__proto__]").content, agent.resolve([0]))
  assert.equal(look(agent, "@a/stream[constructor]").content, null)
  const next = new AgentRuntime().open(dir)
  assert.deepEqual(next.metadata, agent.metadata)
  next.act({ function: "updatePointer", args: { name: "draft", selection: null } })
  assert.equal(look(next, "@a/stream[draft]").content, null)
  assert.deepEqual(next.resolve([ref.index])[0]!.content, agent.resolve([index]))
  const restored = new AgentRuntime().open(dir)
  assert.equal(restored.metadata.pointers.draft, undefined)
  assert.equal(restored.metadata.pointers.__proto__, proto)
})

test("dynamic looks require stream authority but saved results survive revocation", t => {
  const runtime = new AgentRuntime()
  const owner = runtime.create(folder(t), [natural("a")])
  const reader = runtime.create(folder(t), [natural("b")])
  const index = owner.thought("note")
  owner.act({ function: "updatePointer", args: { name: "draft", selection: [index] } })
  const grant = { to: reader.address, permission: "look" } as const
  owner.act({ function: "grant", args: { ...grant, target: "@a/stream[0]" } })
  for (const selector of ["draft", "-1:", "0,0", "0,draft"]) {
    assert.equal(look(reader, "@a/stream[" + selector + "]").metadata.failed, true)
  }
  const permission = owner.act({ function: "grant", args: { ...grant, target: "@a/stream" } })
  const ref = look(reader, "@a/stream[draft]")
  assert.deepEqual(ref.content, owner.resolve([index]))
  const page = look(reader, "@a/stream[-2:]")
  assert.deepEqual(page.content, owner.resolve([[3, 4]]))
  owner.act({ function: "revoke", args: { index: permission } })
  assert.deepEqual(reader.resolve([ref.index, page.index]), [ref, page])
  assert.equal(look(reader, "@a/stream[draft]").metadata.failed, true)
  const restored = new AgentRuntime().open(reader.stream.directory)
  assert.deepEqual(restored.resolve([ref.index, page.index]), [ref, page])
})

test("ancestor looks return unexpanded attention while model requests resolve it", async t => {
  const runtime = new AgentRuntime({ async *streamModel() {} })
  const me = runtime.create(folder(t), [natural("me")])
  me.act({ function: "createSubagent", args: [creation({ type: "artificial", id: "π", model: { provider: "test", name: "test" } })] })
  const pi = runtime.get("@me/@π")
  assert.deepEqual(look(me, pi.address + "/attention").content, [[0, null]])
  const past = pi.thought("past")
  pi.act({ function: "updatePointer", args: { name: "past", selection: [past] } })
  const start = pi.stream.length
  pi.act({ function: "updateAttention", args: ["past", 0, [start, null]] })
  look(pi, pi.address + "/stream[1]")
  const before = pi.stream.length
  const attention = look(me, pi.address + "/attention")
  assert.deepEqual(attention.content, ["past", 0, [start, null]])
  assert.deepEqual(pi.buildRequest().attention, pi.resolve([past, 0, [start, before - 1]]))
  const event = pi.address + "/events/experience/end"
  me.act({ function: "listen", args: { event } })
  assert.equal(pi.stream.length, before)
  pi.thought("new entry")
  pi.act({ function: "updateAttention", args: [[0, null]] })
  await runtime.idle()
  assert.equal(me.stream.read(me.stream.length - 1).metadata.source, event)
  assert.deepEqual(look(me, pi.address + "/attention").content, [[0, null]])
  const end = me.stream.length
  assert.deepEqual(me.resolve([attention.index])[0], attention)
  assert.equal(me.stream.length, end)
  await runtime.stop()
})

test("historical references stay inert in attention, nested looks, revisits and replay", async t => {
  const dir = folder(t), runtime = new AgentRuntime()
  const a = runtime.create(dir, [natural("a")])
  a.thought("not copied")
  const legacy = { type: "observation", content: { reference: "@a/stream[1]" },
    metadata: { timestamp: new Date().toISOString(), function: "look" } } as const
  const index = a.experience(legacy)
  a.act({ function: "listen", args: { event: "@a/events/ready", revisitExperienceAt: index } })
  a.act({ function: "updateAttention", args: [[index, null]] })
  runtime.publish(a, "ready")
  await runtime.idle()
  const before = a.attention()
  assert.deepEqual(before[0], { index, ...legacy })
  assert.deepEqual(before.at(-1)!.resolved, before[0])
  assert.deepEqual(look(a, "@a/attention").content, [[index, null]])
  const snapshot = look(a, `@a/stream[${index}]`)
  assert.deepEqual(snapshot.content, [before[0]])
  assert.doesNotMatch(JSON.stringify(snapshot), /not copied/)
  const file = join(dir, "stream/lines.jsonl"), bytes = readFileSync(file)
  const restored = new AgentRuntime().open(dir)
  assert.deepEqual(restored.attention(), a.attention())
  assert.deepEqual(readFileSync(file), bytes)
})

test("repeated snapshots fail cleanly before nesting becomes unsafe to replay", t => {
  const dir = folder(t), a = new AgentRuntime().create(dir, [natural("a")])
  let index = a.thought("original")
  for (let i = 0; i < 100; i++) {
    const result = look(a, `@a/stream[${index}]`)
    if (result.metadata.failed) {
      assert.deepEqual(result.content, { error: "look result too deeply nested" })
      break
    }
    index = result.index
  }
  assert(index > 10)
  assert.equal(a.stream.read(a.stream.length - 1).metadata.failed, true)
  const restored = new AgentRuntime().open(dir)
  assert.deepEqual(restored.attention(), a.attention())
  assert.match(JSON.stringify(restored.stream.read(index)), /original/)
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
  assert.deepEqual(agent.resolve([old.index])[0]?.content, agent.resolve([one]))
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
  assert.deepEqual(ref.content, a.resolve([1, 2, 1, 0, 1, 2, 1]))
  a.act({ function: "updatePointer", args: { name: "plan", selection: [2] } })
  const restored = new AgentRuntime().open(dir)
  assert.deepEqual(restored.attention().slice(0, 4).map(r => r.index), [2, 0, 2, start])
  assert.deepEqual(restored.resolve([ref.index])[0]!.content, a.resolve([1, 2, 1, 0, 1, 2, 1]))
})

test("mixed selections expand in order under one budget and freeze at lookup", t => {
  const dir = folder(t), rt = new AgentRuntime()
  const a = rt.create(dir, [natural("a")])
  a.thought("one")
  a.thought("two")
  a.act({ function: "updatePointer", args: { name: "π-1", selection: [[1, 2], 0] } })
  a.act({ function: "updatePointer", args: { name: "work", selection: [2, "π-1"] } })
  const target = "@a/stream[2,work,0-1,π-1,2]"
  const expected = a.resolve([2, 2, 1, 2, 0, 0, 1, 1, 2, 0, 2])
  const snapshot = look(a, target)
  assert.deepEqual(snapshot.content, expected)
  const bytes = Buffer.byteLength(JSON.stringify(a.stream.read(1))) + 1
  assert.throws(() => rt.inspect(a, "@a/stream[1,π-1]", { bytes }), /selection too large/)
  assert.equal(look(a, "@a/stream[0,missing,1]").content, null)
  for (const selector of ["1,2-1", "1,999", "1,,2", ",1", "1,", "1,-1", "-1:,2"]) {
    a.act({ function: "look", args: { target: `@a/stream[${selector}]` } })
    assert.equal(a.stream.read(a.stream.length - 1).metadata.failed, true, selector)
  }
  a.act({ function: "updatePointer", args: { name: "π-1", selection: [0] } })
  const restored = new AgentRuntime().open(dir)
  assert.deepEqual(restored.stream.read(snapshot.index).content, expected)
  assert.deepEqual(look(restored, target).content, restored.resolve([2, 2, 0, 0, 1, 0, 2]))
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

test("a modeled agent rejects snapshots that would overflow its selected attention", async t => {
  let calls = 0
  const errors: unknown[] = []
  const rt = new AgentRuntime({ async *streamModel() { calls++ }, onError(error) { errors.push(error) } })
  const a = rt.create(folder(t), [creation({ id: "a", type: "artificial", model: { provider: "test", name: "test" } })])
  await rt.idle()
  const row = a.thought("x".repeat(1 << 20))
  a.act({ function: "updatePointer", args: { name: "large", selection: Array(63).fill(row) } })
  const start = a.act({ function: "updateAttention", args: ["large", [a.stream.length, null]] })
  const target = `@a/stream[${row}]`
  for (const reactToResult of [false, true]) {
    const index = a.act({ function: "look", args: { target }, reactToResult })
    const failure = a.stream.read(index + 1)
    assert.equal(failure.metadata.function, "look")
    assert.equal(failure.metadata.failed, true)
    assert.deepEqual(failure.content, { error: "selection too large" })
    assert.equal(a.metadata.attention, start)
    await rt.idle()
    assert.equal(calls, reactToResult ? 2 : 1)
  }
  assert.deepEqual(errors, [])
  a.act({ function: "updateAttention", args: [[a.stream.length, null]] })
  assert.deepEqual(look(a, target).content, a.resolve([row]))
  await rt.idle()
  assert.equal(calls, 3)
})
