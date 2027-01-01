import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { statSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import { createInterface } from "node:readline"
import { AgentRuntime, creation } from "../src/index.ts"
import { serve } from "../src/host.ts"

const cli = process.env.ROOTNET_CLI ?? fileURLToPath(new URL("../src/cli.ts", import.meta.url))
function command(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" })
}

test("init refuses to overwrite an existing stream", t => {
  const cwd = mkdtempSync(join(tmpdir(), "rootnet-cli-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  assert.match(command(cwd, "--help").stdout, /rootnet init/)
  assert.match(command(cwd, "-v").stdout, /^\d+\.\d+\.\d+/)
  assert.match(command(cwd).stderr, /no agent/)
  assert.equal(command(cwd, "init", "@me").status, 0)
  const path = join(cwd, "@me/stream/lines.jsonl")
  const lines = readFileSync(path, "utf8")
  assert.equal(JSON.parse(lines).content.id, "me")
  assert.equal(command(cwd, "init", "@me").status, 1)
  assert.equal(readFileSync(path, "utf8"), lines)
})

test("local host authenticates, runs an adapter, shuts down and reopens the tree", { timeout: 15000 }, async t => {
  const cwd = mkdtempSync(join(tmpdir(), "rootnet-cli-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const network = join(cwd, "@root")
  const dir = join(network, "@me")
  command(cwd, "init", "@root/@me")
  writeFileSync(join(cwd, "adapter.mjs"), `
    export async function* streamModel() {
      yield { type: "thoughtDelta", text: "hello" }
      yield { type: "thoughtEnd" }
    }
  `)
  for (const restart of [false, true]) {
    const child = spawn(process.execPath, [cli, "--port", "0", "--adapters", join(cwd, "adapter.mjs")],
      { cwd: restart ? network : dir })
    const exit = once(child, "exit")
    t.after(() => { if (child.exitCode === null) child.kill() })
    let errors = "", output = ""
    child.stderr.on("data", data => errors += data)
    for await (const line of createInterface({ input: child.stdout })) {
      output += line + "\n"
      if (line.includes("run rootnet-client")) break
    }
    assert.match(output, /run rootnet-client/, errors)
    const descriptor = join(dir, ".rootnet.json")
    assert.equal(statSync(descriptor).mode & 0o777, 0o600)
    const { pid, address, port, token } = JSON.parse(readFileSync(descriptor, "utf8"))
    assert.equal(pid, child.pid)
    assert.equal(address, "@me")
    assert.equal(output.includes(token), false)
    const headers = { authorization: "Bearer " + token }
    const url = new URL("http://127.0.0.1:" + port)
    const api = url.origin + "/api/"
    assert.equal((await fetch(api + "stream")).status, 401)
    assert.equal((await fetch(api + "stream", { headers: { ...headers, origin: "https://example.org" } })).status, 403)
    assert.equal((await fetch(url.origin, { headers })).status, 404)
    if (!restart) {
      assert.match(command(dir, "--port", "0").stderr, /already running/)
      const thought = await fetch(api + "thought", { headers, method: "POST", body: "test" })
      assert.equal(thought.status, 201)
      assert.deepEqual(await thought.json(), { index: 1 })
      const edit = await fetch(api + "action", { headers, method: "POST",
        body: JSON.stringify({ function: "editExperience", args: { index: 1, content: "changed" } }) })
      assert.equal(edit.status, 400)
      const look = await fetch(api + "action", { headers, method: "POST",
        body: JSON.stringify({ function: "look", args: { target: "@me/stream[-1:]" } }) })
      assert.deepEqual(await look.json(), { index: 2 })
      const resolve = api + "resolve?index=3"
      assert.equal((await fetch(resolve)).status, 401)
      for (const param of ["", "?index=", "?index=-1", "?index=0.1", "?index=4", "?index=1&index=2"]) {
        assert.equal((await fetch(api + "resolve" + param, { headers })).status, 400)
      }
      const entry = await (await fetch(resolve, { headers })).json()
      assert.deepEqual(entry.content, { reference: "@me/stream[1-1]" })
      assert.equal(entry.resolved[0].content, "test")
      const page = await (await fetch(api + "stream", { headers })).json()
      assert.equal(page.end, 3)
      assert(!("resolved" in page.entries[3]))
      const append = (index: string | number) => fetch(api + "thought?expectedIndex=" + index, { headers, method: "POST", body: "next" })
      for (const invalid of ["", "1.5", "-1", "4&expectedIndex=4", "99999999999999999"]) {
        assert.equal((await append(invalid)).status, 400)
      }
      assert.equal((await append(3)).status, 409)
      assert.deepEqual(await (await append(4)).json(), { index: 4 })
      assert.equal((await append(4)).status, 409)
      assert.equal((await (await fetch(api + "stream", { headers })).json()).end, 4)
      const body = JSON.stringify({ function: "createSubagent", args: [
        creation({ type: "artificial", id: "π", model: { provider: "mock", name: "demo" } })
      ] })
      const create = (index: string | number) => fetch(api + "action?expectedIndex=" + index, { headers, method: "POST", body })
      assert.equal((await create("5&expectedIndex=5")).status, 400)
      assert.equal((await create(4)).status, 409)
      assert(!existsSync(join(dir, "@π")))
      const accepted = await create(5)
      assert.equal(accepted.status, 201)
      assert.deepEqual(await accepted.json(), { index: 5 })
    } else {
      assert.match(output, /@me\/@π +resting/)
      assert.doesNotMatch(output, /@root\//)
      assert.match(command(dir, "--port", "0").stderr, /already running/)
      assert.match(await (await fetch(api + "stream", { headers })).text(), /"content":"test"/)
    }
    child.kill("SIGTERM")
    assert.equal((await exit)[0], 0, errors)
    assert(!existsSync(join(dir, "stream/.rootnet.pid")))
    assert(!existsSync(descriptor))
    const lines = readFileSync(join(dir, "@π/stream/lines.jsonl"), "utf8").trim().split("\n")
    assert.equal(lines.length, 4)
    assert.equal(JSON.parse(lines[2]!).content, "hello")
  }
})

test("browser reads check current grants without recording actions or results", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "rootnet-read-"))
  const root = join(cwd, "@root")
  const setup = new AgentRuntime()
  setup.create(join(root, "@me"), [creation({ id: "me", type: "natural", model: null })])
  setup.create(join(root, "@other"), [creation({ id: "other", type: "artificial", model: null })])
  await setup.stop()
  const host = await serve(root, 0, {})
  t.after(async () => { await host.close(); rmSync(cwd, { recursive: true, force: true }) })
  const { origin, hash } = new URL(host.url)
  const headers = { authorization: "Bearer " + hash.slice(1) }
  const read = (target: string) => fetch(origin + "/api/read?" + new URLSearchParams({ target }), { headers })
  const me = host.agents.find(a => a.address === "@me")!
  const other = host.agents.find(a => a.address === "@other")!
  const target = "@other/stream[0]"
  const index = other.act({ function: "grant", args: { to: me.address, permission: "look", target } })
  assert.deepEqual(await (await read(target)).json(), other.resolve([0]))
  for (const denied of ["@other/stream[0-1]", "@other/stream[-2:]", "@other/attention"]) {
    assert.deepEqual(await (await read(denied)).json(), { error: "permission denied" })
  }
  other.act({ function: "revoke", args: { index } })
  assert.deepEqual(await (await read(target)).json(), { error: "permission denied" })
  assert.equal((await read("@me/tools")).status, 400)
  assert.equal(me.stream.length, 1)
  assert.equal(other.stream.length, 3)
})

test("activity follows open connections, not page loads or individual tabs", { timeout: 10000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "rootnet-activity-"))
  const setup = new AgentRuntime({ async *streamModel() {} })
  const root = setup.create(dir, [creation({ id: "me", type: "natural", model: null })])
  root.act({ function: "createSubagent", args: [
    creation({ id: "π", type: "artificial", model: { provider: "mock", name: "demo" } })
  ] })
  await setup.idle()
  await setup.stop()
  const gate = Promise.withResolvers<void>()
  const host = await serve(dir, 0, { onError() {}, async *streamModel() {
    await gate.promise
    throw Error("provider unavailable")
  } })
  t.after(async () => { gate.resolve(); await host.close(); rmSync(dir, { recursive: true, force: true }) })
  const { origin, hash } = new URL(host.url)
  const headers = { authorization: "Bearer " + hash.slice(1) }
  const [me, pi] = host.agents as [typeof root, typeof root]
  const start = pi.address + "/events/react/start", end = pi.address + "/events/react/end"
  const visit = pi.address + "/events/experience/end"
  const events = () => me.subscriptions.map(s => s.event)
  async function tab(activity: string, expected: string, visiting = false) {
    const url = origin + "/api/events?" + new URLSearchParams({ activity, thoughts: "1" })
    const controller = new AbortController()
    const response = await fetch(url, { headers, signal: controller.signal, ...(visiting && {
      method: "POST", body: JSON.stringify({ function: "listen", args: { event: visit } })
    }) })
    assert.equal(response.status, 200)
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    let data = ""
    while (data.split("\n\n").length < 3) {
      const chunk = await reader.read()
      assert(!chunk.done)
      data += chunk.value
    }
    assert.deepEqual(data.split("\n\n").slice(0, 2).map(frame => JSON.parse(frame.slice(6))),
      [me.stream.length - 1, { activity: expected }])
    return () => controller.abort()
  }
  async function until(done: () => boolean) {
    while (!done()) await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal((await fetch(origin + "/api/tree", { headers })).status, 404)
  const missing = await tab("@other/@π", "offline")
  missing()
  assert.deepEqual(events(), [])
  const first = await tab(pi.address, "idle")
  assert.deepEqual(events(), [start, end])
  assert(me.subscriptions.every(s => me.stream.read(s.index).metadata.temporary))
  const before = me.stream.length
  pi.observe("begin")
  await until(() => me.stream.length > before)
  assert.equal(me.stream.read(before).metadata.source, start)
  const second = await tab(pi.address, "active", true)
  assert.deepEqual(events(), [start, end, visit])
  second()
  await until(() => !events().includes(visit))
  assert.deepEqual(events(), [start, end])
  const next = me.stream.length
  gate.resolve()
  await until(() => me.stream.length > next)
  assert.equal(me.stream.read(next).metadata.source, end)
  assert.deepEqual(me.stream.read(next).content, { interrupted: false, failed: true, error: "provider unavailable" })
  first()
  await until(() => !events().length)
  const closed = me.stream.length
  const previous = pi.stream.length
  pi.observe("while closed")
  await until(() => pi.stream.length >= previous + 3)
  assert.equal(me.stream.length, closed)
  const permanent = me.act({ function: "listen", args: { event: start } })
  const last = await tab(pi.address, "idle")
  last()
  await until(() => events().length === 1)
  assert.deepEqual(me.metadata.subscriptions, [permanent])
})

test("a restarted host releases only abandoned connection subscriptions", async t => {
  const dir = mkdtempSync(join(tmpdir(), "rootnet-restart-"))
  const setup = new AgentRuntime()
  const me = setup.create(dir, [creation({ id: "me", type: "natural", model: null })])
  me.act({ function: "createSubagent", args: [creation({ id: "child", type: "artificial", model: null })] })
  const permanent = me.act({ function: "listen", args: { event: "@me/@child/events/ready" } })
  for (const name of ["react/start", "react/end", "experience/end"]) {
    me.act({ function: "listen", args: { event: "@me/@child/events/" + name } }, "connection")
  }
  await setup.stop()
  assert.equal(me.subscriptions.length, 4)
  const host = await serve(dir, 0, {})
  t.after(async () => { await host.close(); rmSync(dir, { recursive: true, force: true }) })
  const restored = host.agents[0]!
  assert.deepEqual(restored.metadata.subscriptions, [permanent])
  assert.equal(restored.stream.length, me.stream.length + 3)
})
