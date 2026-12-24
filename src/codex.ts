import { spawn } from "node:child_process"
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { z } from "zod"
import { actionSchema, type Action, type ModelOutput, type ModelRequest } from "./schema.ts"

// Provider functions describe actions. Only the runtime can execute them.
// Function parameters must be objects, so arrays and the tool union use an
// args field. Common actions such as message take their fields directly.
const functions = actionSchema.options.map(action => {
  const { args, reactToResult } = action.shape
  const name = action.shape.function.value
  const flat = args instanceof z.ZodObject
  const params = flat ? args.extend({ reactToResult }) : z.strictObject({ args, reactToResult })
  const { $schema, ...inputSchema } = z.toJSONSchema(params)
  const spec = { type: "function", name, description: action.description ?? "rootnet action " + name, inputSchema }
  return { spec, flat, params }
})

function decodeAction(name: string, input: unknown): Action {
  const tool = functions.find(t => t.spec.name === name)
  if (!tool) throw Error("unknown model function")
  const parsed = tool.params.safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!
    throw new Error("invalid " + name + " arguments at " + (issue.path.join(".") || "root") + " (" + issue.code + ")")
  }
  const { reactToResult, ...fields } = parsed.data
  // Only non-object actions have an args wrapper in the provider schema.
  const args = !tool.flat && "args" in fields ? fields.args : fields
  return actionSchema.parse({ function: name, args,
    ...(reactToResult === undefined ? {} : { reactToResult }) })
}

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
type Extras = { callDescription?: string; images?: { index: number; jpeg: Buffer }[] }

type ThreadProbe = Pick<ModelRequest, "model" | "system"> & { checkOnly: true }

async function run(executable: string, cwd: string, request: ModelRequest | ThreadProbe, signal: AbortSignal, extras: Extras) {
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
  const outputs: ModelOutput[] = []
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
            // Isolated tools require both fields. All reaction guidance lives in request.system.
            baseInstructions: request.system, developerInstructions: "",
            model: name === "default" ? undefined : name,
            dynamicTools: functions.map(({ spec }) => spec.name === "call" && extras.callDescription
              ? { ...spec, description: spec.description + "\n" + extras.callDescription } : spec)
          } })
        } else if (id === 2) {
          if (result?.isolatedDynamicTools !== true || !result.thread?.id) {
            throw Error("codex did not confirm isolated dynamic tools")
          }
          if ("checkOnly" in request) return outputs
          threadId = result.thread.id
          const text = JSON.stringify({ conditioning: request.conditioning, attention: request.attention })
          const input: object[] = [{ type: "text", text, text_elements: [] }]
          for (const { index, jpeg } of [...(extras.images ?? []), ...(request.images ?? [])]) {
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
      if (method !== "item/tool/call" && method !== "item/completed" && method !== "turn/completed") continue
      if (!turnId || params.threadId !== threadId || (params.turnId ?? params.turn?.id) !== turnId) {
        throw Error("unexpected codex turn")
      }
      if (method === "item/tool/call") {
        if (id == null || params.namespace != null || typeof params.callId !== "string" || !params.callId || calls.has(params.callId)) {
          throw Error("invalid or duplicate model tool call")
        }
        const action = decodeAction(params.tool, params.arguments)
        calls.add(params.callId)
        outputs.push({ type: "action", action })
        send({ id, result: { success: true, contentItems: [{ type: "inputText", text: "queued for rootnet" }] } })
      } else if (method === "item/completed") {
        const item = params.item
        if (item.type === "agentMessage") {
          if (typeof item.text !== "string") throw Error("invalid model text")
          if (item.text) outputs.push({ type: "thoughtDelta", text: item.text }, { type: "thoughtEnd" })
        } else if (item.type === "dynamicToolCall" && (item.status !== "completed" || item.success === false)) {
          throw Error("model tool call failed")
        }
      } else {
        if (params.turn.status !== "completed") throw Error(params.turn.error?.message || "codex turn failed")
        return outputs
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

async function withServer(request: ModelRequest | ThreadProbe, signal: AbortSignal, extras: Extras) {
  if (request.model.provider !== "codex") throw Error("no adapter for " + request.model.provider)
  const executable = codexPath()
  if (!executable) throw Error("install codex or set ROOTNET_CODEX to the executable path")
  const directory = mkdtempSync(join(tmpdir(), "rootnet-codex-"))
  try {
    return await run(executable, directory, request, signal, extras)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

// Exercise the real thread handshake without sending agent data or starting a turn.
export async function checkCodexThread(signal: AbortSignal) {
  await withServer({ model: { provider: "codex", name: "default" },
    system: "rootnet compatibility check", checkOnly: true }, signal, {})
}

export async function* streamCodex(request: ModelRequest, signal: AbortSignal, extras: Extras = {}): AsyncGenerator<ModelOutput> {
  // Validate the entire turn before exposing any actions to the runtime.
  for (const output of await withServer(request, signal, extras)) {
    if (signal.aborted) return
    yield output
  }
}
