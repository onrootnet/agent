import { spawn } from "node:child_process"
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { z } from "zod"
import { assetImages, imageName } from "./assets.ts"
import type { ModelOutput, ModelRequest, ModelAdapter } from "../src/schema.ts"

export function codexPath() {
  const override = process.env.ROOTNET_CODEX
  const candidates = override ? [resolve(override)] : [
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean).map(dir => resolve(dir, "codex")),
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
  ]
  return candidates.find(path => {
    try { accessSync(path, constants.X_OK); return true }
    catch { return false }
  })
}

// Use the CLI's own sign-in. Never forward an API key, provider override or a
// parent session's environment to the model process.
function environment() {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ["HOME", "USER", "LOGNAME", "PATH", "LANG", "TMPDIR", "CODEX_HOME",
    "USERPROFILE", "SYSTEMROOT", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP"]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

// Each reaction gets a fresh isolated app-server thread. No MCP servers,
// built-in tools, local environment or previous thread history are inherited.
export type CodexRequest = ModelRequest & { images?: { index: number; jpeg: Buffer }[] }
type ThreadProbe = Pick<ModelRequest, "model"> & { checkOnly: true }

async function* run(executable: string, cwd: string, request: CodexRequest | ThreadProbe, signal: AbortSignal): AsyncGenerator<ModelOutput> {
  const { name, options } = request.model
  const effort = z.enum(["none", "minimal", "low", "medium", "high", "xhigh"]).optional().parse(options?.reasoning)
  const args = ["app-server", "--stdio", "-c", 'web_search="disabled"']
  for (const feature of ["apps", "plugins", "shell_tool", "hooks", "browser_use", "computer_use", "image_generation"]) {
    args.push("--disable", feature)
  }
  signal.throwIfAborted()
  const child = spawn(executable, args, { cwd, env: environment(), stdio: ["pipe", "pipe", "pipe"] })
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()))
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let killTimer: NodeJS.Timeout | undefined
  function stop() {
    if (killTimer || child.exitCode !== null || child.signalCode !== null) return
    child.kill("SIGTERM")
    killTimer = setTimeout(() => child.kill("SIGKILL"), 2000).unref()
  }
  let failure: Error | undefined
  function fail(error: Error) { failure = error; stop() }
  child.on("error", fail)
  child.stdin.on("error", fail)
  child.stderr.resume()
  signal.addEventListener("abort", stop, { once: true })
  function send(message: object) { child.stdin.write(JSON.stringify(message) + "\n") }
  let message: { id: string; text: string } | undefined
  const calls = new Set<string>()
  let expectedReply = 1
  let threadId: string | undefined, turnId: string | undefined
  try {
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "rootnet", version: "0.1.0" },
      capabilities: { experimentalApi: true, requestAttestation: false } } })
    for await (const line of lines) {
      signal.throwIfAborted()
      let packet
      try { packet = JSON.parse(line) } catch { throw Error("invalid codex protocol response") }
      const { id, method, params, result, error } = packet
      if (error) throw Error("codex request failed: " + error.message)
      if (!method) {
        if (id !== expectedReply || id > 3) throw Error("unexpected codex response")
        expectedReply++
        if (id === 1) {
          send({ method: "initialized" })
          send({ id: 2, method: "thread/start", params: {
            ephemeral: true, isolatedDynamicTools: true, environments: [],
            // Isolated tools require both fields.
            baseInstructions: "", developerInstructions: "",
            model: name === "default" ? undefined : name,
            dynamicTools: "checkOnly" in request ? [] : request.tools.map(tool => ({ type: "function", ...tool }))
          } })
        } else if (id === 2) {
          if (result?.isolatedDynamicTools !== true || !result.thread?.id) {
            throw Error("codex did not confirm isolated dynamic tools")
          }
          if ("checkOnly" in request) return
          threadId = result.thread.id
          const text = JSON.stringify({ attention: request.attention })
          const input: object[] = [{ type: "text", text, text_elements: [] }]
          for (const { index, jpeg } of request.images ?? []) {
            input.push({ type: "text", text: "image from attention index " + index, text_elements: [] },
              { type: "image", url: "data:image/jpeg;base64," + jpeg.toString("base64") })
          }
          send({ id: 3, method: "turn/start", params: { threadId, effort, input } })
        } else if (id === 3) {
          turnId = result?.turn?.id
          if (!turnId) throw Error("missing codex turn id")
        }
        continue
      }
      if (method === "error") throw Error(params.error?.message || "codex model error")
      if (id !== undefined && method !== "item/tool/call") throw Error("unexpected codex request: " + method)
      if (!["thread/tokenUsage/updated", "item/tool/call", "item/agentMessage/delta", "item/completed", "turn/completed"].includes(method)) continue
      if (!turnId || params.threadId !== threadId || (params.turnId ?? params.turn?.id) !== turnId) {
        throw Error("unexpected codex turn")
      }
      if (method === "thread/tokenUsage/updated") {
        const usage = params.tokenUsage
        yield { type: "usage", contextUsed: usage?.last?.totalTokens ?? null,
          contextWindow: usage?.modelContextWindow ?? null }
      } else if (method === "item/agentMessage/delta") {
        const { itemId, delta } = params
        if (typeof itemId !== "string" || typeof delta !== "string") throw Error("invalid message delta")
        message ??= { id: itemId, text: "" }
        if (message.id !== itemId) throw Error("overlapping codex messages")
        message.text += delta
        if (delta) yield { type: "thoughtDelta", text: delta }
      } else if (method === "item/tool/call") {
        if (id == null || params.namespace != null || typeof params.callId !== "string" || !params.callId || calls.has(params.callId)) {
          throw Error("invalid or duplicate model tool call")
        }
        calls.add(params.callId)
        yield { type: "call", name: params.tool, input: params.arguments }
        // Resuming the iterator confirms receipt only. Reactive results cancel the turn.
        send({ id, result: { success: true, contentItems: [{ type: "inputText", text: "received" }] } })
      } else if (method === "item/completed") {
        const item = params.item
        if (item.type === "agentMessage") {
          if (typeof item.text !== "string") throw Error("invalid model text")
          if (message && (message.id !== item.id || !item.text.startsWith(message.text))) {
            throw Error("inconsistent codex message")
          }
          // Some servers send only the complete item, or a final unstreamed suffix.
          const suffix = item.text.slice(message?.text.length ?? 0)
          message = undefined
          if (suffix) yield { type: "thoughtDelta", text: suffix }
          yield { type: "thoughtEnd" }
        } else if (item.type === "dynamicToolCall" && (item.status !== "completed" || item.success === false)) {
          throw Error("model tool call failed")
        }
      } else {
        if (params.turn.status !== "completed") throw Error(params.turn.error?.message || "codex turn failed")
        return
      }
    }
    signal.throwIfAborted()
    throw failure ?? Error("codex app server closed before completing the reaction")
  } finally {
    signal.removeEventListener("abort", stop)
    stop()
    await closed
    clearTimeout(killTimer)
  }
}

async function* withServer(request: CodexRequest | ThreadProbe, signal: AbortSignal): AsyncGenerator<ModelOutput> {
  if (request.model.provider !== "codex") throw Error("no adapter for " + request.model.provider)
  const executable = codexPath()
  if (!executable) throw Error("install codex or set ROOTNET_CODEX to the executable path")
  const directory = mkdtempSync(join(tmpdir(), "rootnet-codex-"))
  try {
    yield* run(executable, directory, request, signal)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

// Exercise the real thread handshake without sending agent data or starting a turn.
export async function checkCodexThread(signal: AbortSignal) {
  for await (const _ of withServer({ model: { provider: "codex", name: "default" },
    checkOnly: true }, signal)) throw Error("unexpected probe output")
}

export function streamCodex(request: CodexRequest, signal: AbortSignal) {
  return withServer(request, signal)
}

export const assetName = imageName
export const providers: Record<string, ModelAdapter> = {
  async *codex(request, signal, context) {
    const images = await assetImages(request.attention, context)
    const results = request.attention.filter(row => row.type === "observation" &&
      row.metadata.function === "call" && !row.metadata.failed && row.content &&
      typeof row.content === "object" && "imageId" in row.content).slice(-2)
    for (const { index } of results) {
      if (signal.aborted) return
      const jpeg = await context.image(index).catch(() => undefined)
      if (jpeg) images.push({ index, jpeg })
    }
    if (!signal.aborted) yield* streamCodex({ ...request, images }, signal)
  }
}
