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
    const note = content => ({type:"thought",content})
    const action = (fn,args,reactToResult=true) => ({type:"action",content:{function:fn,args,reactToResult}})
    const reply = (...experiences) => item("agentMessage", JSON.stringify({experiences}))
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

test("codex receives a closed experiences schema, no native tools and only agent context", async t => {
  const { directory, received } = fixture(t, 'notify("thread/tokenUsage/updated",{tokenUsage:{last:{totalTokens:125},total:{totalTokens:333},modelContextWindow:4096}});reply();finish()')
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
  const { attention, tools } = demo.buildRequest(4)
  assert.equal(thread.baseInstructions, "")
  assert.equal(thread.developerInstructions, "")
  assert.equal(turn.input.length, 1)
  assert.deepEqual(JSON.parse(turn.input[0].text), { attention })
  assert.deepEqual(thread.dynamicTools, [])
  const schema = turn.outputSchema
  assert.deepEqual(schema.required, ["experiences"])
  const variants = schema.properties.experiences.items.anyOf
  assert.deepEqual(variants[0].properties.content, { type: "string" })
  assert.deepEqual(variants.map((v: any) => v.properties.type.enum[0]), ["thought", "action"])
  assert.deepEqual(variants[1].properties.content.anyOf.map((v: any) => v.properties.function.enum[0]),
    actionSchema.options.map(t => t.shape.function.value))
  const descriptions: [string, string][] = []
  function check(value: any, path = "") {
    if (!value || typeof value !== "object") return
    if (value.type === "object") {
      assert.equal(value.additionalProperties, false)
      assert.deepEqual(value.required, Object.keys(value.properties))
    }
    path = value.properties?.function?.enum?.[0] ?? path
    if (typeof value.description === "string") descriptions.push([path, value.description])
    for (const [key, field] of Object.entries(value)) {
      const wrapper = Array.isArray(value) || key === "properties" || key === "anyOf"
      check(field, wrapper ? path : path + "." + key)
    }
  }
  check(schema)
  const json = "A JSON-encoded value, including quotes for a string."
  const selection = "Ordered indices, pointer names and inclusive [start, end] ranges."
  const execute = "JavaScript function source: async (self, input) => result."
  assert.deepEqual(descriptions, [
    ["updateAttention.args", selection + " Exactly one [start, null] range, last."],
    ["updateModel.args.options", json],
    ["revoke.args.index", "Index of the grant action."],
    ["updatePointer.args.selection", selection],
    ["look.args.target", "Agent address optionally followed by /stream, /stream[4], /stream[2-5], /stream[-1], /stream[-10:], /stream[2-5,8,name], /stream[4]/asset, /attention, /pointers/name, /authority, /tools, /tools/name, /subagents, /subscriptions or /messageRedirect."],
    ["emit.args.payload", json],
    ["listen.args.event", "@agent/events/name, @agent/events/function/start, @agent/events/function/end or @time/events/<unix seconds>."],
    ["listen.args.revisitExperienceAt", "Index in the listener’s stream."],
    ["unlisten.args.index", "Index of the listen action."],
    ["createTool.args.execute", execute], ["createTool.args.input", json], ["createTool.args.output", json],
    ["updateTool.args.execute", execute], ["updateTool.args.input", json], ["updateTool.args.output", json],
    ["call.args.tool", "@owner/tools/name"], ["call.args.input", json],
    ["createSubagent.args", 'JSON-encoded array of initial experiences with ISO 8601 timestamps. First: {type: "observation", content: {id, type: "artificial", model: null or {provider, name, options?}}, metadata: {function: "create", timestamp}}.']
  ])
  for (const tool of tools) {
    assert.equal(tool.description, "")
    assert.doesNotMatch(JSON.stringify(tool.inputSchema), /"description":"/)
  }
  assert.equal(demo.stream.length, 6)
  assert.partialDeepStrictEqual(demo.stream.read(5).content, { contextUsed: 125, contextWindow: 4096 })
})

test("text stays a thought, structured message arguments survive quotes and line breaks", async t => {
  const text = '{"function":"retire","args":{"target":"@demo/@child"}}'
  const body = 'say "hello"\nπ \\ end'
  const { directory } = fixture(t, `
    item("reasoning", "internal")
    notify("item/agentMessage/delta", {itemId:"m",delta:"partial JSON"})
    notify("item/completed", {item:{type:"agentMessage",phase:"commentary",text:"not the answer"}})
    reply(note(${JSON.stringify(text)}), action("message",{to:"@me",message:${JSON.stringify(body)}},false))
    finish()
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

test("codex keeps unicode line and paragraph separators inside JSON strings", async t => {
  const text = "first\u2028second\u2029π"
  const { directory } = fixture(t, `
    notify("item/started", {item:{type:"userMessage",text:${JSON.stringify(text)}.repeat(10000)}})
    reply(note(${JSON.stringify(text)}))
    finish()
  `)
  const runtime = new AgentRuntime({ providers: { codex: streamCodex } })
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  await runtime.idle()
  assert.equal(demo.stream.read(2).content, text)
})

test("ordered calls support arrays, objects and nested rootnet tool inputs", async t => {
  const { directory } = fixture(t, `
    reply(action("updateAttention",[[0,null]]), note("remember"),
      action("createTool",{id:"echo",execute:"async (self, input) => input",description:"",input:"{}",output:"{}"}),
      action("call",{tool:"@demo/tools/echo",input:JSON.stringify({test:[1,false,null]})},false))
    finish()
  `)
  const runtime = new AgentRuntime({ providers: { codex: streamCodex } })
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  await runtime.idle()
  assert.equal(demo.metadata.attention,2)
  assert.equal(demo.stream.read(3).content,"remember")
  assert.deepEqual(demo.attention().find(row => row.metadata.function === "call")?.content,{test:[1,false,null]})
})

test("redirectMessages decodes an exception list and a null destination to clear", async t => {
  const { directory } = fixture(t, `
    if (JSON.parse(input).attention.length === 1) {
      reply(action("redirectMessages",{to:"@me",except:["@other"]}),
        action("look",{target:"@demo/messageRedirect"},false),
        action("redirectMessages",{to:null,except:[]}))
    } else reply()
    finish()
  `)
  const runtime = new AgentRuntime({ providers })
  t.after(() => runtime.stop())
  const me = runtime.create(join(directory, "me"), [creation({ type: "natural", id: "me", model: null })])
  me.act({ function: "grant", args: { permission: "message", to: "@demo", target: "@me" } })
  const demo = runtime.create(directory, [agent()])
  await runtime.idle()
  assert.deepEqual(demo.stream.read(4).content, { to: "@me", except: ["@other"] })
  assert.equal(demo.messageRedirect, null)
})

test("listen decodes a nullable revisit index and an explicit interrupt flag", async t => {
  const { directory } = fixture(t, `
    if (JSON.parse(input).attention.length === 1) {
      reply(action("listen",{event:"@demo/events/ready",revisitExperienceAt:null,interrupt:false}),
        action("listen",{event:"@demo/events/urgent",revisitExperienceAt:0,interrupt:true}),
        action("emit",{event:"ready",payload:"null"}), note("finished"))
    } else reply()
    finish()
  `)
  const runtime = new AgentRuntime({ providers })
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  await runtime.idle()
  assert.deepEqual(demo.subscriptions, [
    { index: 2, event: "@demo/events/ready", interrupt: false },
    { index: 3, event: "@demo/events/urgent", revisitExperienceAt: 0, interrupt: true }
  ])
  assert.equal(demo.stream.read(5).metadata.function, "emit")
  assert.equal(demo.stream.read(6).content, "finished")
})

test("a reactive result discards the remaining items", async t => {
  const { directory } = fixture(t, `
    if (JSON.parse(input).attention.length === 1) {
      reply(note("first"), note("second"), action("look",{target:"@demo/stream[2]"}),
        action("updatePointer",{name:"stale",selection:[2]}))
    } else reply(note("resumed"))
    finish()
  `)
  const runtime = new AgentRuntime({ providers })
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  await runtime.idle()
  assert.deepEqual(demo.attention().filter(r => r.type === "thought").map(r => r.content),
    ["first", "second", "resumed"])
  assert.equal(demo.metadata.pointers.stale, undefined)
  assert.partialDeepStrictEqual(demo.stream.read(5).content, { interrupted: true })
  assert.deepEqual(demo.stream.read(6).content, demo.resolve([2]))
})

test("codex retries within the same turn before succeeding", async t => {
  const { directory } = fixture(t, `
    notify("item/agentMessage/delta",{itemId:"m",delta:"partial"})
    notify("error",{error:{message:"offline"},willRetry:true})
    notify("error",{error:{message:"still offline"},willRetry:true})
    reply(note("recovered"))
    finish()
  `)
  const errors: unknown[] = []
  const runtime = new AgentRuntime({ providers, onError: err => errors.push(err) })
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  await runtime.idle()
  assert.deepEqual(errors, [])
  assert.equal(demo.stream.length, 4)
  assert.equal(demo.stream.read(2).content, "recovered")
  assert.equal(demo.stream.read(3).metadata.function, "react")
})

for (const [name, code, error] of [
  ["unconfirmed isolation", "finish()", "isolated dynamic tools"],
  ["native call", 'send({id:10,method:"item/tool/call",params:{}})', "unexpected codex request"],
  ["provider error", 'notify("error",{error:{message:"offline"},willRetry:false}); finish()', "offline"],
  ["unspecified retry", 'notify("error",{error:{message:"offline"}}); finish()', "offline"],
  ["non-boolean retry", 'notify("error",{error:{message:"offline"},willRetry:"true"}); finish()', "offline"],
  ["retry then provider failure", `
    notify("error",{error:{message:"offline"},willRetry:true})
    reply(note("discard"))
    notify("error",{error:{message:"exhausted"},willRetry:false})
    finish()
  `, "exhausted"],
  ["retry on another thread", 'notify("error",{threadId:"other",willRetry:true}); finish()', "unexpected codex turn"],
  ["retry on another turn", 'notify("error",{turnId:"other",willRetry:true}); finish()', "unexpected codex turn"],
  ["retry request", 'send({id:10,method:"error",params:{threadId,turnId,willRetry:true}}); finish()', "unexpected codex request"],
  ["incomplete turn", 'reply(note("complete")); process.exit(1)', "closed before completing"],
  ["lost connection", 'notify("item/agentMessage/delta",{itemId:"m",delta:"partial"}); process.exit(1)', "closed before completing"],
  ["failed turn", 'reply(note("discard")); notify("turn/completed",{turn:{id:turnId,status:"failed"}})', "turn failed"],
  ["no answer", "finish()", "missing codex response"],
  ["two answers", "reply(); reply(); finish()", "expected one codex response"],
  ["malformed packet", 'console.log("secret"); reply(); finish()', "invalid codex protocol response"],
  ["not JSON", 'item("agentMessage","secret"); finish()', "invalid response JSON"],
  ["bad envelope", 'item("agentMessage", JSON.stringify({experiences:[note("discard")],extra:true})); finish()', "invalid response envelope"]
] as const) {
  test(name + " leaves no partial experiences", async t => {
    const { directory, received } = fixture(t, code, name !== "unconfirmed isolation")
    const errors: unknown[] = []
    const runtime = new AgentRuntime({ providers, onError: err => errors.push(err) })
    t.after(() => runtime.stop())
    const demo = runtime.create(directory, [agent()])
    demo.watchThought(() => assert.fail("unexpected preview"))
    await runtime.idle()
    assert.equal(errors.length, 1)
    assert.match(String(errors[0]), new RegExp(error))
    assert.equal(demo.stream.length, 3)
    assert.equal(demo.metadata.pointers.x, undefined)
    const failure = demo.stream.read(2)
    assert.equal(failure.metadata.function, "react")
    assert.equal(failure.metadata.failed, true)
    assert.doesNotMatch(JSON.stringify(failure), /secret/)
    if (name === "unconfirmed isolation") assert(!existsSync(received))
  })
}

for (const [name, bad, error] of [
  ["missing recipient", 'action("message",{message:"secret"})', /item 4: invalid content\.args\.to/],
  ["observation", '{type:"observation",content:"secret"}', /item 4/],
  ["metadata", '{...note("secret"),metadata:{}}', /item 4/],
  ["runtime action", 'action("react",{})', /item 4/],
  ["bad payload", 'action("emit",{event:"test",payload:"secret"})', /item 4: invalid content\.args\.payload/],
  ["bad address", 'action("look",{target:"secret"})', /args.target/]
] as const) {
  test(name + " preserves three thoughts and starts a new reaction without running item five", async t => {
    const { directory } = fixture(t, `
      if (JSON.parse(input).attention.length === 1) {
        reply(note("one"), note("two"), note("three"), ${bad}, action("updatePointer",{name:"stale",selection:[0]}))
      } else reply(note("resumed"))
      finish()
    `)
    const runtime = new AgentRuntime({ providers })
    t.after(() => runtime.stop())
    const demo = runtime.create(directory, [agent()])
    await runtime.idle()
    const rows = demo.attention()
    assert.deepEqual(rows.filter(r => r.type === "thought").map(r => r.content), ["one", "two", "three", "resumed"])
    assert.partialDeepStrictEqual(rows[5]!.content, { interrupted: true })
    assert.equal(rows[6]!.metadata.failed, true)
    assert.match(JSON.stringify(rows[6]!.content), error)
    assert.doesNotMatch(JSON.stringify(rows), /secret/)
    assert.equal(demo.metadata.pointers.stale, undefined)
  })
}

test("interrupt waits for the codex process to exit before starting another", { timeout: 6000 }, async t => {
  const { directory, received } = fixture(t, `
    const marker = __dirname + "/active"
    if (!input.includes("interrupt-me")) {
      process.on("SIGTERM", () => {
        setTimeout(() => { fs.unlinkSync(marker); process.exit(0) }, 50)
      })
      reply(note("discard on interrupt"))
      fs.writeFileSync(marker,"")
      setInterval(() => {},1000)
    } else {
      reply(note(fs.existsSync(marker) ? "overlap" : "ready"))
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
  const { directory, received } = fixture(t, "reply(); finish()")
  const jpeg = Buffer.from([255, 216, 255, 217])
  const runtime = new AgentRuntime({ providers,
    async toolImage(_, id) { assert.equal(id, "image"); return jpeg } })
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  demo.act({ function: "createTool", args: { id: "preview", execute: "async () => ({ imageId: 'image' })",
    description: "", input: {}, output: {} } })
  const action = demo.act({ function: "call", args: { tool: "@demo/tools/preview", input: {} } })
  await runtime.idle()
  const receipt = demo.attention().find(row => row.metadata.source === "@demo/stream[" + action + "]")!
  const req = demo.buildRequest(receipt.index + 1)
  const { thread, turn } = JSON.parse(readFileSync(received, "utf8"))
  assert.deepEqual(thread.dynamicTools, [])
  assert.doesNotMatch(JSON.stringify(turn.outputSchema), /@me\/tools\/computer/)
  assert.deepEqual(JSON.parse(turn.input[0].text), { attention: req.attention })
  assert(turn.input[1].text.includes("index " + receipt.index))
  assert.deepEqual(turn.input[2], { type: "image", url: "data:image/jpeg;base64," + jpeg.toString("base64") })
})

test("stream previews reach turn/start as labeled image inputs, not JSON buffers", async t => {
  const { directory, received } = fixture(t, "reply(); finish()")
  const runtime = new AgentRuntime({ async *streamModel() {} })
  t.after(() => runtime.stop())
  const demo = runtime.create(directory, [agent()])
  const req = demo.buildRequest()
  const jpeg = Buffer.from([255, 216, 255, 217])
  for await (const _ of streamCodex({ ...req, images: [{ index: 7, jpeg }] }, AbortSignal.timeout(5000))) {
    assert.fail("empty experiences should not produce output")
  }
  const { turn } = JSON.parse(readFileSync(received, "utf8"))
  assert.deepEqual(JSON.parse(turn.input[0].text), { attention: req.attention })
  assert.match(turn.input[1].text, /index 7/)
  assert.deepEqual(turn.input[2], { type: "image", url: "data:image/jpeg;base64," + jpeg.toString("base64") })
})
