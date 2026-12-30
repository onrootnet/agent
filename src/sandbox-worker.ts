import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { parentPort, workerData } from "node:worker_threads"
import { newQuickJSWASMModule, newVariant, RELEASE_SYNC, type QuickJSDeferredPromise, type QuickJSHandle } from "quickjs-emscripten"
import { encode, type Request, type Reply, type Result } from "./sandbox.ts"
import type { Tool } from "./schema.ts"

const port = parentPort!
const post = (message: Result) => port.postMessage(message)
// Cap the backing memory too: the allocator's own accounting doesn't cover
// all allocations (notably accumulated ArrayBuffers). One worker per call;
// termination releases the whole instance, including any pending jobs.
const wasmMemory = new WebAssembly.Memory({ initial: 256, maximum: 1536 })
const js = await newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmMemory }))
function context() {
  const vm = js.newContext()
  vm.runtime.setMemoryLimit(48 << 20)
  vm.runtime.setMaxStackSize(512 << 10)
  return vm
}

// Each schema gets a fresh runtime with no bridge or tool globals. Compile
// both before allowing effects. Never run generated code in Node.
function validator(schema: Tool["input"], side: string) {
  const vm = context()
  const version = schema.$schema === "https://json-schema.org/draft/2020-12/schema" ? 2020 : 7
  const path = createRequire(import.meta.url).resolve(`ajv-dist/dist/ajv${version}.min.js`)
  const bundle = readFileSync(path, "utf8")
  const compiled = vm.evalCode(bundle + `
    ;(text => {
      const ajv = new ajv${version}({logger:false, strict:false, ownProperties:true, validateFormats:false})
      const check = ajv.compile(JSON.parse(text))
      if (check.$async) throw Error()
      return data => check(JSON.parse(data)) === true
    })(${JSON.stringify(JSON.stringify(schema))})
  `, "validator.js", { type: "global" })
  if (compiled.error) throw Error(`invalid tool ${side} schema`)
  return (data: string) => {
    const result = vm.callFunction(compiled.value, vm.undefined, vm.newString(data))
    if (result.error || !vm.eq(result.value, vm.true)) throw Error(`invalid tool ${side}`)
    result.dispose()
    compiled.dispose()
  }
}

// This factory runs only in QuickJS. Tool source is evaluated separately,
// outside its lexical scope. Keep the bridge and env identities private.
const factory = `((send, names, input) => {
  const {parse, stringify} = JSON
  const {create, entries, freeze} = Object
  const isArray = Array.isArray
  const refs = new Map(), lookup = refs.get.bind(refs)
  const env = create(null)
  for (const name of parse(names)) {
    const ref = Symbol()
    env[name] = ref
    refs.set(ref, name)
  }
  const finite = Number.isFinite
  function encode(value) {
    const text = stringify(value, (_, v) => {
      if (typeof v === 'number' && !finite(v) || typeof v === 'symbol' ||
          typeof v === 'function' || typeof v === 'undefined') throw Error('expected JSON')
      return v
    })
    if (text.length > 8388608) throw Error('tool message limit exceeded')
    return text
  }
  async function request(fn, args) {
    const reply = await send(fn, encode(args))
    if (reply[0] === '!') throw Error(parse(reply.slice(1)))
    return parse(reply)
  }
  const self = {env:freeze(env)}
  for (const fn of ['look','message','emit','call']) self[fn] = args => request(fn, args)
  globalThis.fetch = async (url, {method='GET', headers={}, body} = {}) => {
    const converted = create(null)
    for (const [key, value] of entries(headers)) {
      if (typeof value === 'string') { converted[key] = value; continue }
      const [prefix, ref] = isArray(value) ? value : ['', value]
      const secret = lookup(ref)
      if (typeof prefix !== 'string' || secret === undefined) throw Error('invalid header')
      converted[key] = {secret, prefix}
    }
    const args = {url, method, headers:converted}
    if (body !== undefined) args.body = body
    const response = await request('fetch', args)
    const {status} = response
    return {ok:status >= 200 && status < 300, status,
      text:async () => response.body, json:async () => parse(response.body)}
  }
  const data = parse(input)
  return {run: fn => fn(self, data), encode, error: e => stringify(String(e?.message ?? e).slice(0,4096))}
})`

function start() {
  const tool: Tool = JSON.parse(workerData.tool)
  validator(tool.input, "input")(workerData.input)
  const validate = validator(tool.output, "output")
  const vm = context()
  const pending = new Map<number, QuickJSDeferredPromise>()
  const requests: Request[] = []
  // Bound the whole batch before structured cloning it onto the main thread.
  const batch = { bytes: 0, nodes: 0 }
  let count = 0, closed = false, failure = ""
  function read(handle: QuickJSHandle) {
    if (vm.typeof(handle) !== "string") throw Error("invalid tool message")
    const text = vm.getString(handle)
    if (Buffer.byteLength(text) > 8 << 20) throw Error("tool message limit exceeded")
    const value = JSON.parse(text)
    encode(value, closed ? undefined : batch)
    return value
  }
  const send = vm.newFunction("send", (fn, text) => {
    if (closed || failure) return vm.undefined
    if (++count > 64 || pending.size >= 8) {
      failure = "tool dispatch limit exceeded"
      return vm.undefined
    }
    try {
      const args = read(text!)
      const promise = vm.newPromise()
      pending.set(count, promise)
      requests.push({ id: count, fn: vm.getString(fn!) as Request["fn"], args })
      return promise.handle.dup()
    } catch {
      failure = "invalid or oversized tool message"
      return vm.undefined
    }
  })
  const setup = vm.evalCode(factory).unwrap()
  const init = vm.callFunction(setup, vm.undefined, send, vm.newString(workerData.env), vm.newString(workerData.input))
  if (init.error) throw Error("tool setup failed")
  const api = init.value
  const source = vm.evalCode(`(${tool.execute}\n)`, "tool.js", { type: "global" })
  if (source.error) throw Error("invalid tool source")
  const call = vm.callMethod(api, "run", [source.value])
  if (call.error) throw Error("tool execution failed")
  const root = call.value

  // Check the actual returned promise after every job. Don't drain unrelated
  // continuations or flush queued effects once the tool has settled.
  function pump() {
    for (;;) {
      if (failure) throw Error(failure)
      const state = vm.getPromiseState(root)
      if (state.type !== "pending") {
        closed = true
        if (state.type === "rejected") {
          const reason = vm.callMethod(api, "error", [state.error])
          if (reason.error) throw Error("tool execution failed")
          throw Error(String(read(reason.value)).slice(0, 4096))
        }
        if (state.notAPromise) throw Error("expected async tool")
        const output = vm.callMethod(api, "encode", [state.value])
        if (output.error) throw Error("invalid or oversized tool output")
        const result = read(output.value)
        validate(JSON.stringify(result))
        return post({ result })
      }
      if (!vm.runtime.hasPendingJob()) {
        if (!pending.size) throw Error("unsettled tool promise")
        batch.bytes = batch.nodes = 0
        return post({ wait: requests.splice(0) })
      }
      if (vm.runtime.executePendingJobs(1).error) throw Error("tool execution failed")
    }
  }
  port.on("message", ({ id, value, failed }: Reply) => guard(() => {
    const promise = pending.get(id)!
    pending.delete(id)
    vm.newString(failed ? "!" + value : value).consume(promise.resolve)
    promise.dispose()
    pump()
  }))
  pump()
}

function guard(fn: () => void) {
  try { fn() } catch (e) { post({ error: e instanceof Error ? e.message : "tool failed" }) }
}
guard(start)
