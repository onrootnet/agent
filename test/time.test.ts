import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AgentRuntime, creation, type AgentProcess, type ModelRequest } from "../src/index.ts"

const start = 1_800_000_000
const event = (seconds: number) => "@time/events/" + (start + seconds)
const natural = (id: string) => creation({ type: "natural", id, model: null })
const artificial = () => creation({ type: "artificial", id: "π", model: { provider: "test", name: "test" } })

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start * 1000 })
  const dir = mkdtempSync(join(tmpdir(), "rootnet-time-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function listen(agent: AgentProcess, seconds: number, revisitExperienceAt?: number) {
  return agent.act({ function: "listen", args: { event: event(seconds), revisitExperienceAt } })
}

test("one timer follows the earliest active timestamp across agents", t => {
  const directory = setup(t)
  const runtime = new AgentRuntime()
  const a = runtime.create(join(directory, "a"), [natural("a")])
  const b = runtime.create(join(directory, "b"), [natural("b")])
  const timers = t.mock.method(globalThis, "setTimeout")
  const clears = t.mock.method(globalThis, "clearTimeout")
  const later = listen(a, 25)
  const early = listen(b, 3)
  assert.equal(timers.mock.calls.at(-1)?.arguments[1], 3000)
  assert.equal(clears.mock.calls.at(-1)?.arguments[0], timers.mock.calls[0]?.result)
  b.act({ function: "unlisten", args: { index: early } })
  assert.equal(timers.mock.calls.at(-1)?.arguments[1], 25000)
  const memo = b.thought("revisit this")
  listen(b, 25, memo)
  t.mock.timers.tick(24999)
  assert.equal(a.stream.length, 2)
  assert.equal(b.stream.length, 5)
  t.mock.timers.tick(1)
  assert.deepEqual(a.stream.read(2).content, { timestamp: start + 25 })
  assert.equal(a.stream.read(2).metadata.subscription, later)
  assert.equal(b.stream.read(5).metadata.source, event(25))
  assert.deepEqual(b.resolve([5])[0]?.resolved, { index: memo, ...b.stream.read(memo) })
  assert.deepEqual(a.subscriptions, [])
  assert.deepEqual(b.subscriptions, [])
  t.mock.timers.tick(60000)
  assert.equal(a.stream.length, 3)
  assert.equal(b.stream.length, 6)
})

for (const interrupt of [false, true]) {
  test(`a timer delivers during a reaction with interrupt=${interrupt}`, async t => {
    const dir = setup(t)
    const started = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<void>()
    const requests: ModelRequest[] = []
    const rt = new AgentRuntime({ async *streamModel(request, signal) {
      requests.push(request)
      started.resolve(signal)
      await release.promise
    } })
    const agent = rt.create(dir, [artificial()])
    const signal = await started.promise
    const index = agent.act({ function: "listen", args: { event: event(1), revisitExperienceAt: 0, ...(interrupt && { interrupt }) } })
    t.mock.timers.tick(1000)
    const delivery = agent.stream.length - 1
    assert.equal(agent.stream.read(delivery).metadata.subscription, index)
    assert.equal(signal.aborted, interrupt)
    assert.deepEqual(agent.subscriptions, [])
    release.resolve()
    await rt.idle()
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[1]!.attention[delivery]!.resolved, { index: 0, ...agent.stream.read(0) })
    assert.deepEqual(new AgentRuntime().open(dir).subscriptions, [])
  })
}

test("restart delivers overdue times in order and replay never repeats them", async t => {
  const dir = setup(t)
  const rt = new AgentRuntime()
  const me = rt.create(dir, [natural("me")])
  listen(me, 6)
  listen(me, 2)
  listen(me, 10)
  await rt.stop()
  t.mock.timers.tick(7000)
  assert.equal(me.stream.length, 4)
  const second = new AgentRuntime()
  const reopened = second.open(dir)
  assert.deepEqual([4, 5].map(i => reopened.stream.read(i).metadata.source), [event(2), event(6)])
  assert.equal(reopened.subscriptions.length, 1)
  await second.stop()
  const final = new AgentRuntime().open(dir)
  assert.equal(final.stream.length, 6)
  t.mock.timers.tick(3000)
  assert.equal(final.stream.read(6).metadata.source, event(10))
  assert.deepEqual(final.subscriptions, [])
})

test("a seeded alarm waits through retirement and wakes the reactivated agent", async t => {
  const dir = setup(t)
  const requests: ModelRequest[] = []
  const rt = new AgentRuntime({ async *streamModel(request) { requests.push(request) } })
  const me = rt.create(dir, [natural("me")])
  me.act({ function: "createSubagent", args: [artificial(), {
    type: "action", content: { function: "listen", args: { event: event(5), revisitExperienceAt: 0 } },
    metadata: { timestamp: new Date().toISOString() }
  }] })
  const child = rt.get("@me/@π")
  await rt.idle()
  me.act({ function: "retireSubagent", args: { target: child.address } })
  t.mock.timers.tick(6000)
  assert.equal(child.stream.length, 5)
  assert.equal(requests.length, 1)
  me.act({ function: "activateSubagent", args: { target: child.address } })
  await rt.idle()
  assert.equal(requests.length, 2)
  assert.equal(requests.at(-1)?.attention.at(-1)?.metadata.source, event(5))
  assert.deepEqual(child.subscriptions, [])
})

test("time works alongside grants and automatic event cycle checks", async t => {
  const dir = setup(t)
  const rt = new AgentRuntime()
  const a = rt.create(join(dir, "a"), [natural("a")])
  const b = rt.create(join(dir, "b"), [natural("b")])
  listen(a, 1)
  const source = "@a/events/experience/end"
  const grant = a.act({ function: "grant", args: { to: "@b", permission: "listen", target: source } })
  b.act({ function: "listen", args: { event: source } })
  assert.equal(b.subscriptions.length, 1)
  t.mock.timers.tick(1000)
  await rt.idle()
  assert.equal(b.stream.read(2).metadata.source, source)
  a.act({ function: "revoke", args: { index: grant } })
  assert.deepEqual(b.subscriptions, [])
})

test("long waits respect the timer limit and expired timestamps deliver immediately", t => {
  const rt = new AgentRuntime()
  const me = rt.create(setup(t), [natural("me")])
  listen(me, 3_000_000)
  t.mock.timers.tick(2_147_483_647)
  assert.equal(me.stream.length, 2)
  t.mock.timers.tick(3_000_000_000 - 2_147_483_647)
  assert.equal(me.stream.read(2).metadata.source, event(3_000_000))
  listen(me, 0)
  assert.equal(me.stream.read(4).metadata.source, event(0))
})

test("@time is public, reserved and accepts only canonical unix seconds", t => {
  const dir = setup(t)
  const rt = new AgentRuntime()
  assert.throws(() => rt.create(dir, [natural("time")]), /reserved/)
  const me = rt.create(dir, [natural("me")])
  me.act({ function: "look", args: { target: "@time" } })
  assert.match(JSON.stringify(me.stream.read(2).content), /@time\/events/)
  for (const value of ["-1", "tomorrow", "01", "8640000000001", "2/start"]) {
    const index = me.act({ function: "listen", args: { event: "@time/events/" + value } })
    assert.equal(me.stream.read(index).metadata.rejected, true)
  }
  assert.deepEqual(me.subscriptions, [])
})
