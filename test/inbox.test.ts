import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { setImmediate } from "node:timers/promises"
import { AgentRuntime, creation, type AgentProcess, type ModelOutput } from "../src/index.ts"

function folder(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), "rootnet-inbox-"))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}
const natural = (id: string) => creation({ type: "natural", id, model: null })
const artificial = (id: string) => creation({ type: "artificial", id, model: { provider: "test", name: "demo" } })
const last = (agent: AgentProcess) => agent.stream.read(agent.stream.length - 1)
const deliver = `(self) => {
  const draft = self.look({target: "@koopuluri/@inbox/stream[preparedMessage]", reactToResult: false})
  if (!draft || draft.metadata.redacted) return false
  const result = self.message({to: "@koopuluri", message: draft.content, reactToResult: false})
  if (result.delivered) self.point({name: "preparedMessage", index: null})
  return result.delivered
}`

test("one inbox reaction prepares a message, then the owner delivers synchronously through a tool", async t => {
  const dir = folder(t)
  let reactions = 0
  const runtime = new AgentRuntime({
    async *streamModel(request): AsyncGenerator<ModelOutput> {
      reactions++
      if (request.attention.at(-1)?.content !== "fixed both bugs") return
      yield { type: "thoughtDelta", text: "π fixed both bugs." }
      yield { type: "thoughtEnd" }
      yield { type: "action", action: { function: "point",
        args: { name: "preparedMessage", index: request.attention.at(-1)!.index + 1 } } }
      yield { type: "action", action: { function: "emit", args: { event: "ready", payload: { count: 1 } } } }
    }
  })
  const user = runtime.create(dir, [natural("koopuluri")])
  const pi = runtime.create(folder(t), [artificial("π")])
  user.act({ function: "create", args: [artificial("inbox")] })
  const inbox = runtime.get("@koopuluri/@inbox")
  const event = inbox.address + "/events/ready", tool = inbox.address + "/tools/deliver"
  inbox.act({ function: "createTool", args: { id: "deliver", execute: deliver } })
  inbox.act({ function: "grant", args: { to: user.address, permission: "listen", target: event } })
  user.act({ function: "listen", args: { event } })
  inbox.act({ function: "grant", args: { to: pi.address, permission: "message", target: inbox.address } })
  await runtime.idle()
  reactions = 0
  pi.act({ function: "message", args: { to: inbox.address, message: "fixed both bugs", reactToResult: false } })
  await runtime.idle()
  assert.equal(reactions, 1)
  assert.equal(last(pi).content, "delivered")
  assert.equal(last(user).metadata.source, event)
  assert.deepEqual(last(user).content, { count: 1 })
  const draft = inbox.metadata.pointers.preparedMessage!
  assert.equal(inbox.stream.read(draft).content, "π fixed both bugs.")

  const click = { function: "call", args: { tool, input: {}, reactToResult: false } } as const
  const before = inbox.stream.length
  user.act(click)
  assert.equal(last(user).metadata.failed, true)
  assert.equal(inbox.stream.length, before)
  inbox.act({ function: "grant", args: { to: user.address, permission: "call", target: tool } })
  // The caller can run the tool but the inbox still needs permission to message the caller.
  const denied = user.act(click)
  assert.equal(last(user).metadata.failed, true)
  assert.equal(last(inbox).metadata.failed, true)
  assert.equal(inbox.stream.read(inbox.stream.length - 2).metadata.source, "@koopuluri/stream[" + denied + "]")
  assert.equal(inbox.metadata.pointers.preparedMessage, draft)
  user.act({ function: "grant", args: { to: inbox.address, permission: "message", target: user.address } })

  const start = inbox.stream.length
  const call = user.act(click)
  assert.equal(user.stream.read(call + 1).content, "π fixed both bugs.")
  assert.equal(user.stream.read(call + 1).metadata.source, inbox.address + "/stream[" + (start + 2) + "]")
  assert.equal(user.stream.read(call + 2).content, true)
  assert.equal(inbox.metadata.pointers.preparedMessage, undefined)
  assert.equal(inbox.stream.length, start + 5)
  for (const offset of [0, 2, 4]) {
    assert.equal(inbox.stream.read(start + offset).metadata.source, "@koopuluri/stream[" + call + "]")
  }
  assert.deepEqual(inbox.stream.read(start + 1).content, { reference: inbox.address + "/stream[" + draft + "]" })
  assert.equal(inbox.stream.read(start + 3).content, "delivered")
  const second = user.act(click)
  assert.equal(user.stream.length, second + 2)
  assert.equal(last(user).content, false)
  await runtime.idle()
  assert.equal(reactions, 1)
  await runtime.stop()

  rmSync(join(dir, "@inbox/stream/metadata.json"))
  const restored = new AgentRuntime()
  const reopened = restored.open(dir)
  reopened.act(click)
  assert.equal(last(reopened).content, false)
  await restored.stop()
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
    },
    async callTool() { throw Error("offline") }
  })
  const agent = runtime.create(folder(t), [artificial("π")])
  const signal = await started.promise
  agent.act({ function: "look", args: { target: "@π", reactToResult: false } })
  agent.act({ function: "point", args: { index: 100, name: "invalid" }, reactToResult: false })
  assert.equal(last(agent).metadata.failed, true)
  agent.act({ function: "createTool", args: { id: "api", endpoint: "api", description: "", input: {}, output: {} } })
  agent.act({ function: "call", args: { tool: "@π/tools/api", input: null }, reactToResult: false })
  await setImmediate()
  assert.deepEqual(last(agent).content, { error: "offline" })
  assert(!signal.aborted)
  release.resolve()
  await runtime.idle()
  assert.equal(last(agent).content, "finished")
  assert.equal(calls, 1)
  agent.act({ function: "look", args: { target: "@π" } })
  await runtime.idle()
  assert.equal(calls, 2)
})

test("internal tools validate all branches on create, update and seed, and cannot call other tools", t => {
  const runtime = new AgentRuntime()
  const user = runtime.create(folder(t), [natural("a")])
  const valid = { id: "log", execute: "(self, input) => { self.emit({ event: 'log', payload: input }); return input.value }" }
  const index = user.act({ function: "createTool", args: valid })
  for (const execute of [
    "async (self) => {}", "(self) => { if (false) self.call({}) }",
    "(self) => { while (true) {} }", "(self) => self.runtime", "(self) => process.env",
    "(self, input) => input.constructor", "(self) => { return 1; } extra",
    "(self) => { " + "self.emit({event:'log', payload:null});".repeat(11) + " }"
  ]) {
    user.act({ function: "updateTool", args: { index, tool: { ...valid, execute } } })
    assert.equal(last(user).metadata.failed, true, execute)
    assert.deepEqual(user.metadata.tools, [index])
  }
  const invalid = { id: "invalid", execute: "(self) => self.grant({})" }
  user.act({ function: "createTool", args: invalid })
  assert.equal(last(user).metadata.failed, true)
  assert.throws(() => runtime.create(folder(t), [natural("b"), { type: "action",
    content: { function: "createTool", args: invalid }, metadata: { timestamp: new Date().toISOString() } }]),
    /unsupported callback/)
  const call = user.act({ function: "call", args: { tool: "@a/tools/log", input: { value: 42 } } })
  assert.equal(last(user).content, 42)
  assert.equal(user.stream.read(call + 1).metadata.source, "@a/stream[" + call + "]")
  assert.deepEqual(user.stream.read(call + 1).content, { function: "emit", args: { event: "log", payload: { value: 42 } } })
  user.act({ function: "updateTool", args: { index, tool: { ...valid, execute: "(self, input) => [input, input]" } } })
  user.act({ function: "call", args: { tool: "@a/tools/log", input: "x".repeat(40000) } })
  assert.equal(last(user).metadata.failed, true)
})

test("a call alone is invisible to its owner, and an explicit event can wake the owner", async t => {
  let reactions = 0
  const runtime = new AgentRuntime({ async *streamModel() { reactions++ } })
  const owner = runtime.create(folder(t), [artificial("owner")])
  const caller = runtime.create(folder(t), [natural("caller")])
  const tool = "@owner/tools/test"
  const index = owner.act({ function: "createTool", args: { id: "test", execute: "(self, input) => input" } })
  owner.act({ function: "grant", args: { permission: "call", target: tool, to: caller.address } })
  await runtime.idle()
  const length = owner.stream.length
  const call = { function: "call", args: { tool, input: "ready" }, reactToResult: false } as const
  caller.act(call)
  await runtime.idle()
  assert.equal(last(caller).content, "ready")
  assert.equal(owner.stream.length, length)
  assert.equal(reactions, 1)

  const execute = "(self, input) => { self.emit({event:'used', payload:input}) }"
  owner.act({ function: "updateTool", args: { index, tool: { id: "test", execute } } })
  caller.act(call)
  await runtime.idle()
  assert.equal(last(owner).type, "action")
  assert.equal(reactions, 1)
  owner.act({ function: "listen", args: { event: "@owner/events/used" } })
  caller.act(call)
  await runtime.idle()
  assert.equal(last(owner).content, "ready")
  assert.equal(last(owner).metadata.source, "@owner/events/used")
  assert.equal(reactions, 2)
})
