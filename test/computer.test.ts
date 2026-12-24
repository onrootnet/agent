import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AgentRuntime, creation } from "../src/index.ts"
import { computer, definition } from "../src/computer.ts"

test("a computer owned by the caller needs no grant and cannot be shared through a grant", async t => {
  const root = mkdtempSync(join(tmpdir(), "rootnet-computer-"))
  const caller = "@me/@pi", target = caller + "/tools/computer"
  const adapter = computer({ root, caller, target, destination: "user@spare.invalid", identity: "/unused" })
  const rt = new AgentRuntime({ ...adapter, async *streamModel() {} })
  t.after(async () => { await rt.stop(); rmSync(root, { recursive: true, force: true }) })
  const me = rt.create(root, [creation({ type: "natural", id: "me", model: null })])
  me.act({ function: "create", args: [creation({ id: "pi", type: "artificial", model: { provider: "test", name: "silent" } })] })
  const pi = rt.get(caller)
  const index = pi.act({ function: "createTool", args: definition })
  assert(rt.canCallExternal(caller, target, definition.endpoint))
  assert(!rt.canCallExternal(caller, "@me/tools/computer", definition.endpoint))
  // Missing command reaches input validation without opening an ssh connection.
  const call = pi.act({ function: "call", args: { tool: target, input: {} }, reactToResult: false })
  await rt.idle()
  assert.match(JSON.stringify(pi.stream.read(call + 1).content), /command/)
  pi.act({ function: "grant", args: { to: me.address, permission: "call", target } })
  assert(rt.canCallExternal(me.address, target, definition.endpoint))
  const denied = me.act({ function: "call", args: { tool: target, input: {} }, reactToResult: false })
  await rt.idle()
  assert.deepEqual(me.stream.read(denied + 1).content, { error: "computer access denied" })
  pi.act({ function: "deleteTool", args: { index } })
  assert(!rt.canCallExternal(caller, target, definition.endpoint))
})

test("cross-agent computer access requires a current grant, the registered tool address, and the configured caller", async t => {
  const root = mkdtempSync(join(tmpdir(), "rootnet-computer-"))
  const caller = "@me/@pi", target = "@me/tools/computer"
  const adapter = computer({ root, caller, target, destination: "user@spare.invalid", identity: "/unused" })
  const rt = new AgentRuntime({ ...adapter, async *streamModel() {} })
  t.after(async () => { await rt.stop(); rmSync(root, { recursive: true, force: true }) })
  const me = rt.create(root, [creation({ type: "natural", id: "me", model: null })])
  for (const id of ["pi", "other"]) {
    me.act({ function: "create", args: [creation({ id, type: "artificial", model: { provider: "test", name: "silent" } })] })
  }
  me.act({ function: "createTool", args: definition })
  const pi = rt.get(caller), other = rt.get("@me/@other")
  const canCall = () => rt.canCallExternal(caller, target, definition.endpoint)
  const attempt = async (actor: typeof me, tool: string) => {
    // Invalid input ensures no connection can occur, even if a check regresses.
    const i = actor.act({ function: "call", args: { tool, input: {} }, reactToResult: false })
    await rt.idle()
    const result = actor.stream.read(i + 1)
    assert(result.metadata.failed)
    return result.content
  }
  assert(!canCall())
  assert.deepEqual(await attempt(pi, target), { error: "permission denied" })
  const index = me.act({ function: "grant", args: { to: caller, permission: "call", target } })
  assert(canCall())
  assert(!rt.canCallExternal(caller, target, "different"))
  assert.match(JSON.stringify(await attempt(pi, target)), /command/)
  pi.act({ function: "createTool", args: definition })
  assert.deepEqual(await attempt(pi, caller + "/tools/computer"), { error: "computer access denied" })
  me.act({ function: "grant", args: { to: other.address, permission: "call", target } })
  assert.deepEqual(await attempt(other, target), { error: "computer access denied" })
  me.act({ function: "revoke", args: { index } })
  assert(!canCall())
  assert.deepEqual(await attempt(pi, target), { error: "permission denied" })
})
