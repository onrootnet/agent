import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { AgentRuntime, creation, type AgentProcess, type Grant } from "../src/index.ts"

const ai = (id: string) => creation({ type: "artificial", id, model: null })
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rootnet-delegation-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const rt = new AgentRuntime()
  const owner = rt.create(dir, [creation({ type: "natural", id: "me", model: null })])
  function child(parent: AgentProcess, id: string) {
    parent.act({ function: "createSubagent", args: [ai(id)] })
    return rt.get(parent.address + "/@" + id)
  }
  const a = child(owner, "a"), b = child(a, "b"), c = child(b, "c")
  return { dir, rt, owner, a, b, c, child }
}
function grant(from: AgentProcess, to: AgentProcess, permission: Grant["permission"], target: string) {
  const index = from.act({ function: "grant", args: { to: to.address, permission, target } })
  assert(from.metadata.authority.includes(index))
  return index
}
const revoke = (agent: AgentProcess, index: number) => agent.act({ function: "revoke", args: { index } })
const last = (agent: AgentProcess) => agent.stream.read(agent.stream.length - 1)

test("delegation requires current access, an explicit grant and a strict descendant", t => {
  const { rt, owner, a, b, c, child } = fixture(t)
  const sibling = child(owner, "ab")
  const target = "@me/stream[0]"
  function denied(to: string, resource = target) {
    const index = a.act({ function: "grant", args: { to, permission: "look", target: resource } })
    assert.equal(a.stream.read(index).metadata.rejected, true)
  }
  denied(b.address)
  grant(owner, a, "look", target)
  for (const to of [owner.address, a.address, sibling.address, b.address + "/stream", "@other"]) denied(to)
  for (const resource of ["@me", "@me/stream", "@me/stream[1]", "@me/stream[0-1]"]) denied(b.address, resource)
  assert.deepEqual(a.grants, [])
  assert.throws(() => rt.inspect(b, target), /permission denied/)
  grant(a, c, "look", target)
  assert.deepEqual(rt.inspect(c, target), owner.resolve([0]))
  assert.throws(() => rt.inspect(b, target), /permission denied/)
  assert.throws(() => rt.inspect(c, "@me/stream[-1]"), /permission denied/)
})

test("whole-stream look covers every look on the owner, not other agents or permissions", t => {
  const { rt, owner, a, child } = fixture(t)
  const other = child(owner, "other")
  owner.act({ function: "updatePointer", args: { name: "start", selection: [0] } })
  owner.act({ function: "createTool", args: { id: "check", execute: "async (self, input) => input", description: "check", input: {}, output: {} } })
  grant(owner, a, "look", "@me/stream")
  for (const suffix of ["", "/stream", "/stream[0]", "/attention", "/pointers/start", "/authority", "/tools",
    "/tools/check", "/subagents", "/subscriptions"]) {
    const target = owner.address + suffix
    assert.deepEqual(rt.inspect(a, target), rt.inspect(owner, target), target)
  }
  for (const target of [other.address, other.address + "/stream", other.address + "/subscriptions"]) {
    assert.throws(() => rt.inspect(a, target), /permission denied/)
  }
  for (const index of [
    a.act({ function: "listen", args: { event: "@me/events/ready" } }),
    a.act({ function: "message", args: { to: "@me", message: "hello" } }),
    a.act({ function: "call", args: { tool: "@me/tools/check", input: {} } })
  ]) assert.equal(a.stream.read(index).metadata.rejected, true)
})

test("delegated whole-stream look and exact grants retain distinct scopes across revocation", t => {
  const { rt, owner, a, b, c } = fixture(t)
  const stream = "@me/stream", target = "@me/subscriptions"
  const upstream = grant(owner, a, "look", stream)
  grant(a, b, "look", stream)
  grant(b, c, "look", target)
  assert.deepEqual(rt.inspect(b, "@me"), rt.inspect(owner, "@me"))
  assert.deepEqual(rt.inspect(c, target), owner.subscriptions)
  assert.throws(() => rt.inspect(c, "@me"), /permission denied/)
  assert.throws(() => rt.inspect(c, stream), /permission denied/)
  grant(owner, a, "look", target)
  revoke(owner, upstream)
  assert.deepEqual(rt.inspect(a, target), owner.subscriptions)
  for (const reader of [b, c]) assert.throws(() => rt.inspect(reader, target), /permission denied/)
  grant(a, b, "look", target)
  assert.deepEqual(rt.inspect(c, target), owner.subscriptions)
  assert.throws(() => rt.inspect(b, "@me"), /permission denied/)
  grant(owner, a, "look", stream)
  assert.deepEqual(rt.inspect(b, "@me"), rt.inspect(owner, "@me"))
})

test("a snapshot belongs to its observer without transferring authority on the source", t => {
  const { owner, a, child, rt } = fixture(t)
  const other = child(owner, "other")
  const target = other.address + "/stream[" + other.thought("confidential") + "]"
  const saved = owner.act({ function: "look", args: { target } }) + 1
  const access = grant(owner, a, "look", "@me/stream")
  const selection = `@me/stream[${saved}]`
  const copy = a.act({ function: "look", args: { target: selection } }) + 1
  const snapshot = owner.resolve([saved])
  assert.deepEqual(a.stream.read(copy).content, snapshot)
  assert.match(JSON.stringify(snapshot), /confidential/)
  assert.deepEqual(rt.inspect(a, `@me/stream[${saved}]`), owner.resolve([saved]))
  assert.throws(() => rt.inspect(a, target), /permission denied/)
  revoke(owner, access)
  assert.throws(() => rt.inspect(a, selection), /permission denied/)
  assert.deepEqual(a.resolve([copy])[0]!.content, snapshot)
})

test("multi-hop grants govern fresh looks but not saved observations across replay", t => {
  const { dir, owner, a, b, c } = fixture(t)
  const stream = "@me/stream", target = stream + "[0]"
  const upstream = grant(owner, a, "look", stream)
  const middle = grant(a, b, "look", stream)
  grant(b, c, "look", target)
  const saved = c.act({ function: "look", args: { target } }) + 1
  const snapshot = owner.resolve([0])
  assert.deepEqual(c.stream.read(saved).content, snapshot)
  revoke(owner, upstream)
  assert.deepEqual(c.resolve([saved])[0]!.content, snapshot)
  const rt = new AgentRuntime()
  const root = rt.open(dir), leaf = rt.get(c.address)
  assert.deepEqual(rt.get(b.address).grants, b.grants)
  assert.deepEqual(leaf.resolve([saved])[0]!.content, snapshot)
  assert.throws(() => rt.inspect(leaf, target), /permission denied/)
  // A single index cannot reactivate a delegation of the entire stream.
  grant(root, rt.get(a.address), "look", target)
  assert.throws(() => rt.inspect(leaf, target), /permission denied/)
  grant(root, rt.get(a.address), "look", stream)
  assert.deepEqual(rt.inspect(leaf, target), snapshot)
  assert.throws(() => rt.inspect(leaf, stream), /permission denied/)
  revoke(rt.get(a.address), middle)
  assert.throws(() => rt.inspect(leaf, target), /permission denied/)
  grant(root, rt.get(b.address), "look", target)
  assert.deepEqual(rt.inspect(leaf, target), snapshot)
})

test("ancestors can message descendants without grants, even after revocation", t => {
  const { owner, b, c } = fixture(t)
  for (const from of [b, owner]) {
    const send = () => from.act({ function: "message", args: { to: c.address, message: "hello" } })
    const first = send()
    assert.equal(last(c).metadata.source, `${from.address}/stream[${first}]`)
    revoke(c, grant(c, from, "message", c.address))
    const again = send()
    assert.equal(last(c).metadata.source, `${from.address}/stream[${again}]`)
  }
})

test("implicit look, listen and message can be delegated across descendant branches, not call", async t => {
  const { owner, a, b, c, child, rt } = fixture(t)
  const other = child(a, "other")
  const event = other.address + "/events/ready", target = other.address + "/tools/check"
  other.act({ function: "createTool", args: { id: "check", execute: "async (self, input) => input", description: "check", input: {}, output: {} } })
  grant(a, b, "look", other.address)
  assert.deepEqual(rt.inspect(b, other.address), rt.inspect(other, other.address))
  grant(a, b, "listen", event)
  b.act({ function: "listen", args: { event } })
  other.act({ function: "emit", args: { event: "ready", payload: 42 } })
  await rt.idle()
  assert.equal(last(b).content, 42)
  const message = { function: "message", args: { to: other.address, message: "ok" } }
  c.act(message)
  assert.deepEqual(last(c).content, { error: "permission denied" })
  const access = grant(a, c, "message", other.address)
  c.act(message)
  assert.equal(last(other).content, "ok")
  revoke(a, access)
  c.act(message)
  assert.deepEqual(last(c).content, { error: "permission denied" })
  const i = a.act({ function: "grant", args: { to: c.address, permission: "call", target } })
  assert.equal(a.stream.read(i).metadata.rejected, true)
  grant(other, owner, "call", target)
  grant(owner, a, "call", target)
  grant(a, c, "call", target)
  c.act({ function: "call", args: { tool: target, input: 1 } })
  await rt.idle()
  assert.equal(last(c).content, 1)
})

test("intermediary revocation removes subscriptions only when the last path is lost", async t => {
  const { rt, owner, a, b, c } = fixture(t)
  const event = "@me/events/ready"
  const upstream = grant(owner, a, "listen", event)
  const middle = grant(a, b, "listen", event)
  grant(b, c, "listen", event)
  const direct = grant(owner, c, "listen", event)
  const sub = c.act({ function: "listen", args: { event } })
  revoke(owner, direct)
  assert.deepEqual(c.metadata.subscriptions, [sub])
  owner.act({ function: "emit", args: { event: "ready", payload: "pending" } })
  const source = revoke(a, middle)
  assert.deepEqual(c.subscriptions, [])
  grant(a, b, "listen", event)
  await rt.idle()
  assert.deepEqual(c.subscriptions, [])
  assert.equal(last(c).metadata.source, a.address + "/stream[" + source + "]")
  assert.equal(last(c).metadata.subscription, sub)
  const again = c.act({ function: "listen", args: { event } })
  revoke(owner, upstream)
  assert.equal(last(c).metadata.subscription, again)
  assert.deepEqual(c.subscriptions, [])
})

test("a seed delegates only the new agent's current rights, including grants to future addresses", t => {
  const { rt, owner, dir, child } = fixture(t)
  const target = "@me/stream[0]", to = "@me/@seed/@leaf"
  const seed = [ai("seed"), { type: "action", content: { function: "grant", args: { permission: "look", target, to } },
    metadata: { timestamp: new Date().toISOString() } }]
  owner.act({ function: "createSubagent", args: seed })
  assert.equal(last(owner).metadata.failed, true)
  assert.throws(() => rt.get("@me/@seed"))
  owner.act({ function: "grant", args: { to: "@me/@seed", permission: "look", target } })
  owner.act({ function: "createSubagent", args: seed })
  const leaf = child(rt.get("@me/@seed"), "leaf")
  assert.deepEqual(rt.inspect(leaf, target), owner.resolve([0]))
  const next = new AgentRuntime()
  next.open(dir)
  assert.deepEqual(next.inspect(next.get(to), target), owner.resolve([0]))
})
