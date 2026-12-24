import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { setTimeout as sleep } from "node:timers/promises"
import { AgentRuntime, actionSchema, creation, streamCodex } from "../src/index.ts"
import { checkCodexThread, codexPath } from "../src/codex.ts"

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
  const { directory, received } = fixture(t, "finish()")
  const runtime = new AgentRuntime()
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  const index = demo.thought("keep the spelling of MyFile")
  demo.act({ function: "addConditioning", args: { experiences: [index], reward: "case matters" } })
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
  const { system, conditioning, attention } = demo.buildRequest()
  assert.equal(thread.baseInstructions, system)
  assert.equal(thread.developerInstructions, "")
  assert.equal(turn.input.length, 1)
  assert.deepEqual(JSON.parse(turn.input[0].text), { conditioning, attention })
  assert.deepEqual(thread.dynamicTools.map((t: {name: string}) => t.name),
    actionSchema.options.map(t => t.shape.function.value))
  for (const tool of thread.dynamicTools) {
    assert.equal(tool.type, "function")
    assert.equal(tool.inputSchema.type, "object")
    assert.equal(tool.inputSchema.properties.reactToResult.type, "boolean")
    if (tool.name === "message") assert.deepEqual(tool.inputSchema.required, ["to", "message"])
  }
  assert.equal(demo.stream.length, 4)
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
  const runtime = new AgentRuntime({onError:e=>errors.push(e)})
  t.after(() => runtime.stop())
  const me = runtime.create(join(directory, "me"), [creation({type:"natural",id:"me",model:null})])
  me.act({function:"grant",args:{permission:"message",to:"@demo",target:"@me"}})
  const demo = runtime.create(directory, [agent()])
  await runtime.idle()
  assert.deepEqual(errors, [])
  assert.equal(demo.stream.length,4)
  assert.equal(demo.stream.read(1).type,"thought")
  assert.equal(demo.stream.read(1).content,text)
  assert.deepEqual(demo.stream.read(2).content,{function:"message",args:{to:"@me",message:body},reactToResult:false})
  assert.equal(demo.stream.read(3).content,"delivered")
  assert.equal(me.stream.read(2).content,body)
})

test("ordered calls support arrays, object unions and nested rootnet tool inputs", async t => {
  const { directory } = fixture(t, `
    call("updateAttention",{args:[[0,null]]})
    item("agentMessage","remember")
    call("createTool",{args:{id:"echo",execute:"(self, input) => input"}})
    call("call",{tool:"@demo/tools/echo",input:{test:[1,false,null]},reactToResult:false})
    finish()
  `)
  const runtime = new AgentRuntime()
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  await runtime.idle()
  assert.equal(demo.metadata.attention,1)
  assert.equal(demo.stream.read(2).content,"remember")
  assert.deepEqual(demo.stream.read(5).content,{test:[1,false,null]})
})

test("a malformed native call reports one failure and executes no partial batch", async t => {
  const { directory } = fixture(t, `
    call("updateAttention",{args:[[0,null]]})
    call("message",{to:"@me",message:123})
    finish()
  `)
  const errors: unknown[] = []
  const runtime = new AgentRuntime({ onError: err => errors.push(err) })
  t.after(() => runtime.stop())
  const listener = runtime.create(join(directory, "listener"), [creation({ type: "natural", id: "me", model: null })])
  const demo = runtime.create(directory, [agent()])
  const event = demo.address + "/events/react/end"
  demo.act({ function: "grant", args: { to: listener.address, permission: "listen", target: event } })
  listener.act({ function: "listen", args: { event } })
  await runtime.idle()
  assert.equal(errors.length, 1)
  assert.equal(demo.stream.length, 2)
  assert.equal(demo.metadata.attention, null)
  assert.equal(listener.stream.length, 3)
  const end = listener.stream.read(2)
  assert.equal(end.metadata.source, event)
  assert.deepEqual(end.content, { interrupted: false, failed: true, error: "invalid message arguments at message (invalid_type)" })
})

for (const [name, code, error] of [
  ["unconfirmed isolation", "finish()", "isolated dynamic tools"],
  ["unknown call", 'call("shell",{})', "unknown model function"],
  ["duplicate call", 'call("look",{target:"@me"},"a"); call("look",{target:"@me"},"a")', "duplicate"],
  ["provider error", 'notify("error",{error:{message:"offline"},willRetry:true})', "offline"],
  ["incomplete turn", 'item("agentMessage","partial"); process.exit(1)', "closed before completing"],
  ["failed turn", 'call("point",{name:"x",index:0}); notify("turn/completed",{turn:{id:turnId,status:"failed"}})', "turn failed"]
] as const) {
  test(name + " fails closed without retrying", async t => {
    const { directory, received } = fixture(t, code, name !== "unconfirmed isolation")
    const errors: unknown[] = []
    const runtime = new AgentRuntime({ onError: err => errors.push(err) })
    t.after(() => runtime.stop())
    const demo = runtime.create(directory, [agent()])
    await runtime.idle()
    assert.equal(errors.length, 1)
    assert.match(String(errors[0]),new RegExp(error))
    assert.equal(demo.stream.length,1)
    if (name === "unconfirmed isolation") assert(!existsSync(received))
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
  const runtime = new AgentRuntime()
  const demo = runtime.create(directory, [agent()])
  t.after(() => runtime.stop())
  for (let i=0; i<100 && !existsSync(join(directory, "active")); i++) await sleep(15)
  assert(existsSync(received) && existsSync(join(directory, "active")))
  demo.observe("interrupt-me")
  await runtime.idle()
  assert.equal(demo.stream.read(2).content, "ready")
})

test("other providers never fall back to codex", async () => {
  const stream = streamCodex({ model: { provider: "other", name: "example" },
    system: "", attention: [], conditioning: [], actions: {} }, new AbortController().signal)
  await assert.rejects(stream.next(), /no adapter for other/)
})

test("computer guidance and images use native tool descriptions and image inputs", async t => {
  const { directory, received } = fixture(t, "finish()")
  const runtime = new AgentRuntime({ async *streamModel() {} })
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  const req = demo.buildRequest()
  const jpeg = Buffer.from([255, 216, 255, 217])
  const stream = streamCodex(req, new AbortController().signal, {
    callDescription: "available tool @me/tools/computer", images: [{ index: 12, jpeg }]
  })
  for await (const _ of stream) assert.fail("unexpected model output")
  const { thread, turn } = JSON.parse(readFileSync(received, "utf8"))
  const call = thread.dynamicTools.find((tool: { name: string }) => tool.name === "call")
  assert.match(call.description, /@me\/tools\/computer/)
  assert.deepEqual(JSON.parse(turn.input[0].text), { conditioning: req.conditioning, attention: req.attention })
  assert.match(turn.input[1].text, /index 12/)
  assert.deepEqual(turn.input[2], { type: "image", url: "data:image/jpeg;base64," + jpeg.toString("base64") })
})

test("stream previews reach turn/start as labeled image inputs, not JSON buffers", async t => {
  const { directory, received } = fixture(t, "finish()")
  const runtime = new AgentRuntime()
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  const req = demo.buildRequest()
  const jpeg = Buffer.from([255, 216, 255, 217])
  req.images = [{ index: 7, jpeg }]
  for await (const _ of streamCodex(req, AbortSignal.timeout(5000))) assert.fail("unexpected model output")
  const { turn } = JSON.parse(readFileSync(received, "utf8"))
  assert.deepEqual(JSON.parse(turn.input[0].text), { conditioning: req.conditioning, attention: req.attention })
  assert.match(turn.input[1].text, /index 7/)
  assert.deepEqual(turn.input[2], { type: "image", url: "data:image/jpeg;base64," + jpeg.toString("base64") })
})
