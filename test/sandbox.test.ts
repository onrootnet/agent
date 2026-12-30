import assert from "node:assert/strict"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { runTool } from "../src/sandbox.ts"
import type { Json, Tool } from "../src/schema.ts"

function run(execute: string, options: {
  input?: Json; env?: string[]; schemas?: Partial<Pick<Tool, "input" | "output">>
  dispatch?: Parameters<typeof runTool>[3]; signal?: AbortSignal
} = {}) {
  const tool = { id: "test", description: "", execute, input: {}, output: {}, ...options.schemas }
  return runTool(tool, options.input ?? null, options.env ?? [], options.dispatch ?? (async () => null),
    options.signal ?? new AbortController().signal)
}

test("fresh JS globals, no host APIs, modules or validator state", async () => {
  const source = `async (self, input) => {
    const previous = globalThis.used ?? false
    globalThis.used = true
    let imported = false
    try { await import('node:fs'); imported = true } catch {}
    return [previous, imported, Object.keys(self).sort(), input,
      [typeof process, typeof require, typeof Buffer, typeof WebAssembly, typeof ajv7,
       typeof send, typeof setTimeout, typeof console, typeof XMLHttpRequest]]
  }`
  const input = JSON.parse('{"__proto__":42,"data":"a\\u0000b 🌙"}')
  for (let i = 0; i < 2; ++i) {
    assert.deepEqual(await run(source, { input }), [false, false, ["call", "emit", "env", "look", "message"], input,
      Array(9).fill("undefined")])
  }
})

test("schemas compile before effects and check the actual JSON in separate runtimes", async () => {
  const calls: string[] = []
  const dispatch = async (fn: string) => { calls.push(fn); return null }
  const execute = `async (self, input) => {
    await self.look({target:'@me'})
    JSON.stringify = () => '42'
    return input
  }`
  const input = { type: "integer", minimum: 1 }
  const output = { $schema: "https://json-schema.org/draft/2020-12/schema", type: "array",
    prefixItems: [{ const: 42 }], items: false }
  await assert.rejects(run(execute, { dispatch, input: 0, schemas: { input } }), /invalid tool input/)
  const invalid: Tool["output"][] = [{ type: "nonsense" }, { $ref: "https://example.invalid/schema" }, { $async: true }]
  for (const schema of invalid) {
    await assert.rejects(run(execute, { dispatch, schemas: { output: schema } }), /output schema/)
  }
  assert.deepEqual(calls, [])
  await assert.rejects(run(execute, { input: [41], schemas: { output } }), /invalid tool output/)
  assert.deepEqual(await run(execute, { input: [42], schemas: { output } }), [42])
  await assert.rejects(run(execute, { input: false, schemas: { output: input } }), /invalid tool output/)
})

test("out-of-order dispatch replies, catchable failures and uncaught errors", async () => {
  const first = Promise.withResolvers<Json>()
  const calls: unknown[] = []
  const dispatch = async (fn: string, args: Json) => {
    calls.push([fn, args])
    if (fn === "look") return first.promise
    if (fn === "message") { first.resolve(1); return 2 }
    throw Error("denied")
  }
  assert.deepEqual(await run(`async s => {
    const pair = await Promise.all([s.look({target:'@a'}),s.message({to:'@a',message:'hi'})])
    try { await s.emit({event:'e', payload:pair}) } catch (e) { return [...pair,e.message] }
  }`, { dispatch }), [1, 2, "denied"])
  assert.deepEqual(calls, [["look", { target: "@a" }], ["message", { to: "@a", message: "hi" }],
    ["emit", { event: "e", payload: [1, 2] }]])
  await assert.rejects(run("async s => s.call({})", { dispatch }), /denied/)
  await assert.rejects(run("async () => { throw Error('oops') }"), /oops/)
  await assert.rejects(run("async () => {"), /source/)
  await assert.rejects(run("async () => new Promise(() => {})"), /unsettled/)
})

test("fetch uses opaque environment references and JSON-only request/response data", async () => {
  const calls: unknown[] = []
  const url = "https://example.invalid/"
  const result = await run(`async ({env}, url) => {
    const a = await fetch(url)
    const b = await fetch(url, {method:'POST',body:'hi',headers:{
      authorization:['Bearer ',env.KEY], 'x-api-key':env.KEY, accept:'*/*'}})
    return [Object.keys(env),String(env.KEY),a.ok,a.status,await a.text(),b.ok,b.status,await b.json()]
  }`, { env: ["KEY"], input: url, dispatch: async (fn, args) => {
    calls.push([fn, args])
    return { status: calls.length === 1 ? 404 : 201, body: '[42]' }
  } })
  assert.deepEqual(calls, [["fetch", { url, method: "GET", headers: {} }],
    ["fetch", { url, method: "POST", body: "hi", headers: { accept: "*/*",
      authorization: { secret: "KEY", prefix: "Bearer " }, "x-api-key": { secret: "KEY", prefix: "" } } }]])
  assert.deepEqual(result, [["KEY"], "Symbol()", false, 404, "[42]", true, 201, [42]])
  await assert.rejects(run(`async s => fetch('x',{headers:{x:s.env.UNKNOWN}})`), /invalid header/)
})

test("settlement stops queued effects, serialization effects and late continuations", async () => {
  const calls: string[] = []
  const late = Promise.withResolvers<Json>()
  const result = await run(`async s => {
    s.look({}).then(() => s.emit({}))
    await s.call({})
    Promise.resolve().then(() => s.message({}))
    return {toJSON() { s.emit({}); return 42 }}
  }`, { dispatch: async fn => { calls.push(fn); return fn === "look" ? late.promise : null } })
  late.resolve(null)
  await delay(20)
  assert.equal(result, 42)
  assert.deepEqual(calls, ["look", "call"])
})

test("abort stops active JS as well as an outstanding dispatch", async () => {
  for (const active of [true, false]) {
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    const call = run(`async s => { await s.look({}); while(true){} }`, { signal: controller.signal,
      dispatch: async () => { started.resolve(); return active ? null : new Promise<Json>(() => {}) } })
    const rejected = assert.rejects(call, /aborted/)
    await started.promise
    await delay(40)
    controller.abort()
    await rejected
  }
})

test("memory, dispatch count, parallelism and JSON size are bounded", async () => {
  await assert.rejects(run(`async () => Array.from({length:14}, () => new ArrayBuffer(10<<20))`), /memory|worker/)
  await assert.rejects(run(`async s => Promise.all(Array.from({length:9}, () => s.look({})))`), /dispatch limit/)
  await assert.rejects(run(`async s => {for(let i=0;i<65;i++) await s.call({}); return true}`), /dispatch limit/)
  await assert.rejects(run(`async () => 'a'.repeat(8<<20)`), /oversized|limit/)
  await assert.rejects(run(`async () => 1`, { input: "a".repeat(8 << 20) }), /message limit/)
  await assert.rejects(run(`async s => s.look({})`, { dispatch: async () => "a".repeat(8 << 20) }), /message limit/)
  await assert.rejects(run(`async () => {let v=0; for(let i=0;i<70;i++) v=[v]; return v}`), /message limit/)
  for (const value of ["NaN", "undefined", "1n"]) await assert.rejects(run("async () => " + value), /output/)
})

test("parallel requests and queued replies share aggregate limits", async () => {
  let calls = 0
  await assert.rejects(run(`async s => {
    const args = {data: Array(50000).fill(0)}
    return Promise.all([s.emit(args), s.emit(args)])
  }`, { dispatch: async () => ++calls }), /oversized/)
  assert.equal(calls, 0)
  const large = "a".repeat(6 << 20)
  await assert.rejects(run(`async s => Promise.all(Array.from({length:4}, () => s.look({})))`,
    { dispatch: async () => large }), /reply queue limit/)
})

test("active time is bounded without charging time waiting on dispatch", async () => {
  const [, waiting] = await Promise.all([
    assert.rejects(run(`async () => {while(true){}}`), /time limit/),
    run(`async s => await s.look({})`, { dispatch: async () => { await delay(5100); return 42 } })
  ])
  assert.equal(waiting, 42)
})
