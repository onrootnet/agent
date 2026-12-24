import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { streamCodex } from "./codex.ts"
import type { Adapters, ExternalTool, Json, ModelRequest } from "./schema.ts"

const configSchema = z.strictObject({
  root: z.string().startsWith("/"), caller: z.string().startsWith("@"),
  target: z.string().endsWith("/tools/computer"),
  destination: z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*$/),
  identity: z.string().startsWith("/")
})
type Config = z.infer<typeof configSchema>
const request = z.strictObject({
  command: z.string().min(1).max(100000).describe("zsh script; each call starts a fresh shell"),
  cwd: z.string().min(1).optional().describe("starting directory on the spare; defaults to the home directory"),
  timeout: z.int().min(1).max(3600).optional().describe("seconds, default 120"),
  image: z.string().min(1).optional().describe("path on the spare of an image to view after the command, relative to cwd")
})
const output = z.strictObject({
  stdout: z.string(), stderr: z.string(), exitCode: z.int(), timedOut: z.boolean(), truncated: z.boolean(),
  imageId: z.uuid().optional(), imageError: z.string().optional()
})

export const definition: ExternalTool = {
  id: "computer", endpoint: "rootnet:computer",
  description: "Run zsh on your dedicated Mac. Files persist. python3 and pip use your virtual environment with Playwright. " +
    "Use playwright.sync_api and chromium.launch(channel='chrome', chromium_sandbox=True, headless=False) for visible Chrome. " +
    "Use a dedicated browser profile. Save screenshots with page.screenshot(path=...) and pass image to see them. " +
    "The latest two image results in attention are attached. Output is limited to 32 KiB per stream. " +
    "Commands and output are recorded in your stream. Keep credentials out of both.",
  input: z.toJSONSchema(request) as Record<string, Json>,
  output: z.toJSONSchema(output) as Record<string, Json>
}

// Only the fixed runner is part of the remote command. Never pass a model
// string to a local shell, an SSH option, a host selector or a local path.
const runner = readFileSync(new URL("./computer.py", import.meta.url)).toString("base64")
const command = `/usr/bin/python3 -I -c 'import base64;exec(base64.b64decode("${runner}"))'`

async function run(config: Config, input: z.infer<typeof request>): Promise<string> {
  return new Promise((resolve, reject) => {
    const ssh = execFile("/usr/bin/ssh", [
      "-F", "/dev/null", "-T", "-i", config.identity, "-o", "IdentitiesOnly=yes",
      "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ForwardAgent=no",
      "-o", "ClearAllForwardings=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15",
      "-o", "ServerAliveCountMax=2", config.destination, command
    ], { timeout: ((input.timeout ?? 120) + 35) * 1000, maxBuffer: 8 * 1024 * 1024 },
    (error, stdout, stderr) => {
      if (error) reject(Error("computer connection or runner failed; check effects before retrying. " +
        stderr.trim().slice(-500)))
      else resolve(stdout)
    })
    ssh.stdin!.on("error", () => { /* execFile reports connection failures */ })
    ssh.stdin!.end(JSON.stringify(input))
  })
}

export function computer(config: Config): Adapters {
  configSchema.parse(config)
  const folder = join(config.root, ".runtime", "computer-images")
  function images(request: ModelRequest) {
    const items = []
    for (let i = request.attention.length - 1; i >= 0 && items.length < 2; i--) {
      const item = request.attention[i]!
      if (item.type !== "observation" || item.metadata.function !== "call" || item.metadata.failed) continue
      const result = output.safeParse(item.content)
      if (!result.success || !result.data.imageId) continue
      const path = join(folder, result.data.imageId + ".jpg")
      if (existsSync(path)) items.push({ index: item.index, jpeg: readFileSync(path) })
    }
    return items.reverse()
  }
  return {
    async callTool(tool, input, caller, target) {
      if (caller !== config.caller || target !== config.target || tool.endpoint !== definition.endpoint ||
          tool.id !== definition.id) throw Error("computer access denied")
      const raw = await run(config, request.parse(input))
      const { jpeg, ...fields } = output.omit({ imageId: true }).extend({ jpeg: z.string().optional() }).parse(JSON.parse(raw))
      if (!jpeg) return fields
      const imageId = randomUUID()
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      writeFileSync(join(folder, imageId + ".jpg"), Buffer.from(jpeg, "base64"), { flag: "wx", mode: 0o600 })
      return { ...fields, imageId }
    },
    streamModel(req, signal, context) {
      if (context.address !== config.caller || !context.canCall(config.target, definition.endpoint)) {
        return streamCodex(req, signal)
      }
      return streamCodex(req, signal, {
        callDescription: "Available tool: " + config.target + ". " + definition.description +
          " Input schema: " + JSON.stringify(definition.input),
        images: images(req)
      })
    }
  }
}

// Only host-side configuration can enable a computer for a specific tree.
export function configuredComputer(root: string) {
  const file = join(homedir(), ".config", "rootnet", "computer.json")
  if (!existsSync(file)) return
  const config = configSchema.parse(JSON.parse(readFileSync(file, "utf8")))
  if (root === config.root) return computer(config)
}
