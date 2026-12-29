import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AgentRuntime, actionSchema, creation, type AgentProcess } from "../src/index.ts"

const ai = (id: string) => creation({ type: "artificial", id, model: null })
const last = (agent: AgentProcess) => agent.stream.read(agent.stream.length - 1)
function allow(from: AgentProcess, to: AgentProcess) {
  return to.act({ function: "grant", args: { permission: "message", target: to.address, to: from.address } })
}
function redirect(agent: AgentProcess, to: AgentProcess | null, except?: string[]) {
  return agent.act({ function: "redirectMessages", args: { to: to?.address ?? null, except } })
}
function send(from: AgentProcess, to: AgentProcess) {
  return from.act({ function: "message", args: { to: to.address, message: "hello" } })
}
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rootnet-messages-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const rt = new AgentRuntime()
  const me = rt.create(dir, [creation({ type: "natural", id: "me", model: null })])
  function child(id: string) {
    me.act({ function: "createSubagent", args: [ai(id)] })
    return rt.get("@me/@" + id)
  }
  const a = child("a"), b = child("b"), c = child("c")
  allow(me, a)
  allow(a, b)
  const grant = allow(b, c)
  return { dir, rt, me, a, b, c, grant }
}

test("only the final recipient gets the message, with the original source and ordered route", t => {
  const { me, a, b, c } = fixture(t)
  redirect(a, b)
  redirect(b, c, [a.address])
  const lengths = [a.stream.length, b.stream.length, c.stream.length]
  const index = send(me, a)
  const source = `@me/stream[${index}]`
  assert.equal(me.stream.length, index + 2)
  assert.equal(last(me).content, "delivered")
  assert.equal(last(me).metadata.source, source)
  assert.equal(a.stream.length, lengths[0])
  assert.equal(b.stream.length, lengths[1])
  assert.equal(c.stream.length, lengths[2]! + 1)
  assert.partialDeepStrictEqual(last(c), { type: "observation", content: "hello",
    metadata: { function: "message", source, to: a.address, via: [a.address, b.address] } })

  redirect(b, c, [me.address])
  send(me, a)
  assert.deepEqual(last(b).metadata.via, [a.address])
  redirect(a, b, [me.address])
  send(me, a)
  assert.equal(last(a).content, "hello")
  assert.equal("via" in last(a).metadata, false)
})

test("the original sender can be the final recipient without a cycle", t => {
  const { me, a } = fixture(t)
  allow(a, me)
  redirect(a, me)
  const index = send(me, a)
  assert.equal(me.stream.length, index + 3)
  assert.partialDeepStrictEqual(me.stream.read(index + 1), { content: "hello",
    metadata: { source: `@me/stream[${index}]`, to: a.address, via: [a.address] } })
  assert.equal(last(me).content, "delivered")
})

test("redirects replace or clear the whole configuration and require look access to inspect", t => {
  const { dir, rt, me, a, b, c } = fixture(t)
  const target = a.address + "/messageRedirect"
  assert.equal(rt.inspect(me, target), null)
  assert.throws(() => rt.inspect(b, target), /permission denied/)
  a.act({ function: "grant", args: { to: b.address, permission: "look", target } })
  redirect(a, b, ["@future"])
  b.act({ function: "look", args: { target } })
  assert.deepEqual(last(b).content, { to: b.address, except: ["@future"] })
  allow(a, c)
  redirect(a, c)
  assert.deepEqual(rt.inspect(b, target), { to: c.address, except: [] })
  redirect(a, null, [me.address])
  assert.equal(rt.inspect(b, target), null)
  send(me, a)
  assert.equal(last(a).content, "hello")
  assert.equal("via" in last(a).metadata, false)
  const replay = new AgentRuntime()
  assert.equal(replay.inspect(replay.open(dir), target), null)
})

test("configuration rejects cycles even with exceptions; delivery also detects replayed cycles", t => {
  const { dir, a, b, c } = fixture(t)
  allow(c, a)
  redirect(a, b, [c.address])
  redirect(b, c)
  for (const to of [a, c]) {
    const index = redirect(c, to, [a.address])
    assert.equal(c.stream.read(index).metadata.rejected, true)
    assert.deepEqual(last(c).content, { error: "message redirect cycle" })
  }
  assert.equal(c.messageRedirect, null)
  const row = { type: "action", content: { function: "redirectMessages", args: { to: a.address } },
    metadata: { timestamp: new Date().toISOString() } }
  appendFileSync(join(c.stream.directory, "stream", "lines.jsonl"), JSON.stringify(row) + "\n")
  const next = new AgentRuntime()
  const sender = next.open(dir)
  send(sender, next.get(a.address))
  assert.deepEqual(last(sender).content, { error: "message redirect cycle" })
  assert.equal(next.get(a.address).stream.length, a.stream.length)
})

test("every hop requires current message permission and an active destination, with no fallback", t => {
  const { me, a, b, c, grant } = fixture(t)
  redirect(a, b)
  redirect(b, c, [a.address])
  function blocked(error: string) {
    const lengths = [a, b, c].map(agent => agent.stream.length)
    const index = send(me, a)
    assert.equal(me.stream.read(index).metadata.rejected, true)
    assert.deepEqual(last(me).content, { error })
    assert.deepEqual([a, b, c].map(agent => agent.stream.length), lengths)
    const update = redirect(a, b, [me.address])
    assert.equal(a.stream.read(update).metadata.rejected, true)
    assert.deepEqual(last(a).content, { error })
    assert.deepEqual(a.messageRedirect, { to: b.address, except: [] })
  }
  c.act({ function: "revoke", args: { index: grant } })
  blocked("permission denied")
  allow(b, c)
  for (const target of [c.address, b.address]) {
    me.act({ function: "retireSubagent", args: { target } })
    blocked("recipient is retired")
    me.act({ function: "activateSubagent", args: { target } })
  }
  send(me, a)
  assert.equal(last(c).content, "hello")
  const length = c.stream.length
  send(b, a)
  assert.deepEqual(last(b).content, { error: "permission denied" })
  assert.equal(c.stream.length, length)
  me.act({ function: "retireSubagent", args: { target: a.address } })
  send(me, a)
  assert.deepEqual(last(me).content, { error: "recipient is retired" })
  assert.equal(c.stream.length, length)
})

test("exceptions stop delivery before a broken link without exempting it from configuration checks", t => {
  const { me, a, b, c, grant } = fixture(t)
  redirect(b, c, [me.address])
  redirect(a, b)
  c.act({ function: "revoke", args: { index: grant } })
  send(me, a)
  assert.equal(last(b).content, "hello")
  assert.deepEqual(last(b).metadata.via, [a.address])
  redirect(me, a)
  assert.deepEqual(last(me).content, { error: "permission denied" })
})

test("seed redirects validate before creation and replay without rechecking grants or sending messages", t => {
  const { dir, rt, me, a } = fixture(t)
  const address = "@me/@seed"
  const metadata = { timestamp: new Date().toISOString() }
  const row = (to: string | null) => ({ type: "action", content: { function: "redirectMessages", args: { to } }, metadata })
  function seed(...rows: unknown[]) {
    return me.act({ function: "createSubagent", args: [ai("seed"), ...rows] })
  }
  for (const to of [address, a.address, "@unknown"]) {
    const index = seed(row(to), row(null))
    assert.equal(me.stream.read(index).metadata.rejected, true)
    assert.throws(() => rt.get(address))
  }
  const grant = a.act({ function: "grant", args: { permission: "message", to: address, target: a.address } })
  seed(row(a.address), { ...row(null), metadata: { ...metadata, rejected: true } })
  const child = rt.get(address)
  allow(me, child)
  send(me, child)
  const delivered = last(a)
  assert.deepEqual(delivered.metadata.via, [address])
  a.act({ function: "revoke", args: { index: grant } })
  const old = { type: "action", content: { function: "redirect", args: { to: null } }, metadata }
  assert.equal(actionSchema.safeParse(old.content).success, false)
  appendFileSync(join(child.stream.directory, "stream", "lines.jsonl"), JSON.stringify(old) + "\n")
  const next = new AgentRuntime()
  const sender = next.open(dir), restored = next.get(address)
  assert.deepEqual(last(restored), old)
  assert.deepEqual(restored.messageRedirect, { to: a.address, except: [] })
  const recipient = next.get(a.address)
  assert.equal(recipient.stream.length, a.stream.length)
  assert.deepEqual(recipient.stream.read(a.stream.length - 2), delivered)
  send(sender, restored)
  assert.deepEqual(last(sender).content, { error: "permission denied" })
  allow(restored, recipient)
  send(sender, restored)
  assert.deepEqual(last(recipient).metadata.via, [address])
})

test("redirect destinations and exceptions must be agent addresses", () => {
  for (const args of [{ to: "@me/tools" }, { to: "@me", except: ["@me/stream"] }, { except: [] }]) {
    assert.equal(actionSchema.safeParse({ function: "redirectMessages", args }).success, false)
  }
})
