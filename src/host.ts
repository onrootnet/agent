import { randomBytes } from "node:crypto"
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { once } from "node:events"
import { split } from "./stream.ts"
import { AgentRuntime } from "./runtime.ts"
import { actionSchema, type Action, type Adapters } from "./schema.ts"

async function body(request: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 1024 * 1024) throw Error("request exceeds 1 mb")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString()
}

/** The browser acts only as the natural agent at the root of this tree. */
export async function serve(directory: string, port: number, adapters: Adapters) {
  const runtime = new AgentRuntime(adapters)
  const token = randomBytes(32).toString("base64url")
  const watchers = new Set<ServerResponse>()
  // A connection can hold a listen action open. Multiple tabs share the same
  // index, and subscriptions created independently never belong to a tab.
  const temporaryListeners = new Map<number, number>()
  function hold(res: ServerResponse, action: Extract<Action, { function: "listen" }>) {
    const existing = agent.subscriptions.find(s => s.event === action.args.event)
    const index = existing?.index ?? agent.act(action, "connection")
    if (!agent.metadata.subscriptions.includes(index) || (existing && !temporaryListeners.has(index))) return index
    temporaryListeners.set(index, (temporaryListeners.get(index) ?? 0) + 1)
    res.once("close", () => {
      const remaining = temporaryListeners.get(index)! - 1
      if (remaining) {
        temporaryListeners.set(index, remaining)
        return
      }
      temporaryListeners.delete(index)
      if (agent.active && agent.metadata.subscriptions.includes(index)) {
        try { agent.act({ function: "unlisten", args: { index } }) }
        catch (error) { runtime.report(error, agent.address) }
      }
    })
    return index
  }

  let host: string

  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Referrer-Policy", "no-referrer")
    res.setHeader("Content-Security-Policy",
      "default-src 'none'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
    function json(status: number, data: unknown) {
      res.writeHead(status, { "Content-Type": "application/json" })
      res.end(JSON.stringify(data))
    }
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== "http://" + host)) {
      return json(403, { error: "invalid origin" })
    }
    if (req.headers.authorization !== "Bearer " + token) return json(401, { error: "unauthorized" })
    try {
      const url = new URL(req.url!, "http://" + host)
      if (req.method === "GET" && url.pathname === "/api/session") {
        return json(200, { address: agent.address, type: agent.type, active: agent.active,
          subagents: runtime.inspect(agent, agent.address + "/subagents"),
          subscriptions: agent.subscriptions.map(s => s.event), end: agent.stream.length - 1 })
      }
      if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/events") {
        let preview: (() => void) | undefined
        if (req.method === "POST") {
          const action = actionSchema.parse(JSON.parse(await body(req)))
          if (action.function !== "listen" || action.args.revisitExperienceAt !== undefined ||
              split(action.args.event).resource !== "events/experience/end") throw Error("expected an experience listener")
          if (res.destroyed) return
          const index = hold(res, action)
          if (!agent.metadata.subscriptions.includes(index)) {
            return json(403, agent.stream.read(index + 1).content)
          }
          // Drafts travel only to this authorized browser. They never enter the
          // event bus, which would create observations and trigger reactions.
          if (url.searchParams.get("thoughts") === "1") {
            const owner = runtime.get(split(action.args.event).owner)
            preview = () => {
              let previous = -1, offset = 0
              const off = owner.watchThought(({ index: position, timestamp, text }) => {
                if (!runtime.canPreview(agent, owner, index)) {
                  previous = -1
                  return
                }
                const delta = text.slice(previous === position ? offset : 0)
                previous = position
                offset = text.length
                res.write("data: " + JSON.stringify({ index: position, timestamp, delta }) + "\n\n")
                if (res.writableLength > 1024 * 1024) res.destroy()
              })
              res.once("close", off)
            }
          }
        }
        const target = url.searchParams.get("activity")
        let activity = "offline"
        if (target && agent.metadata.subagents.some(id => agent.address + "/@" + id === target)) {
          const child = runtime.get(target)
          if (child.active && ["start", "end"].every(boundary => {
            const event = target + "/events/react/" + boundary
            const index = hold(res, { function: "listen", args: { event } })
            return agent.metadata.subscriptions.includes(index)
          })) activity = child.reacting ? "active" : "idle"
        }
        // The first frame is always the cursor. A reconnect also gets the current draft.
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" })
        watchers.add(res)
        res.on("close", () => watchers.delete(res))
        res.write("data: " + (agent.stream.length - 1) + "\n\n")
        if (target !== null) res.write("data: " + JSON.stringify({ activity }) + "\n\n")
        preview?.()
        return
      }
      // Browser reads (/read, /resolve, /stream) don’t issue look actions. A fetch
      // can include rows the viewer never sees. Recording each page or retry would
      // also append an action and result just for scrolling through old history.
      // Reads of other agents still require the same permissions as look.
      if (req.method === "GET" && url.pathname === "/api/read") {
        const targets = url.searchParams.getAll("target")
        const target = targets[0] ?? ""
        if (targets.length !== 1 || !/^(?:attention|stream\[(?:\d+(?:-\d+)?|-[1-9]\d*:)\])$/.test(split(target).resource)) {
          throw Error("expected a stream range or attention")
        }
        const address = runtime.lookup(agent, target)
        if (!address) throw Error("unknown target")
        return json(200, runtime.inspect(agent, address, { readers: [], path: [], budget: { bytes: 64 * 1024 * 1024 } }))
      }
      if (req.method === "GET" && url.pathname === "/api/resolve") {
        const values = url.searchParams.getAll("index")
        const index = Number(values[0])
        if (values.length !== 1 || !/^\d+$/.test(values[0]!) ||
            !Number.isSafeInteger(index) || index >= agent.stream.length) throw Error("invalid index")
        return json(200, agent.resolve([index])[0])
      }
      if (req.method === "GET" && url.pathname === "/api/stream") {
        const end = agent.stream.length - 1
        const after = Number(url.searchParams.get("after") ?? Math.max(-1, end - 100))
        if (!Number.isSafeInteger(after) || after < -1 || after > end) throw Error("invalid cursor")
        const last = Math.min(end, after + 100)
        const entries = Array.from({ length: last - after }, (_, i) => {
          const index = after + i + 1
          return { index, ...agent.stream.read(index) }
        })
        return json(200, { address: agent.address, type: agent.type, active: agent.active, entries, last, end })
      }
      if (req.method === "POST" && (url.pathname === "/api/thought" || url.pathname === "/api/action")) {
        if (!agent.active || agent.type !== "natural") return json(403, { error: "read only" })
        const input = await body(req)
        const expected = url.searchParams.getAll("expectedIndex")
        if (expected.length) {
          if (expected.length !== 1 || !/^\d+$/.test(expected[0]!) || !Number.isSafeInteger(Number(expected[0]))) {
            throw Error("invalid expected index")
          }
          if (Number(expected[0]) !== agent.stream.length) return json(409, { error: "stream advanced" })
        }
        let index: number
        if (url.pathname === "/api/thought") {
          if (!input.trim()) throw Error("empty thought")
          index = agent.thought(input)
        } else {
          const parsed = actionSchema.safeParse(JSON.parse(input))
          if (!parsed.success) throw Error("invalid action: " + parsed.error.issues[0]?.message)
          index = agent.act(parsed.data)
        }
        return json(201, { index })
      }
      return json(404, { error: "unknown route" })
    } catch (error) {
      return json(400, { error: error instanceof Error ? error.message : "invalid input" })
    }
  })

  server.listen(port, "127.0.0.1")
  await once(server, "listening")
  const socket = server.address()
  if (!socket || typeof socket === "string") throw Error("missing local port")
  host = "127.0.0.1:" + socket.port

  // An unsuccessful bind must not consume overdue time subscriptions.
  const agent = (() => {
    try { return runtime.open(directory) }
    catch (error) { server.close(); throw error }
  })()

  const file = join(agent.stream.directory, ".rootnet.json")
  const descriptor = JSON.stringify({ pid: process.pid, port: socket.port, token, address: agent.address }) + "\n"
  function cleanup() {
    try {
      if (readFileSync(file, "utf8") === descriptor) unlinkSync(file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
  const temporary = file + "." + randomBytes(12).toString("hex")
  try {
    if (agent.type !== "natural") throw Error("expected a natural agent")
    // A killed host may not have received the last connection's close event.
    for (const index of agent.metadata.subscriptions) {
      if (agent.stream.read(index).metadata.temporary) agent.act({ function: "unlisten", args: { index } })
    }
    writeFileSync(temporary, descriptor, { flag: "wx", mode: 0o600 })
    renameSync(temporary, file)
  } catch (error) {
    server.close()
    await runtime.stop()
    try { unlinkSync(temporary) } catch {}
    throw error
  }
  process.once("exit", cleanup)
  agent.onAppend = index => {
    for (const watcher of watchers) {
      if (!watcher.write("data: " + index + "\n\n")) watcher.destroy()
    }
  }
  return {
    directory: agent.stream.directory,
    url: "http://" + host + "/#" + token,
    agents: runtime.list(),
    async close() {
      process.off("exit", cleanup)
      cleanup()
      agent.onAppend = undefined
      const closed = new Promise<void>(resolve => server.close(() => resolve()))
      server.closeAllConnections()
      await closed
      await runtime.stop()
    }
  }
}
