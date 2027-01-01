import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AgentRuntime, actionSchema, creation, type AgentProcess } from "../src/index.ts"

const tool = { id: "echo", description: "", input: {}, output: {}, execute: "async (self, input) => input" }
const target = "@owner/tools/echo"
const last = (a: AgentProcess) => a.stream.read(a.stream.length - 1)
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rootnet-tools-"))
  const rt = new AgentRuntime()
  t.after(async () => { await rt.stop(); rmSync(dir, { recursive: true, force: true }) })
  const owner = rt.create(dir, [creation({ type: "natural", id: "owner", model: null })])
  owner.act({ function: "createSubagent", args: [creation({ type: "artificial", id: "child", model: null })] })
  const child = rt.get("@owner/@child")
  const grant = owner.act({ function: "grant", args: { permission: "call", target, to: child.address } })
  const call = async () => {
    const index = child.act({ function: "call", args: { tool: target, input: 12 } })
    await rt.idle()
    return child.address + "/stream[" + index + "]"
  }
  return { dir, rt, owner, child, grant, call }
}

test("historical endpoints, callbacks and index-based edits remain readable but inert", t => {
  const { dir } = fixture(t)
  const file = join(dir, "stream/lines.jsonl")
  const old = { id: tool.id, description: "", input: {}, output: {}, endpoint: "rootnet:echo" }
  const rows = [
    { function: "createTool", args: old },
    { function: "updateTool", args: { index: 3, tool: old } },
    { function: "deleteTool", args: { index: 4 } },
    { function: "createTool", args: { ...tool, execute: "(self, input) => input" } },
    { function: "createTool", args: old }
  ]
  for (const content of rows) {
    assert(!actionSchema.safeParse(content).success)
    appendFileSync(file, JSON.stringify({ type: "action", content, metadata: { timestamp: new Date().toISOString() } }) + "\n")
  }
  // A legacy async attempt could be recorded as rejected without schemas.
  appendFileSync(file, JSON.stringify({ type: "action",
    content: { function: "createTool", args: { id: tool.id, execute: tool.execute } },
    metadata: { timestamp: new Date().toISOString(), rejected: true } }) + "\n")
  const before = readFileSync(file)
  const replay = new AgentRuntime().open(dir)
  assert.deepEqual(replay.tools, [])
  assert.deepEqual(replay.stream.read(3).content, rows[0])
  assert.deepEqual(readFileSync(file), before)
  replay.act({ function: "createTool", args: tool })
  assert.equal(new AgentRuntime().open(dir).tools[0]?.execute, tool.execute)
})

test("tools are created, replaced and removed by id; replay keeps only current definitions", t => {
  const { dir, owner } = fixture(t)
  const args = { ...tool, id: "__proto__" }
  const act = (fn: string) => owner.act({ function: fn, args: fn === "deleteTool" ? { id: args.id } : args })
  for (const fn of ["updateTool", "deleteTool"]) assert(owner.stream.read(act(fn)).metadata.rejected)
  act("createTool")
  assert(owner.stream.read(act("createTool")).metadata.rejected)
  args.execute = "async () => 42"
  const index = act("updateTool")
  assert.deepEqual(new AgentRuntime().open(dir).tools, [{ index, ...args }])
  act("deleteTool")
  assert.deepEqual(new AgentRuntime().open(dir).tools, [])
})

test("cross-owner calls record only the outer pair and explicitly delivered messages and events", async t => {
  const { dir, rt, owner, child, call } = fixture(t)
  function sibling(id: string) {
    owner.act({ function: "createSubagent", args: [creation({ type: "artificial", id, model: null })] })
    return rt.get("@owner/@" + id)
  }
  const inner = sibling("inner"), relay = sibling("relay")
  const name = inner.address + "/tools/echo", event = inner.address + "/events/ready"
  inner.act({ function: "grant", args: { permission: "call", target: name, to: owner.address } })
  relay.act({ function: "grant", args: { permission: "message", target: relay.address, to: inner.address } })
  owner.act({ function: "grant", args: { permission: "message", target: owner.address, to: relay.address } })
  relay.act({ function: "redirectMessages", args: { to: owner.address, except: [child.address, owner.address] } })
  owner.act({ function: "listen", args: { event, revisitExperienceAt: 0 } })
  for (const boundary of ["@owner/events/call/start", inner.address + "/events/look/end",
    inner.address + "/events/message/start", inner.address + "/events/emit/end"]) {
    owner.act({ function: "listen", args: { event: boundary } })
  }
  inner.act({ function: "createTool", args: { ...tool, execute: `async (self, input) => {
    const [row] = await self.look({target: '${inner.address}/stream[-1]'})
    const emitted = await self.emit({event:'ready', payload:input})
    const receipt = await self.message({to:'${relay.address}', message:'done'})
    return {value:row.content, emitted, receipt}
  }` } })
  inner.thought("inner data")
  owner.act({ function: "createTool", args: { ...tool, execute: `async (self, input) =>
    self.call({tool:'${name}', input})` } })
  assert.throws(() => rt.inspect(child, inner.address + '/stream'), /permission denied/)
  const first = child.stream.length, deliveries = owner.stream.length
  const sender = inner.stream.length, route = relay.stream.length
  const source = await call()
  assert.equal(child.stream.length, first + 2)
  assert.equal(child.stream.action(first, "call").args.tool, target)
  assert.deepEqual(last(child).content, { value: "inner data", emitted: null, receipt: "delivered" })
  assert.equal(last(child).metadata.source, source)
  assert.equal(inner.stream.length, sender)
  assert.equal(relay.stream.length, route)
  assert.equal(owner.stream.length, deliveries + 2)
  assert.partialDeepStrictEqual(owner.stream.read(deliveries), { type: "observation", content: 12,
    metadata: { function: "emit", event, source, revisit: 0 } })
  assert.partialDeepStrictEqual(last(owner), { type: "observation", content: "done",
    metadata: { function: "message", from: inner.address, source, to: relay.address, via: [relay.address] } })
  const restored = new AgentRuntime().open(dir)
  assert.deepEqual(restored.resolve([[deliveries, null]]), owner.resolve([[deliveries, null]]))
})

test("denied and malformed requests reject privately even if the caller has access", async t => {
  const { owner, child, rt } = fixture(t)
  const name = child.address + "/tools/echo"
  child.act({ function: "createTool", args: { ...tool, execute: `async self => {
    const errors = []
    try { await self.look({target:'@owner/stream', reactToResult:true}) }
    catch (error) { errors.push(error.message) }
    try { await self.message({to:'@owner', message:'no'}) }
    catch (error) { errors.push(error.message) }
    try { await self.emit({event:'bad/name', payload:0}) }
    catch (error) { errors.push(error.message) }
    return errors
  }` } })
  child.act({ function: "grant", args: { permission: "call", target: name, to: owner.address } })
  const index = child.stream.length
  const start = owner.act({ function: "call", args: { tool: name, input: {} } })
  await rt.idle()
  assert.equal(owner.stream.length, start + 2)
  assert.deepEqual(last(owner).content, ["permission denied", "permission denied", "invalid tool action"])
  assert.equal(last(owner).metadata.failed, undefined)
  assert.equal(child.stream.length, index)
})

test("nested throws and invalid output can be caught or propagate as one call failure", async t => {
  const { owner, child, call } = fixture(t)
  owner.act({ function: "createTool", args: { ...tool, id: "inner", output: { type: "integer" },
    execute: `async (_, input) => { if (input) throw Error('nested failure'); return 'wrong' }` } })
  for (const [i, [body, expected]] of [
    ["try { await run(true) } catch { return 7 }", 7],
    ["try { await run(false) } catch { return 8 }", 8],
    ["return run(true)", "nested failure"],
    ["return run(false)", "invalid tool output"],
    ["try { await run(true) } catch { return 'wrong' }", "invalid tool output"]
  ].entries()) {
    owner.act({ function: i ? "updateTool" : "createTool", args: { ...tool, output: { type: "integer" },
      execute: `async self => {
        const run = input => self.call({tool:'@owner/tools/inner', input})
        ${body}
      }` } })
    const first = child.stream.length, before = owner.stream.length
    const source = await call()
    assert.equal(owner.stream.length, before)
    assert.equal(child.stream.length, first + 2)
    const result = last(child)
    assert.equal(result.metadata.source, source)
    assert.equal(result.metadata.function, "call")
    const failed = typeof expected === "string"
    assert.equal(result.metadata.failed, failed ? true : undefined)
    assert.deepEqual(result.content, failed ? { error: expected } : expected)
  }
})

test("a tool reading its own caller's attention does not append intermediate reads", async t => {
  const { owner, rt } = fixture(t)
  owner.act({ function: "createTool", args: { ...tool, execute: `async self => {
    const selection = await self.look({target:'@owner/attention'})
    const {length} = await self.look({target:'@owner/stream'})
    const rows = await self.look({target:'@owner/stream[0,' + (length - 1) + ']'})
    return [selection, length, rows[1].content.function]
  }` } })
  const index = owner.act({ function: "call", args: { tool: target, input: null } })
  await rt.idle()
  assert.equal(owner.stream.length, index + 2)
  assert.deepEqual(last(owner).content, [[[0, null]], index + 1, "call"])
})

test("recursion stops at the shared depth limit", async t => {
  const { owner, child, call } = fixture(t)
  owner.act({ function: "createTool", args: { ...tool, execute: `async self => self.call({tool:'${target}',input:null})` } })
  const first = owner.stream.length
  await call()
  assert(last(child).metadata.failed)
  assert.match(JSON.stringify(last(child).content), /depth/)
  assert.equal(owner.stream.length, first)
})

test("revocation blocks both new calls and previews of past results", async t => {
  const { owner, child, grant, call, rt } = fixture(t)
  rt.adapters.toolImage = async (_, id, caller, address) => {
    assert.deepEqual([id, caller, address], ["pic", child.address, target])
    return Buffer.from("abc")
  }
  owner.act({ function: "createTool", args: { ...tool, execute: "async () => ({imageId:'pic'})" } })
  await call()
  const index = child.stream.length - 1
  assert.equal((await rt.toolImage(child, index))?.toString(), "abc")
  owner.act({ function: "revoke", args: { index: grant } })
  await assert.rejects(rt.toolImage(child, index), /permission denied/)
  await call()
  assert.deepEqual(last(child).content, { error: "permission denied" })
})
