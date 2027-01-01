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

test("tree reads report live reactions and replayed failures only within the natural agent's tree", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "rootnet-tree-"))
  const root = join(cwd, "@root")
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const setup = new AgentRuntime({
    onError() {},
    async *streamModel() { throw Error("provider unavailable") }
  })
  const me = setup.create(join(root, "@me"), [creation({ id: "me", type: "natural", model: null })])
  setup.create(join(root, "@me2"), [creation({ id: "me2", type: "artificial", model: null })])
  me.act({ function: "createSubagent", args: [
    creation({ id: "a", type: "artificial", model: { provider: "mock", name: "demo" } })
  ] })
  await setup.idle()
  const child = setup.get("@me/@a")
  child.act({ function: "createSubagent", args: [creation({ id: "b", type: "artificial", model: null })] })
  child.act({ function: "retireSubagent", args: { target: "@me/@a/@b" } })
  await setup.stop()

  const gate = Promise.withResolvers<void>()
  const host = await serve(root, 0, { async *streamModel() { await gate.promise } })
  t.after(async () => { gate.resolve(); await host.close() })
  const { origin, hash } = new URL(host.url)
  const url = origin + "/api/tree"
  const headers = { authorization: "Bearer " + hash.slice(1) }
  const tree = async () => (await fetch(url, { headers })).json()
  const lengths = () => host.agents.map(a => a.stream.length)
  const before = lengths()
  assert.equal((await fetch(url)).status, 401)
  const expected = [
    { address: "@me", active: true, reacting: false, failed: false },
    { address: "@me/@a", active: true, reacting: false, failed: true },
    { address: "@me/@a/@b", active: false, reacting: false, failed: false }
  ]
  assert.deepEqual(await tree(), expected)
  assert.deepEqual(lengths(), before)
  const live = host.agents.find(a => a.address === child.address)!
  live.observe("retry")
  expected[1]!.reacting = true
  assert.deepEqual(await tree(), expected)
  gate.resolve()
  expected[1]!.reacting = false
  expected[1]!.failed = false
  assert.deepEqual(await tree(), expected)
})
