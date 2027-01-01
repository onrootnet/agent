import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AgentRuntime, actionSchema, creation, type Action, type AgentProcess, type Experience,
  type ModelOutput, type ModelRequest } from "../src/index.ts"

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rootnet-test-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function natural(id = "me") { return creation({ type: "natural", id, model: null }) }
function ai(id = "π") { return creation({ type: "artificial", id, model: { provider: "test", name: "a" } }) }
const metadata = { timestamp: "2026-12-21T00:00:00Z" }
function action(content: Action): Experience { return { type: "action", content, metadata } }
function last(agent: AgentProcess) { return agent.stream.read(agent.stream.length - 1) }
const silent = { streamModel: async function* () {} }
const tool = { id: "computer", execute: "async (self, input) => input", description: "a computer", input: {}, output: {} }

test("initial experiences project state without executing actions, then trigger one reaction", async t => {
  const requests: ModelRequest[] = []
  const rt = new AgentRuntime({
    async *streamModel(request) { requests.push(request) }
  })
  const dir = folder(t)
  const agent = rt.create(dir, [
    ai(), { type: "thought", content: "remember this", metadata },
    action({ function: "createTool", args: tool }),
    action({ function: "call", args: { tool: "@π/tools/computer", input: {} } }),
    action({ function: "updatePointer", args: { name: "note", selection: [1] } }),
    action({ function: "updateAttention", args: ["note", [4, null]] }),
    action({ function: "updateModel", args: { provider: "test", name: "b" } })
  ])
  await rt.idle()
  assert.equal(requests.length, 1)
  const request = requests[0]!
  assert.deepEqual(Object.keys(request).sort(), ["attention", "model", "tools"])
  assert.deepEqual(request.attention.map(e => e.index), [1, 4, 5, 6])
  assert(!request.tools.some(t => ["react", "redirect", "editExperience", "redactExperience", "addConditioning"].includes(t.name)))
  assert.equal(request.model.name, "b")
  agent.act({ function: "updateAttention", args: [2] })
  await rt.idle()
  assert.equal(agent.stream.read(9).metadata.rejected, true)
  assert.equal(agent.stream.read(10).metadata.failed, true)
  agent.thought("multibyte 🐝")
  const replay = new AgentRuntime().open(dir)
  assert.deepEqual(replay.metadata, agent.metadata)
  assert.equal(last(replay).content, "multibyte 🐝")
  assert.equal(replay.metadata.attention, 5)
  assert.equal(requests.length, 2)
})

test("interrupt preserves the partial thought and waits for iterator teardown", async t => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let running = 0, max = 0, calls = 0
  const rt = new AgentRuntime({
    async *streamModel(request, signal): AsyncGenerator<ModelOutput> {
      max = Math.max(max, ++running)
      try {
        if (++calls === 1) {
          yield { type: "thoughtDelta", text: "unfinished" }
          started.resolve()
          await release.promise
          assert(signal.aborted)
          yield { type: "action", action: { function: "createTool", args: tool } }
        } else {
          assert.equal(request.attention.length, 6)
          yield { type: "thoughtDelta", text: "done" }
          yield { type: "thoughtEnd" }
        }
      } finally { running-- }
    }
  })
  const agent = rt.create(folder(t), [ai()])
  await started.promise
  agent.observe("first")
  agent.observe("second")
  release.resolve()
  await rt.idle()
  assert.equal(max, 1)
  assert.equal(calls, 2)
  assert.equal(agent.stream.read(2).metadata.interrupted, true)
  assert.equal(agent.stream.read(4).content, "first")
  assert.equal(agent.stream.read(7).content, "done")
  assert.equal(agent.stream.read(3).metadata.source, "@π/stream[1]")
  assert.match(JSON.stringify(agent.stream.read(3).content), /"interrupted":true/)
  assert.equal(last(agent).metadata.source, "@π/stream[6]")
  assert.deepEqual(agent.tools, [])
})

function busyListener(t: TestContext) {
  const started = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<void>()
  const requests: ModelRequest[] = [], order: string[] = []
  const rt = new AgentRuntime({
    async *streamModel(request, signal): AsyncGenerator<ModelOutput> {
      requests.push(request)
      order.push("start")
      if (requests.length !== 1) return
      try {
        yield { type: "thoughtDelta", text: "early" }
        started.resolve(signal)
        await release.promise
        yield { type: "thoughtDelta", text: " late" }
        yield { type: "thoughtEnd" }
      } finally { order.push("teardown") }
    }
  })
  const agent = rt.create(folder(t), [ai(),
    action({ function: "listen", args: { event: "@π/events/ready" } }),
    action({ function: "listen", args: { event: "@π/events/urgent", interrupt: true } })
  ])
  return { rt, agent, started: started.promise, release: release.resolve, requests, order }
}

test("busy listeners record events immediately, finish naturally and react once per batch", async t => {
  const { rt, agent, started, release, requests, order } = busyListener(t)
  const signal = await started
  const boundary = "@π/events/emit/end"
  agent.act({ function: "listen", args: { event: boundary, interrupt: false, revisitExperienceAt: 0 } })
  agent.act({ function: "emit", args: { event: "ready", payload: "one" } })
  agent.act({ function: "emit", args: { event: "ready", payload: "two" } })
  await Promise.resolve()
  const deliveries = agent.attention().filter(e => e.metadata.function === "emit")
  assert.deepEqual(deliveries.map(e => e.content), ["one", null, "two", null])
  assert.equal(deliveries[1]!.metadata.source, boundary)
  assert.deepEqual(deliveries[1]!.resolved, { index: 0, ...agent.stream.read(0) })
  assert.equal(signal.aborted, false)
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0]!.attention.map(e => e.index), [0, 1, 2])
  release()
  await rt.idle()
  assert.deepEqual(order, ["start", "teardown", "start"])
  const input = requests[1]!.attention
  assert.deepEqual(input.slice(-6, -2), deliveries)
  assert.equal(input.at(-2)!.content, "early late")
  assert.equal(input.at(-1)!.metadata.function, "react")
  assert.doesNotMatch(JSON.stringify(input.at(-1)!.content), /interrupted/)
  assert.deepEqual(agent.stream.read(input.length).content, { function: "react", args: {} })
  agent.act({ function: "emit", args: { event: "ready", payload: "resting" } })
  await rt.idle()
  assert.equal(requests.length, 3)
  assert.equal(requests[2]!.attention.at(-2)!.content, "resting")
})

for (const cause of ["urgent event", "message", "reactive result"]) {
  test(cause + " interrupts despite a pending event and shares the next reaction", async t => {
    const { rt, agent, started, release, requests, order } = busyListener(t)
    const signal = await started
    rt.publish(agent, "ready", "before")
    await Promise.resolve()
    assert.equal(last(agent).content, "before")
    assert.equal(signal.aborted, false)
    if (cause === "urgent event") rt.publish(agent, "urgent", cause)
    if (cause === "message") agent.act({ function: "message", args: { to: agent.address, message: cause }, reactToResult: false })
    if (cause === "reactive result") agent.act({ function: "look", args: { target: "@π/stream" } })
    rt.publish(agent, "ready", "after")
    await Promise.resolve()
    assert(signal.aborted)
    assert.equal(last(agent).content, "after")
    assert.equal(requests.length, 1)
    release()
    await rt.idle()
    assert.deepEqual(order, ["start", "teardown", "start"])
    const input = requests[1]!.attention
    assert.equal(input.at(-1)!.content, "after")
    assert.deepEqual(input.filter(e => e.type === "thought").map(e => e.content), ["early"])
    const results = input.filter(e => e.metadata.function === "react")
    assert.equal(results.length, 1)
    assert.partialDeepStrictEqual(results[0]!.content, { interrupted: true })
  })
}

test("a failed reaction rests and the next request sees the partial thought and error", async t => {
  const requests: ModelRequest[] = []
  const errors: unknown[] = []
  const runtime = new AgentRuntime({
    onError: error => errors.push(error),
    async *streamModel(request) {
      requests.push(request)
      if (requests.length === 1) {
        yield { type: "thoughtDelta", text: "unfinished" }
        throw Error("provider offline\nrequest details")
      }
    }
  })
  t.after(() => runtime.stop())
  const me = runtime.create(folder(t), [natural()])
  me.act({ function: "createSubagent", args: [ai()] })
  const agent = runtime.get("@me/@π")
  me.act({ function: "listen", args: { event: agent.address + "/events/react/end" } })
  await runtime.idle()
  assert.equal(requests.length, 1)
  assert.equal(errors.length, 1)
  assert.equal(agent.stream.length, 4)
  assert.equal(agent.stream.read(2).metadata.interrupted, true)
  const failure = agent.stream.read(3)
  assert.equal(failure.metadata.function, "react")
  assert.equal(failure.metadata.failed, true)
  assert.partialDeepStrictEqual(failure.content, { error: "provider offline" })
  assert.deepEqual(last(me).content, { failed: true, interrupted: false, error: "provider offline" })

  agent.observe("continue")
  await runtime.idle()
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1]!.attention.slice(2).map(e => e.content),
    ["unfinished", failure.content, "continue"])
  assert.equal(agent.stream.length, 7)
})

test("credential-bearing provider diagnostics stay out of the stream", async t => {
  const runtime = new AgentRuntime({
    onError() {},
    async *streamModel() { throw Error("authorization: bearer example") }
  })
  t.after(() => runtime.stop())
  const agent = runtime.create(folder(t), [ai()])
  await runtime.idle()
  assert.partialDeepStrictEqual(last(agent).content, { error: "reaction failed (sensitive error details omitted)" })
})

test("a launched tool survives interruption, its current definition is resolved by pointer", async t => {
  const started = Promise.withResolvers<void>()
  const rt = new AgentRuntime({
    async *streamModel(request): AsyncGenerator<ModelOutput> {
      if (request.attention.length === 3) {
        yield { type: "action", action: { function: "call", args: { tool: "@π/tools/computer", input: null } } }
        started.resolve()
      }
    }
  })
  const agent = rt.create(folder(t), [ai(), action({ function: "createTool", args: tool }),
    action({ function: "updateTool", args: { ...tool, execute: "async () => 'ok'" } })])
  await started.promise
  agent.observe("other input")
  await rt.idle()
  assert.equal(agent.metadata.tools.computer, 2)
  const receipt = agent.resolve([[0, null]]).find(e => e.metadata.function === "call")!
  assert.equal(receipt.metadata.source, "@π/stream[4]")
  assert.equal(receipt.content, "ok")
})

test("messages, stream snapshots and grants have independent effects", async t => {
  const rt = new AgentRuntime(silent)
  const me = rt.create(folder(t), [natural()])
  me.act({ function: "createSubagent", args: [ai()] })
  const pi = rt.get("@me/@π")
  const message: Action = { function: "message", args: { to: "@me", message: "the build passed" } }
  pi.act(message)
  assert.equal(last(pi).metadata.failed, true)
  me.act({ function: "grant", args: { to: pi.address, permission: "message", target: "@me" } })
  const sent = pi.act(message)
  assert.equal(last(me).content, "the build passed")
  assert.equal(last(me).metadata.source, "@me/@π/stream[" + sent + "]")
  assert.equal(last(pi).content, "delivered")
  const line = me.thought("only once")
  const grant = me.act({ function: "grant", args: { permission: "look", target: "@me/stream", to: pi.address } })
  pi.act({ function: "look", args: { target: "@me/stream[" + line + "]" } })
  assert.deepEqual(last(pi).content, me.resolve([line]))
  assert.match(JSON.stringify(pi.buildRequest()), /only once/)
  me.act({ function: "revoke", args: { index: grant } })
  assert.match(JSON.stringify(pi.buildRequest()), /only once/)
  await rt.idle()
})

test("a model-less inbox receives direct messages and runs tools without reacting", async t => {
  const runtime = new AgentRuntime(silent)
  const owner = runtime.create(folder(t), [natural()])
  owner.act({ function: "createSubagent", args: [creation({ id: "inbox", type: "artificial", model: null })] })
  const inbox = runtime.get("@me/@inbox")
  owner.act({ function: "message", args: { to: inbox.address, message: "direct" } })
  assert.equal(last(inbox).content, "direct")
  inbox.act({ function: "createTool", args: tool })
  inbox.act({ function: "call", args: { tool: inbox.address + "/tools/computer", input: "ok" } })
  await runtime.idle()
  assert.equal(last(inbox).content, "ok")
  assert.equal(inbox.stream.length, 5)
  inbox.act({ function: "updateModel", args: { provider: "test", name: "demo" } })
  inbox.observe("wake")
  await runtime.idle()
  assert.equal(last(inbox).metadata.function, "react")
  inbox.act({ function: "updateModel", args: null })
  inbox.observe("rest")
  await runtime.idle()
  assert.equal(last(inbox).content, "rest")
})

test("react is runtime-only, records usage once, and never wakes itself", async t => {
  const runtime = new AgentRuntime({ async *streamModel(request) {
    assert.equal(request.attention.length, 1)
    yield { type: "usage", contextUsed: 85, contextWindow: 1000 }
    yield { type: "usage", contextUsed: 90, contextWindow: 1000 }
  } })
  const agent = runtime.create(folder(t), [ai()])
  await runtime.idle()
  assert.equal(agent.stream.length, 3)
  assert.deepEqual(agent.stream.read(1).content, { function: "react", args: {} })
  const result = last(agent)
  assert.equal(result.metadata.source, "@π/stream[1]")
  assert.partialDeepStrictEqual(result.content, { contextUsed: 90, contextWindow: 1000 })
  assert.match(JSON.stringify(result.content), /"durationMs":\d+/)
  const owner = runtime.create(folder(t), [natural()])
  owner.act({ function: "react", args: {} })
  assert.equal(last(owner).metadata.failed, true)
  assert.throws(() => runtime.create(folder(t), [natural("other"), agent.stream.read(1)]))
})

test("listen validates new seeds and calls while replay preserves historical rows", async t => {
  const dir = folder(t)
  const event = "@me/events/ready"
  const legacy = { function: "listen", args: { event: "@me/events/old", experience: 0 } } as const
  const oldRow = { type: "action", content: legacy, metadata } as const
  const rt = new AgentRuntime()
  assert.equal(actionSchema.safeParse(legacy).success, false)
  assert.throws(() => rt.create(dir, [natural(), oldRow]))
  assert.throws(() => rt.create(dir, [natural(), action({ function: "listen", args: { event, revisitExperienceAt: 1 } })]), /unknown initial experience/)
  const me = rt.create(dir, [natural(), action({ function: "listen", args: { event } })])
  const args = { event: "@me/events/new", revisitExperienceAt: 0, interrupt: true }
  const index = me.act({ function: "listen", args })
  const path = join(dir, "stream", "lines.jsonl")
  appendFileSync(path, JSON.stringify(oldRow) + "\n")
  const before = readFileSync(path)
  const next = new AgentRuntime()
  const restored = next.open(dir)
  assert.deepEqual(readFileSync(path), before)
  assert.deepEqual(restored.stream.read(index + 1), oldRow)
  assert.deepEqual(restored.subscriptions.slice(0, 2), [{ index: 1, event }, { index, ...args }])
  next.publish(restored, "new")
  await next.idle()
  assert.deepEqual(restored.attention().at(-1)!.resolved, { index: 0, ...restored.stream.read(0) })
})

test("revocation cancels pending event delivery and records why", async t => {
  const rt = new AgentRuntime()
  const reader = rt.create(folder(t), [natural()])
  const source = rt.create(folder(t), [natural("news")])
  const event = "@news/events/ready"
  const grant = source.act({ function: "grant", args: { permission: "listen", target: event, to: "@me" } })
  const memory = reader.thought("read this")
  const sub = reader.act({ function: "listen", args: { event, revisitExperienceAt: memory } })
  source.act({ function: "emit", args: { event: "ready", payload: "one" } })
  await rt.idle()
  assert.equal(last(reader).content, "one")
  assert.match(JSON.stringify(reader.resolve([reader.stream.length - 1])), /read this/)
  source.act({ function: "emit", args: { event: "ready", payload: "two" } })
  source.act({ function: "revoke", args: { index: grant } })
  await rt.idle()
  assert.equal(reader.stream.length, 5)
  assert.equal(last(reader).metadata.subscription, sub)
  assert.deepEqual(reader.subscriptions, [])
})

test("automatic cycles are rejected, including indirect and self cycles", async t => {
  const rt = new AgentRuntime(silent)
  const a = rt.create(folder(t), [ai("a")])
  const b = rt.create(folder(t), [ai("b")])
  const c = rt.create(folder(t), [ai("c")])
  function listen(listener: AgentProcess, source: AgentProcess, name: string) {
    const event = source.address + "/events/" + name
    source.act({ function: "grant", args: { permission: "listen", target: event, to: listener.address } })
    listener.act({ function: "listen", args: { event } })
  }
  listen(a, b, "react/start")
  listen(b, c, "experience/end")
  listen(c, a, "react/end")
  assert.equal(last(c).metadata.failed, true)
  listen(c, c, "experience/start")
  assert.deepEqual(c.subscriptions, [])
  listen(c, a, "ready")
  assert.equal(c.subscriptions.length, 1)
  await rt.idle()
})

test("retirement is individual and persistent, and suspends tools", async t => {
  const rt = new AgentRuntime(silent)
  const dir = folder(t)
  const root = rt.create(dir, [natural()])
  root.act({ function: "createSubagent", args: [ai()] })
  const pi = rt.get("@me/@π")
  pi.act({ function: "createSubagent", args: [ai("child")] })
  pi.act({ function: "createTool", args: tool })
  pi.act({ function: "grant", args: { permission: "call", target: "@me/@π/tools/computer", to: "@me" } })
  root.act({ function: "retireSubagent", args: { target: pi.address } })
  assert.throws(() => pi.observe("no"), /retired/)
  root.act({ function: "call", args: { tool: "@me/@π/tools/computer", input: 1 } })
  assert.match(JSON.stringify(last(root).content), /retired/)
  await rt.idle()
  const next = new AgentRuntime(silent)
  const reopened = next.open(dir)
  assert.equal(next.get(pi.address).active, false)
  assert.equal(next.get("@me/@π/@child").active, true)
  reopened.act({ function: "activateSubagent", args: { target: pi.address } })
  assert.equal(next.get(pi.address).active, true)
  await next.idle()
})

test("edits are neither callable nor valid seed actions", t => {
  const dir = folder(t)
  const agent = new AgentRuntime().create(dir, [natural()])
  const index = agent.thought("original")
  const edit = { function: "editExperience", args: { index, content: "changed" } } as const
  assert.equal(actionSchema.safeParse(edit).success, false)
  const failed = agent.stream.read(agent.act(edit))
  assert.equal(failed.type, "observation")
  assert.equal(failed.metadata.failed, true)
  assert.equal(agent.stream.read(index).content, "original")
  const history: Experience[] = [agent.stream.read(index), { type: "action", content: edit, metadata }]
  assert.throws(() => new AgentRuntime().create(folder(t), [natural(), ...history]), /historical action/)
  const child = agent.act({ function: "createSubagent", args: [ai(), ...history] })
  assert.equal(agent.stream.read(child).metadata.rejected, true)
  assert.deepEqual(agent.metadata.subagents, [])
  assert.equal(new AgentRuntime().open(dir).stream.read(index).content, "original")
})

test("old edits replay as history without overwriting the saved content or file", t => {
  const dir = folder(t)
  const path = join(dir, "stream", "lines.jsonl")
  const agent = new AgentRuntime().create(dir, [natural()])
  const index = agent.thought("final")
  const edits = ["intermediate", "final", "rejected"].map(content => ({
    type: "action", content: { function: "editExperience", args: { index, content }, reactToResult: false },
    metadata: content === "rejected" ? { ...metadata, rejected: true } : metadata
  }))
  for (const row of [...edits, action({ function: "updateAttention", args: [1, [5, null]] })]) {
    appendFileSync(path, JSON.stringify(row) + "\n")
  }
  const before = readFileSync(path)
  const restored = new AgentRuntime().open(dir)
  assert.deepEqual(readFileSync(path), before)
  edits.forEach((edit, i) => assert.deepEqual(restored.stream.read(i + 2), edit))
  assert.equal(restored.attention()[0]!.content, "final")
  assert.equal(restored.thought("next"), 6)
  assert.deepEqual(readFileSync(path).subarray(0, before.length), before)
  assert.deepEqual(new AgentRuntime().open(dir).attention().map(row => row.index), [1, 5, 6])
})

test("a profile grant reveals the agent shape without exposing stream contents or tool definitions", async t => {
  const rt = new AgentRuntime(silent)
  const reader = rt.create(folder(t), [natural()])
  const owner = rt.create(folder(t), [natural("other")])
  owner.act({ function: "createSubagent", args: [ai()] })
  owner.act({ function: "createTool", args: tool })
  owner.act({ function: "grant", args: { to: reader.address, target: owner.address, permission: "look" } })
  reader.act({ function: "look", args: { target: owner.address } })
  assert.deepEqual(last(reader).content, { address: "@other", type: "natural", active: true,
    model: null, subagents: ["@other/@π"], tools: ["computer"] })
  for (const target of ["@other/stream[1]", "@other/tools/computer", "@other/@π"]) {
    reader.act({ function: "look", args: { target } })
    assert.equal(last(reader).metadata.failed, true)
  }
  await rt.idle()
})

test("the client can subscribe to both reaction boundaries without waking the natural agent", async t => {
  let calls = 0
  const rt = new AgentRuntime({ async *streamModel() { calls++ } })
  const me = rt.create(folder(t), [natural()])
  me.act({ function: "createSubagent", args: [ai()] })
  const pi = rt.get("@me/@π")
  for (const boundary of ["start", "end"]) {
    const event = pi.address + "/events/react/" + boundary
    pi.act({ function: "grant", args: { to: me.address, permission: "listen", target: event } })
    me.act({ function: "listen", args: { event } })
  }
  await rt.idle()
  assert.equal(calls, 1)
  assert.equal(me.stream.read(4).metadata.source, "@me/@π/events/react/start")
  assert.equal(me.stream.read(5).metadata.source, "@me/@π/events/react/end")
})

test("initial history cannot grant access to another agent's resources", t => {
  const rt = new AgentRuntime(silent)
  const me = rt.create(folder(t), [natural()])
  const fake = action({ function: "grant", args: { to: "@me/@π", target: "@me/stream", permission: "look" } })
  me.act({ function: "createSubagent", args: [ai(), fake] })
  assert.equal(last(me).metadata.failed, true)
  assert.deepEqual(me.metadata.subagents, [])
  assert.throws(() => rt.get("@me/@π"))
})

test("a failed lifecycle action cannot retire the caller, even on replay", async t => {
  const rt = new AgentRuntime(silent)
  const dir = folder(t)
  const me = rt.create(dir, [natural()])
  me.act({ function: "createSubagent", args: [ai()] })
  const pi = rt.get("@me/@π")
  pi.act({ function: "retireSubagent", args: { target: "@me" } })
  assert.equal(last(pi).metadata.failed, true)
  await rt.idle()
  const next = new AgentRuntime(silent)
  next.open(dir)
  assert(next.get("@me/@π").active)
})

test("creation is zero, the first thought is one, and both survive reconstruction", t => {
  const dir = folder(t)
  const me = new AgentRuntime().create(dir, [natural()])
  assert.equal(me.thought("first"), 1)
  assert.equal(me.thought("second"), 2)
  const restored = new AgentRuntime().open(dir)
  assert.equal(restored.stream.read(0).metadata.function, "create")
  assert.equal(restored.stream.read(1).content, "first")
  assert.equal(restored.stream.read(2).content, "second")
  assert.deepEqual(restored.resolve([[0, 2]]).map(row => row.index), [0, 1, 2])
  assert.throws(() => restored.stream.read(restored.stream.length))
})

test("@root opens independent members with no shared ancestor or implied grants", t => {
  const dir = join(folder(t), "@root")
  const setup = new AgentRuntime()
  setup.create(join(dir, "@me"), [natural()])
  setup.create(join(dir, "@other"), [natural("other")])
  assert.throws(() => new AgentRuntime().open(dir), /one natural member/)
  const runtime = new AgentRuntime()
  const me = runtime.open(dir, "@me")
  assert.equal(me.address, "@me")
  assert.deepEqual(runtime.list().map(a => a.address), ["@me", "@other"])
  me.act({ function: "look", args: { target: "@other/stream[0]" } })
  assert.equal(last(me).metadata.failed, true)
  me.act({ function: "message", args: { to: "@other", message: "hello" } })
  assert.deepEqual(last(me).content, { error: "permission denied" })
  assert.throws(() => runtime.get("@root"))
})

test("a registered provider streams one thought, then the runtime handles raw calls and errors", async t => {
  const requests: ModelRequest[] = []
  const runtime = new AgentRuntime({
    providers: {
      async *test(request): AsyncGenerator<ModelOutput> {
        requests.push(request)
        if (requests.length !== 1) return
        yield { type: "thoughtDelta", text: "one" }
        yield { type: "thoughtDelta", text: " thought" }
        yield { type: "thoughtEnd" }
        yield { type: "call", name: "updatePointer", input: { name: "first", selection: [2] } }
        yield { type: "call", name: "unknown", input: {} }
        yield { type: "call", name: "updatePointer", input: { name: "stale", selection: [1] } }
      }
    }
  })
  t.after(() => runtime.stop())
  const agent = runtime.create(folder(t), [ai()])
  const drafts: string[] = []
  agent.watchThought(({ text }) => drafts.push(text))
  await runtime.idle()
  assert.equal(requests.length, 2)
  assert(requests[0]!.tools.some(t => t.name === "updatePointer" && t.inputSchema.type === "object"))
  assert.deepEqual(drafts, ["one", "one thought"])
  assert.deepEqual(requests[1]!.attention.map(e => e.type),
    ["observation", "action", "thought", "action", "observation", "observation"])
  assert.equal(agent.stream.read(2).content, "one thought")
  assert.equal(agent.metadata.pointers.first, 3)
  assert.equal(agent.stream.read(5).metadata.failed, true)
  assert.deepEqual(agent.stream.read(5).content, { error: "unknown model function" })
})

test("a passive result moves the draft to the new tail without splitting it", async t => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const runtime = new AgentRuntime({
    async *streamModel() {
      yield { type: "thoughtDelta", text: "early" }
      started.resolve()
      await release.promise
      yield { type: "thoughtDelta", text: " late" }
      yield { type: "thoughtEnd" }
    }
  })
  t.after(() => runtime.stop())
  const agent = runtime.create(folder(t), [ai()])
  const previews: [number, string][] = []
  agent.watchThought(draft => previews.push([draft.index, draft.text]))
  await started.promise
  agent.result("call", "@π/stream[0]", "passive", false, false)
  release.resolve()
  await runtime.idle()
  assert.deepEqual(previews, [[2, "early"], [3, "early"], [3, "early late"]])
  assert.equal(agent.stream.length, 5)
  assert.equal(agent.stream.read(2).content, "passive")
  assert.equal(agent.stream.read(3).content, "early late")
})

test("draft reads require both an active listener and current stream access", async t => {
  const rt = new AgentRuntime(silent)
  t.after(() => rt.stop())
  const reader = rt.create(folder(t), [natural()])
  const owner = rt.create(folder(t), [ai()])
  const event = owner.address + "/events/experience/end"
  owner.act({ function: "grant", args: { to: reader.address, permission: "listen", target: event } })
  const sub = reader.act({ function: "listen", args: { event } })
  assert(!rt.canPreview(reader, owner, sub))
  const grant = owner.act({ function: "grant", args: { to: reader.address, permission: "look", target: owner.address + "/stream" } })
  assert(rt.canPreview(reader, owner, sub))
  owner.act({ function: "revoke", args: { index: grant } })
  assert(!rt.canPreview(reader, owner, sub))
  reader.act({ function: "unlisten", args: { index: sub } })
  owner.act({ function: "grant", args: { to: reader.address, permission: "look", target: owner.address + "/stream" } })
  assert(!rt.canPreview(reader, owner, sub))
})

test("passive results never interrupt ongoing inference, including rejected and asynchronous actions", async t => {
  const started = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<void>()
  let calls = 0
  const runtime = new AgentRuntime({
    async *streamModel(_, signal) {
      calls++
      started.resolve(signal)
      await release.promise
      yield { type: "thoughtDelta", text: "finished" }
      yield { type: "thoughtEnd" }
    }
  })
  const agent = runtime.create(folder(t), [ai()])
  const signal = await started.promise
  agent.act({ function: "look", args: { target: "@π", reactToResult: false } })
  agent.act({ function: "updatePointer", args: { selection: [100], name: "invalid" }, reactToResult: false })
  assert.equal(last(agent).metadata.failed, true)
  agent.act({ function: "createTool", args: { id: "api", execute: "async () => { throw Error('offline') }", description: "", input: {}, output: {} } })
  agent.act({ function: "call", args: { tool: "@π/tools/api", input: null }, reactToResult: false })
  for (let i = 0; i < 500 && last(agent).metadata.function !== "call"; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(last(agent).metadata.failed, true)
  assert.match(JSON.stringify(last(agent).content), /offline/)
  assert(!signal.aborted)
  release.resolve()
  await runtime.idle()
  assert.equal(agent.stream.read(agent.stream.length - 2).content, "finished")
  assert.equal(calls, 1)
  agent.act({ function: "look", args: { target: "@π" } })
  await runtime.idle()
  assert.equal(calls, 2)
})

test("model attention updates cannot skip observations arriving after the input boundary", async t => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const requests: ModelRequest[] = []
  const rt = new AgentRuntime({
    async *streamModel(request): AsyncGenerator<ModelOutput> {
      requests.push(request)
      if (requests.length !== 1) return
      started.resolve()
      await release.promise
      yield { type: "thought", content: "new note" }
      yield { type: "action", action: { function: "updatePointer", args: { name: "note", selection: [6] } } }
      yield { type: "action", action: { function: "updateAttention", args: [1, [0, 1], "note", [2, null]] } }
      for (const args of [[2, [2, null]], [[0, 2], [2, null]], [[3, null]]]) {
        yield { type: "action", action: { function: "updateAttention", args, reactToResult: false } }
      }
      yield { type: "call", name: "updateAttention", input: { args: [[6, null]], reactToResult: false } }
    }
  })
  const dir = folder(t)
  const agent = rt.create(dir, [ai(), action({ function: "listen", args: { event: "@π/events/ready" } })])
  await started.promise
  assert.deepEqual(agent.stream.read(2).content, { function: "react", args: {} })
  // A concurrent non-model action still validates against the current length.
  const host = agent.act({ function: "updateAttention", args: [[3, null]] })
  assert.equal(agent.metadata.attention, host)
  rt.publish(agent, "ready", "during inference")
  await Promise.resolve()
  agent.result("call", "@π/stream[0]", "passive result", false, false)
  release.resolve()
  await rt.idle()
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0]!.attention.map(row => row.index), [0, 1])
  assert.equal(agent.metadata.attention, 8)
  assert.deepEqual(agent.stream.pointer("note"), [6])
  for (const index of [9, 11, 13, 15]) {
    assert.equal(agent.stream.read(index).metadata.rejected, true)
    assert.equal(agent.stream.read(index + 1).metadata.failed, true)
  }
  const input = requests[1]!.attention
  assert.deepEqual(input.slice(0, 5).map(row => row.index), [1, 0, 1, 6, 2])
  assert.deepEqual(input.slice(4), agent.resolve([[2, 17]]))
  assert.equal(input[6]!.content, "during inference")
  assert.equal(input[7]!.content, "passive result")
  assert.deepEqual(new AgentRuntime().open(dir).attention(), agent.attention())
})
