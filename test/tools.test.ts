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

test("nested actions act as the owner; the stream links each step to its direct cause", async t => {
  const { owner, child, call, grant, rt } = fixture(t)
  const i = owner.thought("owner data")
  owner.act({ function: "createTool", args: { ...tool, id: "inner", execute: `async self => {
    const [row] = await self.look({target: '@owner/stream[${i}]'})
    return row.content
  }` } })
  owner.act({ function: "createTool", args: { ...tool, execute: `async (self, input) => {
    const value = await self.call({tool:'@owner/tools/inner', input})
    await self.emit({event:'ready', payload:input})
    const receipt = await self.message({to:'@owner/@child', message:'done'})
    return {value, receipt}
  }` } })
  assert.throws(() => rt.inspect(child, '@owner/stream'), /permission denied/)
  const first = owner.stream.length
  const source = await call()
  assert.deepEqual(last(child).content, { value: "owner data", receipt: "delivered" })
  assert.equal(last(child).metadata.source, source)
  const steps = owner.resolve([[first, null]])
  assert.deepEqual(steps.filter(e => e.type === "action").map(e => [e.content.function, e.metadata.source]), [
    ["call", source], ["look", `@owner/stream[${first}]`], ["emit", source], ["message", source]
  ])
  assert.deepEqual(steps[2]?.content, { reference: `@owner/stream[${i}]` })
  assert.equal(steps[2]?.metadata.source, `@owner/stream[${first + 1}]`)
  owner.act({ function: "revoke", args: { index: grant } })
  await call()
  assert.deepEqual(last(child).content, { error: "permission denied" })
})

test("a denied owner action is passive, recorded and catchable, even if the caller has access", async t => {
  const { owner, child, rt } = fixture(t)
  const name = child.address + "/tools/echo"
  child.act({ function: "createTool", args: { ...tool, execute: `async self => {
    try { await self.look({target:'@owner/stream', reactToResult:true}) }
    catch (error) { return error.message }
    return 'unexpected'
  }` } })
  child.act({ function: "grant", args: { permission: "call", target: name, to: owner.address } })
  const index = child.stream.length
  const call = owner.act({ function: "call", args: { tool: name, input: {} } })
  await rt.idle()
  assert.equal(last(owner).content, "permission denied")
  assert(child.stream.read(index).metadata.rejected)
  assert.equal(child.stream.read(index).metadata.source, `@owner/stream[${call}]`)
  assert(last(child).metadata.failed)
})

test("recursion stops at the shared depth limit", async t => {
  const { owner, child, call } = fixture(t)
  owner.act({ function: "createTool", args: { ...tool, execute: `async self => self.call({tool:'${target}',input:null})` } })
  const first = owner.stream.length
  await call()
  assert(last(child).metadata.failed)
  assert.match(JSON.stringify(last(child).content), /depth/)
  assert.equal(owner.stream.length - first, 8)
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
