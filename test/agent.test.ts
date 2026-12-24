import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AgentRuntime, creation, type Action, type AgentProcess, type Experience,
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
const tool = { id: "computer", endpoint: "local", description: "a computer", input: {}, output: {} }

test("initial experiences project state without executing actions, then trigger one reaction", async t => {
  const requests: ModelRequest[] = []
  const rt = new AgentRuntime({
    async *streamModel(request) { requests.push(request) },
    async callTool() { assert.fail("replayed an action") }
  })
  const dir = folder(t)
  const agent = rt.create(dir, [
    ai(), { type: "thought", content: "remember this", metadata },
    action({ function: "createTool", args: tool }),
    action({ function: "call", args: { tool: "@π/tools/computer", input: {} } }),
    action({ function: "addConditioning", args: { experiences: [1, [1, 2]], reward: "felt good" } }),
    action({ function: "updateAttention", args: [1, [4, null]] }),
    action({ function: "updateModel", args: { provider: "test", name: "b" } })
  ])
  await rt.idle()
  assert.equal(requests.length, 1)
  const request = requests[0]!
  assert.match(request.system, /^i am @π/)
  assert.deepEqual(request.attention.map(e => e.index), [1, 4, 5, 6])
  assert.deepEqual(request.conditioning[0]?.experiences.map(e => e.index), [1, 2])
  assert.equal(request.model.name, "b")
  agent.act({ function: "updateAttention", args: [2] })
  await rt.idle()
  assert.equal(agent.stream.read(7).metadata.rejected, true)
  assert.equal(agent.stream.read(8).metadata.failed, true)
  const cache = join(dir, "stream", "metadata.json")
  const saved = readFileSync(cache, "utf8")
  agent.thought("multibyte 🐝")
  for (const stale of [saved, "garbage", null]) {
    if (stale === null) rmSync(cache)
    else writeFileSync(cache, stale)
    const replay = new AgentRuntime().open(dir)
    assert.deepEqual(replay.metadata, agent.metadata)
    assert.equal(last(replay).content, "multibyte 🐝")
    assert.equal(replay.metadata.attention, 5)
  }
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
          assert.equal(request.attention.length, 4)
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
  assert.equal(agent.stream.read(1).metadata.interrupted, true)
  assert.equal(agent.stream.read(2).content, "first")
  assert.equal(last(agent).content, "done")
  assert.deepEqual(agent.tools, [])
})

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
  me.act({ function: "create", args: [ai()] })
  const agent = runtime.get("@me/@π")
  me.act({ function: "listen", args: { event: agent.address + "/events/react/end" } })
  await runtime.idle()
  assert.equal(requests.length, 1)
  assert.equal(errors.length, 1)
  assert.equal(agent.stream.length, 3)
  assert.equal(agent.stream.read(1).metadata.interrupted, true)
  const failure = agent.stream.read(2)
  assert.equal(failure.metadata.function, "react")
  assert.equal(failure.metadata.failed, true)
  assert.deepEqual(failure.content, { error: "provider offline" })
  assert.deepEqual(last(me).content, { failed: true, interrupted: false, error: "provider offline" })

  agent.observe("continue")
  await runtime.idle()
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1]!.attention.slice(1).map(e => e.content),
    ["unfinished", { error: "provider offline" }, "continue"])
  assert.equal(agent.stream.length, 4)
})

test("credential-bearing provider diagnostics stay out of the stream", async t => {
  const runtime = new AgentRuntime({
    onError() {},
    async *streamModel() { throw Error("authorization: bearer example") }
  })
  t.after(() => runtime.stop())
  const agent = runtime.create(folder(t), [ai()])
  await runtime.idle()
  assert.deepEqual(last(agent).content, { error: "reaction failed (sensitive error details omitted)" })
})

test("a launched tool survives interruption, its current definition is resolved by pointer", async t => {
  const result = Promise.withResolvers<string>()
  const started = Promise.withResolvers<void>()
  const rt = new AgentRuntime({
    async *streamModel(request): AsyncGenerator<ModelOutput> {
      if (request.attention.length === 3) {
        yield { type: "action", action: { function: "call", args: { tool: "@π/tools/computer", input: null } } }
      }
    },
    async callTool(def) {
      assert.equal(def.endpoint, "remote")
      started.resolve()
      return result.promise
    }
  })
  const agent = rt.create(folder(t), [ai(), action({ function: "createTool", args: tool }),
    action({ function: "updateTool", args: { index: 1, tool: { ...tool, endpoint: "remote" } } })])
  await started.promise
  agent.observe("other input")
  result.resolve("ok")
  await rt.idle()
  assert.deepEqual(agent.metadata.tools, [2])
  assert.equal(last(agent).metadata.source, "@π/stream[3]")
  assert.equal(last(agent).content, "ok")
})

test("messages, stream references and grants have independent effects", async t => {
  const rt = new AgentRuntime(silent)
  const me = rt.create(folder(t), [natural()])
  me.act({ function: "create", args: [ai()] })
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
  assert.equal(JSON.stringify(last(pi)).includes("only once"), false)
  assert.match(JSON.stringify(pi.buildRequest()), /only once/)
  me.act({ function: "revoke", args: { index: grant } })
  assert.equal(JSON.stringify(pi.buildRequest()).includes("only once"), false)
  await rt.idle()
})

test("redirects preserve the original message, authorize each hop and replay without redelivery", async t => {
  const dir = folder(t)
  const rt = new AgentRuntime(silent)
  const me = rt.create(dir, [natural()])
  for (const id of ["π", "inbox", "other"]) me.act({ function: "create", args: [ai(id)] })
  const pi = rt.get("@me/@π"), inbox = rt.get("@me/@inbox"), other = rt.get("@me/@other")
  const allow = (owner: AgentProcess, from: AgentProcess) => owner.act({ function: "grant",
    args: { permission: "message", to: from.address, target: owner.address } })
  const send = (from: AgentProcess, to: AgentProcess) => from.act({ function: "message",
    args: { to: to.address, message: "hello" }, reactToResult: false })
  const route = (owner: AgentProcess, to: AgentProcess | null) =>
    owner.act({ function: "redirect", args: { to: to?.address ?? null } })

  route(me, inbox)
  assert.deepEqual(last(me).content, { error: "permission denied" })
  const grant = allow(inbox, me)
  route(me, inbox)
  assert.equal(rt.inspect(me, "@me/redirect"), inbox.address)
  send(pi, me)
  assert.equal(last(pi).metadata.failed, true)
  allow(me, pi)
  send(pi, inbox)
  assert.equal(last(pi).metadata.failed, true)
  const before = me.stream.length
  const sent = send(pi, me)
  assert.equal(me.stream.length, before)
  assert.equal(pi.stream.length, sent + 2)
  assert.equal(last(pi).content, "delivered")
  assert.equal(last(inbox).metadata.source, pi.address + "/stream[" + sent + "]")
  assert.equal(last(inbox).metadata.to, me.address)
  assert.equal(last(inbox).content, "hello")

  send(inbox, me)
  assert.equal(last(inbox).metadata.failed, true)
  allow(me, inbox)
  send(inbox, me)
  assert.equal(last(me).content, "hello")
  route(inbox, me)
  assert.deepEqual(last(inbox).content, { error: "redirect cycle" })
  allow(other, inbox)
  route(inbox, other)
  const count = inbox.stream.length
  const chained = send(pi, me)
  assert.equal(inbox.stream.length, count)
  assert.equal(last(other).metadata.to, me.address)
  assert.equal(last(other).metadata.source, pi.address + "/stream[" + chained + "]")
  allow(me, other)
  route(other, me)
  assert.deepEqual(last(other).content, { error: "redirect cycle" })
  me.act({ function: "retire", args: { target: other.address } })
  send(pi, me)
  assert.deepEqual(last(pi).content, { error: "recipient is retired" })
  route(inbox, null)
  inbox.act({ function: "revoke", args: { index: grant } })
  const length = me.stream.length
  send(pi, me)
  assert.deepEqual(last(pi).content, { error: "permission denied" })
  assert.equal(me.stream.length, length)
  allow(inbox, me)
  route(me, me)
  assert.equal(last(me).metadata.failed, true)
  await rt.stop()

  rmSync(join(dir, "stream/metadata.json"))
  const restored = new AgentRuntime(silent)
  const owner = restored.open(dir)
  const target = restored.get(inbox.address)
  assert.equal(target.stream.length, inbox.stream.length)
  assert.equal(target.metadata.redirect, null)
  send(restored.get(pi.address), owner)
  assert.equal(last(target).metadata.to, owner.address)
  route(owner, null)
  send(restored.get(pi.address), owner)
  assert.equal(last(owner).content, "hello")
  await restored.stop()
})

test("initial redirects require an authorized agent destination", async t => {
  const rt = new AgentRuntime(silent)
  const inbox = rt.create(folder(t), [natural("inbox")])
  const seed = (to: string) => [natural(), action({ function: "redirect", args: { to } })]
  assert.throws(() => rt.create(folder(t), seed("@inbox")), /permission denied/)
  assert.throws(() => rt.create(folder(t), seed("@inbox\/stream")), /agent address/)
  inbox.act({ function: "grant", args: { to: "@me", permission: "message", target: "@inbox" } })
  const me = rt.create(folder(t), seed("@inbox"))
  assert.equal(me.metadata.redirect, "@inbox")
  await rt.stop()
})

test("revocation cancels pending event delivery and records why", async t => {
  const rt = new AgentRuntime()
  const reader = rt.create(folder(t), [natural()])
  const source = rt.create(folder(t), [natural("news")])
  const event = "@news/events/ready"
  const grant = source.act({ function: "grant", args: { permission: "listen", target: event, to: "@me" } })
  const memory = reader.thought("read this")
  const sub = reader.act({ function: "listen", args: { event, experience: memory } })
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
  root.act({ function: "create", args: [ai()] })
  const pi = rt.get("@me/@π")
  pi.act({ function: "create", args: [ai("child")] })
  pi.act({ function: "createTool", args: tool })
  pi.act({ function: "grant", args: { permission: "call", target: "@me/@π/tools/computer", to: "@me" } })
  root.act({ function: "retire", args: { target: pi.address } })
  assert.throws(() => pi.observe("no"), /retired/)
  root.act({ function: "call", args: { tool: "@me/@π/tools/computer", input: 1 } })
  assert.match(JSON.stringify(last(root).content), /retired/)
  await rt.idle()
  const next = new AgentRuntime(silent)
  const reopened = next.open(dir)
  assert.equal(next.get(pi.address).active, false)
  assert.equal(next.get("@me/@π/@child").active, true)
  reopened.act({ function: "activate", args: { target: pi.address } })
  assert.equal(next.get(pi.address).active, true)
  await next.idle()
})

test("content corrections and redactions preserve line numbers and audit actions", t => {
  const dir = folder(t)
  const agent = new AgentRuntime().create(dir, [natural()])
  const index = agent.thought("sensitive")
  agent.thought("keep")
  agent.act({ function: "editExperience", args: { index, content: "updated" } })
  assert.equal(agent.stream.read(index).content, "updated")
  agent.act({ function: "redactExperience", args: { index } })
  assert.equal(agent.stream.read(index).content, "")
  assert.equal(agent.stream.read(2).content, "keep")
  assert.equal(agent.stream.length, 5)
  assert.doesNotMatch(readFileSync(join(dir, "stream", "lines.jsonl"), "utf8"), /sensitive|updated/)
})

test("a profile grant reveals the agent shape without exposing stream contents or tool definitions", async t => {
  const rt = new AgentRuntime(silent)
  const reader = rt.create(folder(t), [natural()])
  const owner = rt.create(folder(t), [natural("other")])
  owner.act({ function: "create", args: [ai()] })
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
  me.act({ function: "create", args: [ai()] })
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
  me.act({ function: "create", args: [ai(), fake] })
  assert.equal(last(me).metadata.failed, true)
  assert.deepEqual(me.metadata.subagents, [])
  assert.throws(() => rt.get("@me/@π"))
})

test("a failed lifecycle action cannot retire the caller, even on replay", async t => {
  const rt = new AgentRuntime(silent)
  const dir = folder(t)
  const me = rt.create(dir, [natural()])
  me.act({ function: "create", args: [ai()] })
  const pi = rt.get("@me/@π")
  pi.act({ function: "retire", args: { target: "@me" } })
  assert.equal(last(pi).metadata.failed, true)
  await rt.idle()
  rmSync(join(dir, "@π", "stream", "metadata.json"))
  const next = new AgentRuntime(silent)
  next.open(dir)
  assert(next.get("@me/@π").active)
})

test("creation is zero, the first thought is one, and both survive reconstruction", t => {
  const dir = folder(t)
  const me = new AgentRuntime().create(dir, [natural()])
  assert.equal(me.metadata.creation, 0)
  assert.equal(me.thought("first"), 1)
  assert.equal(me.thought("second"), 2)
  me.act({ function: "editExperience", args: { index: 1, content: "new first" } })
  me.act({ function: "redactExperience", args: { index: 0 } })
  assert.equal(last(me).metadata.failed, true)
  rmSync(join(dir, "stream/metadata.json"))
  const restored = new AgentRuntime().open(dir)
  assert.equal(restored.stream.read(0).metadata.function, "create")
  assert.equal(restored.stream.read(1).content, "new first")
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
        yield { type: "call", name: "point", input: { name: "first", index: 1 } }
        yield { type: "call", name: "unknown", input: {} }
        yield { type: "call", name: "point", input: { name: "stale", index: 1 } }
      }
    }
  })
  t.after(() => runtime.stop())
  const agent = runtime.create(folder(t), [ai()])
  const drafts: string[] = []
  agent.watchThought(({ text }) => drafts.push(text))
  await runtime.idle()
  assert.equal(requests.length, 2)
  assert(requests[0]!.tools.some(t => t.name === "point" && t.inputSchema.type === "object"))
  assert.deepEqual(drafts, ["one", "one thought"])
  assert.deepEqual(requests[1]!.attention.map(e => e.type), ["observation", "thought", "action", "observation"])
  assert.equal(agent.stream.read(1).content, "one thought")
  assert.equal(agent.metadata.pointers.first, 1)
  assert.equal(last(agent).metadata.failed, true)
  assert.deepEqual(last(agent).content, { error: "unknown model function" })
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
  assert.deepEqual(previews, [[1, "early"], [2, "early"], [2, "early late"]])
  assert.equal(agent.stream.length, 3)
  assert.equal(agent.stream.read(1).content, "passive")
  assert.equal(last(agent).content, "early late")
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
