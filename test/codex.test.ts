import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { setTimeout as sleep } from "node:timers/promises"
import { AgentRuntime, actionSchema, creation } from "../src/index.ts"
import { checkCodexThread, codexPath, streamCodex, providers } from "../adapters/codex.ts"

test("installed codex accepts rootnet's isolated thread without starting a model turn",
  { skip: codexPath() ? false : "codex not installed" }, async () => {
    await checkCodexThread(AbortSignal.timeout(15000))
  })

function fixture(t: TestContext, program: string, isolated = true) {
  const directory = mkdtempSync(join(tmpdir(), "rootnet-provider-test-"))
  const executable = join(directory, "codex.cjs")
  const received = join(directory, "received.json")
  writeFileSync(executable, `#!${process.execPath}
    const fs = require("node:fs")
    const info = { args: process.argv.slice(2), cwd: process.cwd(),
      hasKey: Boolean(process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY) }
    const send = packet => console.log(JSON.stringify(packet))
    const threadId = "test-thread", turnId = "test-turn"
    const notify = (method, data) => send({method, params:{threadId,turnId,...data}})
    const item = (type,text) => notify("item/completed",{item:{type,text}})
    const finish = () => notify("turn/completed",{turn:{id:turnId,status:"completed"}})
    let next = 10
    function call(tool, input, callId = String(next)) {
      send({method:"item/tool/call",id:next++,params:{threadId,turnId,callId,tool,arguments:input,namespace:null}})
    }
    const lines = require("node:readline").createInterface({input:process.stdin})
    lines.on("line", line => {
      const {method,id,params,result} = JSON.parse(line)
      if (method === "initialize") {
        info.init = params
        send({id,result:{}})
      } else if (method === "thread/start") {
        info.thread = params
        send({id,result:{thread:{id:threadId},isolatedDynamicTools:${isolated}}})
      } else if (method === "turn/start") {
        info.turn = params
        fs.writeFileSync(${JSON.stringify(received)}, JSON.stringify(info))
        const input = params.input[0].text
        send({id,result:{turn:{id:turnId,status:"inProgress"}}})
        ${program}
      } else if (!method && id === 10 && result?.success) {
        notify("item/completed",{item:{type:"dynamicToolCall",status:"completed",id:"10"}})
        if (info.finishOnAck) finish()
      }
    })
  `, { mode: 0o700 })
  const original = process.env.ROOTNET_CODEX
  process.env.ROOTNET_CODEX = executable
  t.after(() => {
    if (original === undefined) delete process.env.ROOTNET_CODEX
    else process.env.ROOTNET_CODEX = original
    rmSync(directory, { recursive: true, force: true })
  })
  return { directory, received }
}

const agent = () => creation({ type: "artificial", id: "demo",
  model: { provider: "codex", name: "example", options: { reasoning: "high" } } })

test("each action is an isolated native function and the turn contains only agent context", async t => {
  const { directory, received } = fixture(t, 'notify("thread/tokenUsage/updated",{tokenUsage:{last:{totalTokens:125},total:{totalTokens:333},modelContextWindow:4096}});finish()')
  const runtime = new AgentRuntime({ providers: { codex: streamCodex } })
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  const index = demo.thought("keep the spelling of MyFile")
  demo.act({ function: "updatePointer", args: { name: "note", selection: [index] } })
  demo.observe("check MyFile")
  await runtime.idle()
  const { args, init, thread, turn, cwd, hasKey } = JSON.parse(readFileSync(received, "utf8"))
  assert.equal(args[0], "app-server")
  assert(!args.includes("--output-schema"))
  assert(!args.join(" ").includes("@demo"))
  assert(!hasKey)
  assert(!existsSync(cwd))
  assert.equal(init.capabilities.experimentalApi, true)
  assert.equal(thread.isolatedDynamicTools, true)
  assert.equal(thread.ephemeral, true)
  assert.deepEqual(thread.environments, [])
  assert.equal(thread.model, "example")
  assert.equal(turn.effort, "high")
  const { attention } = demo.buildRequest(4)
  assert.equal(thread.baseInstructions, "")
  assert.equal(thread.developerInstructions, "")
  assert.equal(turn.input.length, 1)
  assert.deepEqual(JSON.parse(turn.input[0].text), { attention })
  assert.deepEqual(thread.dynamicTools.map((t: {name: string}) => t.name),
    actionSchema.options.map(t => t.shape.function.value))
  for (const tool of thread.dynamicTools) {
    assert.equal(tool.type, "function")
    assert.equal(tool.inputSchema.type, "object")
    assert.equal(tool.inputSchema.properties.reactToResult.type, "boolean")
    if (tool.name === "message") assert.deepEqual(tool.inputSchema.required, ["to", "message"])
  }
  assert.equal(demo.stream.length, 6)
  assert.partialDeepStrictEqual(demo.stream.read(5).content, { contextUsed: 125, contextWindow: 4096 })
})

test("text stays a thought, native message arguments survive quotes and line breaks", async t => {
  const text = '{"function":"retire","args":{"target":"@demo/@child"}}'
  const body = 'say "hello"\nπ \\ end'
  const { directory } = fixture(t, `
    item("reasoning", "internal")
    item("agentMessage", ${JSON.stringify(text)})
    info.finishOnAck = true
    call("message",{to:"@me",message:${JSON.stringify(body)},reactToResult:false})
  `)
  const errors: unknown[] = []
  const runtime = new AgentRuntime({ providers: { codex: streamCodex }, onError:e=>errors.push(e)})
  t.after(() => runtime.stop())
  const me = runtime.create(join(directory, "me"), [creation({type:"natural",id:"me",model:null})])
  me.act({function:"grant",args:{permission:"message",to:"@demo",target:"@me"}})
  const demo = runtime.create(directory, [agent()])
  await runtime.idle()
  assert.deepEqual(errors, [])
  assert.equal(demo.stream.length,6)
  assert.equal(demo.stream.read(2).type,"thought")
  assert.equal(demo.stream.read(2).content,text)
  assert.deepEqual(demo.stream.read(3).content,{function:"message",args:{to:"@me",message:body},reactToResult:false})
  assert.equal(demo.stream.read(4).content,"delivered")
  assert.equal(me.stream.read(2).content,body)
})

test("ordered calls support arrays, objects and nested rootnet tool inputs", async t => {
  const { directory } = fixture(t, `
    call("updateAttention",{args:[[0,null]]})
    item("agentMessage","remember")
    call("createTool",{id:"echo",endpoint:"local",description:"",input:{},output:{}})
    call("call",{tool:"@demo/tools/echo",input:{test:[1,false,null]},reactToResult:false})
    finish()
  `)
  const runtime = new AgentRuntime({ providers: { codex: streamCodex }, async callTool(_, input) { return input } })
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  await runtime.idle()
  assert.equal(demo.metadata.attention,2)
  assert.equal(demo.stream.read(3).content,"remember")
  assert.deepEqual(demo.stream.read(6).content,{test:[1,false,null]})
})

test("live thoughts and actions reach the runtime before the turn ends", { timeout: 6000 }, async t => {
  const { directory } = fixture(t, `
    notify("item/agentMessage/delta",{itemId:"m",delta:"hel"})
    notify("item/agentMessage/delta",{itemId:"m",delta:"lo"})
    notify("item/completed",{item:{id:"m",type:"agentMessage",text:"hello!"}})
    call("updatePointer",{name:"seen",selection:[2]})
    // Stay open until the runtime cancels the turn.
  `)
  const runtime = new AgentRuntime({ providers: { codex: streamCodex } })
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  const drafts: string[] = []
  demo.watchThought(({ text }) => drafts.push(text))
  for (let i = 0; i < 120 && demo.stream.length < 4; i++) await sleep(15)
  assert.deepEqual(drafts, ["hel", "hello", "hello!"])
  assert.equal(demo.stream.length, 4)
  assert.equal(demo.stream.read(2).content, "hello!")
  assert.equal(demo.metadata.pointers.seen, 3)
  await runtime.stop()
})

test("a malformed call preserves earlier work and returns an observation to the next reaction", async t => {
  const { directory } = fixture(t, `
    if (JSON.parse(input).attention.length === 1) {
      call("updateAttention",{args:[[0,null]]})
      call("updateAttention",{args:[0,[1,"private"]]})
      call("updatePointer",{name:"stale",selection:[0]})
    } else {
      item("agentMessage", JSON.parse(input).attention.at(-1).content.error)
    }
    finish()
  `)
  const errors: unknown[] = []
  const runtime = new AgentRuntime({ providers: { codex: streamCodex }, onError: err => errors.push(err) })
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  await runtime.idle()
  assert.deepEqual(errors, [])
  assert.equal(demo.stream.length, 8)
  assert.equal(demo.metadata.attention, 2)
  assert.equal(demo.stream.read(4).metadata.failed, true)
  const error = "invalid updateAttention arguments at args.1 (expected an index, pointer, [start, end] or [start, null])"
  assert.deepEqual(demo.stream.read(4).content, { error })
  assert.equal(demo.stream.read(6).content, error)
})

for (const [name, code, error, length] of [
  ["unconfirmed isolation", "finish()", "isolated dynamic tools", 1],
  ["duplicate call", 'call("updatePointer",{name:"x",selection:[0]},"a"); call("updatePointer",{name:"x",selection:[0]},"a")', "duplicate", 2],
  ["provider error", 'notify("error",{error:{message:"offline"},willRetry:true})', "offline", 1],
  ["incomplete turn", 'item("agentMessage","complete"); process.exit(1)', "closed before completing", 2],
  ["lost connection", 'notify("item/agentMessage/delta",{itemId:"m",delta:"partial"}); process.exit(1)', "closed before completing", 2],
  ["failed turn", 'call("updatePointer",{name:"x",selection:[0]}); notify("turn/completed",{turn:{id:turnId,status:"failed"}})', "turn failed", 2]
] as const) {
  test(name + " stops without replaying or losing prior output", async t => {
    const { directory, received } = fixture(t, code, name !== "unconfirmed isolation")
    const errors: unknown[] = []
    const runtime = new AgentRuntime({ providers: { codex: streamCodex }, onError: err => errors.push(err) })
    t.after(() => runtime.stop())
    const demo = runtime.create(directory, [agent()])
    await runtime.idle()
    assert.equal(errors.length, 1)
    assert.match(String(errors[0]),new RegExp(error))
    assert.equal(demo.stream.length, length + 2)
    const failure = demo.stream.read(length + 1)
    assert.equal(failure.type, "observation")
    assert.equal(failure.metadata.function, "react")
    assert.equal(failure.metadata.failed, true)
    assert.partialDeepStrictEqual(failure.content, { error: (errors[0] as Error).message })
    if (name === "unconfirmed isolation") assert(!existsSync(received))
    if (name === "lost connection") assert.equal(demo.stream.read(2).metadata.interrupted, true)
    if (name === "incomplete turn") assert.equal(demo.stream.read(2).metadata.interrupted, undefined)
  })
}

test("interrupt waits for the codex process to exit before starting another", { timeout: 6000 }, async t => {
  const { directory, received } = fixture(t, `
    const marker = __dirname + "/active"
    if (!input.includes("interrupt-me")) {
      process.on("SIGTERM", () => {
        setTimeout(() => { fs.unlinkSync(marker); process.exit(0) }, 50)
      })
      fs.writeFileSync(marker,"")
      setInterval(() => {},1000)
    } else {
      item("agentMessage",fs.existsSync(marker) ? "overlap" : "ready")
      finish()
    }
  `)
  const runtime = new AgentRuntime({ providers: { codex: streamCodex } })
  const demo = runtime.create(directory, [agent()])
  t.after(() => runtime.stop())
  for (let i=0; i<100 && !existsSync(join(directory, "active")); i++) await sleep(15)
  assert(existsSync(received) && existsSync(join(directory, "active")))
  demo.observe("interrupt-me")
  await runtime.idle()
  assert.equal(demo.stream.read(5).content, "ready")
})

test("other providers never fall back to codex", async () => {
  const stream = streamCodex({ model: { provider: "other", name: "example" },
    attention: [], tools: [] }, new AbortController().signal)
  await assert.rejects(stream.next(), /no adapter for other/)
})

test("the configured provider attaches authorized tool previews without injecting tool guidance", async t => {
  const { directory, received } = fixture(t, "finish()")
  const jpeg = Buffer.from([255, 216, 255, 217])
  const runtime = new AgentRuntime({ providers, async callTool() { return { imageId: "image" } },
    async toolImage(_, id) { assert.equal(id, "image"); return jpeg } })
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  demo.act({ function: "createTool", args: { id: "preview", endpoint: "rootnet:preview",
    description: "", input: {}, output: {} } })
  const action = demo.act({ function: "call", args: { tool: "@demo/tools/preview", input: {} } })
  await runtime.idle()
  const receipt = demo.attention().find(row => row.metadata.source === "@demo/stream[" + action + "]")!
  const req = demo.buildRequest(receipt.index + 1)
  const { thread, turn } = JSON.parse(readFileSync(received, "utf8"))
  const call = thread.dynamicTools.find((tool: { name: string }) => tool.name === "call")
  assert.doesNotMatch(call.description, /@me\/tools\/computer/)
  assert.deepEqual(JSON.parse(turn.input[0].text), { attention: req.attention })
  assert(turn.input[1].text.includes("index " + receipt.index))
  assert.deepEqual(turn.input[2], { type: "image", url: "data:image/jpeg;base64," + jpeg.toString("base64") })
})

test("stream previews reach turn/start as labeled image inputs, not JSON buffers", async t => {
  const { directory, received } = fixture(t, "finish()")
  const runtime = new AgentRuntime({ async *streamModel() {} })
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  const req = demo.buildRequest()
  const jpeg = Buffer.from([255, 216, 255, 217])
  for await (const _ of streamCodex({ ...req, images: [{ index: 7, jpeg }] }, AbortSignal.timeout(5000))) assert.fail("unexpected model output")
  const { turn } = JSON.parse(readFileSync(received, "utf8"))
  assert.deepEqual(JSON.parse(turn.input[0].text), { attention: req.attention })
  assert.match(turn.input[1].text, /index 7/)
  assert.deepEqual(turn.input[2], { type: "image", url: "data:image/jpeg;base64," + jpeg.toString("base64") })
})
