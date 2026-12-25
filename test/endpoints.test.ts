import { test } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { AgentRuntime, creation } from "../src/index.ts"
import { endpoints } from "../src/endpoints.ts"

const tool = { id: "echo", endpoint: "rootnet:echo", description: "", input: {}, output: {} }

test("an endpoint cannot select a file or a network address", async () => {
  const { callTool } = endpoints("/unused")
  for (const endpoint of ["rootnet:../echo", "rootnet:echo/call", "file:///tmp/a", "http://localhost"]) {
    await assert.rejects(callTool({ ...tool, endpoint }, {}, "@me", "@me/tools/echo"), /unsupported/)
  }
})

test("the socket receives the real caller and target, and revocation blocks previews and calls", async t => {
  const dir = mkdtempSync(join(tmpdir(), "rpc-"))
  const requests: unknown[] = []
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const data = JSON.parse(body)
    requests.push([req.url, data])
    if (data.input === "invalid") {
      res.writeHead(400)
      return res.end(JSON.stringify({ error: "invalid input" }))
    }
    res.end(JSON.stringify(req.url === "/image" ? "YWJj" : { imageId: "pic" }))
  })
  const runtime = new AgentRuntime(endpoints(dir))
  t.after(async () => {
    await runtime.stop()
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  server.listen(join(dir, "echo.sock"))
  await once(server, "listening")
  const owner = runtime.create(join(dir, "owner"), [creation({ type: "natural", id: "owner", model: null })])
  const actor = runtime.create(join(dir, "actor"), [creation({ type: "artificial", id: "actor", model: null })])
  const caller = actor.address, target = owner.address + "/tools/echo"
  owner.act({ function: "createTool", args: tool })
  const grant = owner.act({ function: "grant", args: { permission: "call", target, to: caller } })
  const invoke = async (input: unknown) => {
    const index = actor.act({ function: "call", args: { tool: target, input } })
    await runtime.idle()
    return index + 1
  }
  const input = { caller: "@owner", value: 123 }
  const index = await invoke(input)
  assert.equal((await runtime.toolImage(actor, index))?.toString(), "abc")
  assert.deepEqual(requests, [
    ["/call", { caller, target, input }],
    ["/image", { caller, target, input: "pic" }]
  ])
  assert.deepEqual(actor.stream.read(await invoke("invalid")).content, { error: "invalid input" })
  owner.act({ function: "revoke", args: { index: grant } })
  await assert.rejects(runtime.toolImage(actor, index), /permission denied/)
  assert.deepEqual(actor.stream.read(await invoke({})).content, { error: "permission denied" })
  assert.equal(requests.length, 3)
})
