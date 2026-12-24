#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { serve } from "./host.ts"
import { AgentRuntime, memberDirectories } from "./runtime.ts"
import { creation, type Adapters } from "./schema.ts"
import { codexPath, streamCodex } from "./codex.ts"
import { providerFor } from "./providers.ts"
import { configuredComputer } from "./computer.ts"

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
const help = `rootnet ${version}

  rootnet init @name        create a natural agent
  rootnet [directory]       run the agent here and its descendants
  rootnet @root             run member trees with one natural agent

  -p, --port <number>       local port (default 4000, 0 for any free port)
      --adapters <file>     supply model providers or tool adapters
  -v, --version             print the installed version
  -h, --help                show this help

  rootnet init @me
  cd @me
  rootnet`

function initialize(directory: string) {
  const name = basename(directory)
  if (name === "@root") throw Error("create a member with rootnet init @root/@me")
  if (!/^@[\p{L}\p{N}_-]+$/u.test(name)) throw Error("choose an agent directory, e.g. rootnet init @me")
  if (existsSync(join(directory, "stream"))) throw Error("stream exists. run rootnet in " + directory)
  if (existsSync(join(dirname(directory), "stream", "lines.jsonl"))) {
    throw Error("use the parent's create action to add a subagent")
  }
  new AgentRuntime().create(directory, [creation({ type: "natural", id: name.slice(1), model: null })])
  console.log("created " + name + "\n\n  " + (directory === process.cwd() ? "" : "cd " + JSON.stringify(directory) + "\n  ") + "rootnet")
}

function lock(directory: string) {
  const file = join(directory, "stream", ".rootnet.pid")
  try {
    writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    const pid = Number(readFileSync(file, "utf8"))
    if (!Number.isSafeInteger(pid) || pid < 1) throw Error("invalid lock at " + file)
    try { process.kill(pid, 0) } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ESRCH") {
        unlinkSync(file)
        return lock(directory)
      }
      throw cause
    }
    throw Error("rootnet is already running here (pid " + pid + ")")
  }
  process.once("exit", () => {
    if (existsSync(file) && readFileSync(file, "utf8") === String(process.pid)) unlinkSync(file)
  })
}

async function loadAdapters(path: string | undefined): Promise<Adapters> {
  if (!path) return {}
  const { providers, streamModel, callTool, describe, images, onError } = await import(pathToFileURL(resolve(path)).href)
  if (!providers && !streamModel && !callTool) throw Error("export providers, streamModel or callTool from " + path)
  for (const fn of [streamModel, callTool, describe, images, onError, ...Object.values(providers ?? {})]) {
    if (fn !== undefined && typeof fn !== "function") throw Error("expected adapter functions in " + path)
  }
  return { providers, streamModel, callTool, describe, images, onError }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
    port: { type: "string", short: "p" },
    adapters: { type: "string" }
  } })
  if (values.help) return console.log(help)
  if (values.version) return console.log(version)
  const init = positionals[0] === "init"
  if (init) positionals.shift()
  if (positionals.length > 1) throw Error("expected one directory. see rootnet --help")
  const directory = resolve(positionals[0] ?? ".")
  if (init) return initialize(directory)
  const port = Number(values.port ?? 4000)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error("invalid port")
  if (!existsSync(directory) || (basename(directory) !== "@root" && !existsSync(join(directory, "stream", "lines.jsonl")))) {
    throw Error("no agent in " + directory + "\n  run rootnet init @me to create one")
  }
  const path = realpathSync(directory)
  if (existsSync(join(dirname(path), "stream", "lines.jsonl"))) {
    throw Error("start rootnet at the root of this tree to preserve agent addresses")
  }
  for (const member of memberDirectories(path)) lock(member)
  const module = values.adapters ?? process.env.ROOTNET_ADAPTERS
  const adapters = module ? await loadAdapters(module) : configuredComputer(path) ?? {}
  const host = await serve(path, port, adapters)
  console.log("\n  rootnet " + version + "\n")
  const width = Math.max(...host.agents.map(a => [...a.address].length)) + 4
  for (const a of host.agents) {
    let status = a.active ? "active" : "retired"
    if (a.active && a.type === "artificial") {
      const provider = providerFor(adapters, a.model!.provider)
      status = !provider ? "no model adapter" : provider !== streamCodex ? "resting"
        : codexPath() ? "resting · codex" : "codex not found"
    }
    console.log("  " + a.address.padEnd(width) + status)
  }
  const clientDir = relative(process.cwd(), host.directory) || "."
  console.log("\n  run rootnet-client from " + clientDir + "\n\n  ctrl+c to stop\n")
  let stopping = false
  async function stop() {
    if (stopping) return
    stopping = true
    const timer = setTimeout(() => process.exit(1), 5000).unref()
    await host.close()
    clearTimeout(timer)
    console.log("  stopped")
  }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
}

main().catch(error => {
  const message = error.code === "EADDRINUSE" ? "port in use. try rootnet --port 0" : error.message
  console.error("rootnet: " + message)
  process.exitCode = 1
})
