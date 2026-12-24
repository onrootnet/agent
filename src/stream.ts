import { createHash, randomUUID } from "node:crypto"
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync,
  renameSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { creationSchema, experienceSchema, type Action, type Creation, type Experience } from "./schema.ts"
import { timePrefix } from "./time.ts"

export function emptyMetadata() {
  return {
    offsets: [] as number[], bytes: 0,
    creation: 0, model: 0, attention: null as number | null, lifecycle: null as number | null,
    redirect: null as string | null,
    conditioning: [] as number[], authority: [] as number[], subscriptions: [] as number[],
    latestEvents: {} as Record<string, number>, completedCalls: {} as Record<string, number>,
    tools: [] as number[], subagents: [] as number[], pointers: Object.create(null) as Record<string, number>
  }
}
export type AgentMetadata = ReturnType<typeof emptyMetadata>

// Pure projection. Replay must never dispatch a call or consult another agent.
export function updateMetadata(m: AgentMetadata, entry: Experience, index: number) {
  if (entry.metadata.rejected || entry.metadata.failed) return
  if (entry.type === "observation") {
    const { function: fn, subscription } = entry.metadata
    if (fn === "retire" || fn === "activate") m.lifecycle = index
    // The delivery itself closes a time subscription, including during replay.
    const delivered = fn === "emit" && entry.metadata.source?.startsWith(timePrefix)
    if (fn === "emit" && !delivered && entry.metadata.source && !entry.metadata.redacted) {
      m.latestEvents[entry.metadata.source] = index
    }
    if (subscription && (fn === "revoke" || delivered)) {
      m.subscriptions = m.subscriptions.filter(i => i !== subscription)
    }
    return
  }
  if (entry.type !== "action") return
  const a = entry.content
  switch (a.function) {
    case "redirect": m.redirect = a.args.to; break
    case "point":
      if (a.args.index === null) delete m.pointers[a.args.name]
      else m.pointers[a.args.name] = a.args.index
      break
    case "updateAttention": m.attention = index; break
    case "updateModel": m.model = index; break
    case "addConditioning": m.conditioning.push(index); break
    case "removeConditioning": m.conditioning = m.conditioning.filter(i => i !== a.args.index); break
    case "grant": m.authority.push(index); break
    case "revoke": m.authority = m.authority.filter(i => i !== a.args.index); break
    case "listen": m.subscriptions.push(index); break
    case "unlisten": m.subscriptions = m.subscriptions.filter(i => i !== a.args.index); break
    case "createTool": m.tools.push(index); break
    case "updateTool": m.tools = m.tools.map(i => i === a.args.index ? index : i); break
    case "deleteTool": m.tools = m.tools.filter(i => i !== a.args.index); break
    case "create": m.subagents.push(index); break
  }
}

function replace(path: string, data: string) {
  const temp = path + "." + randomUUID()
  writeFileSync(temp, data, { flag: "wx", mode: 0o600, flush: true })
  renameSync(temp, path)
}

function stamp(path: string) {
  const s = statSync(path, { bigint: true })
  return [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":")
}

function checksum(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

export class Stream {
  readonly directory: string
  private readonly file: string
  private readonly cache: string
  private version: string
  private state = emptyMetadata()
  readonly first: Creation

  constructor(directory: string, initial?: Experience[]) {
    this.directory = directory
    const folder = join(directory, "stream")
    this.file = join(folder, "lines.jsonl")
    this.cache = join(folder, "metadata.json")
    if (initial) {
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      const text = initial.map(line => JSON.stringify(line) + "\n").join("")
      writeFileSync(this.file, text, { flag: "wx", mode: 0o600, flush: true })
    }
    this.version = stamp(this.file)
    if (initial || !this.loadMetadata()) this.rebuild()
    this.first = creationSchema.parse(this.read(0))
  }

  get length() { return this.state.offsets.length }
  get metadata(): Readonly<AgentMetadata> { return this.state }

  private loadMetadata() {
    try {
      const { version, metadata, digest } = JSON.parse(readFileSync(this.cache, "utf8"))
      if (metadata?.creation !== 0 || version !== this.version || digest !== checksum(metadata)) return false
      if (!metadata.pointers || !metadata.latestEvents || !metadata.completedCalls || !("redirect" in metadata)) return false
      Object.setPrototypeOf(metadata.pointers, null)
      this.state = metadata
      return true
    } catch {
      return false
    }
  }

  private save() {
    this.version = stamp(this.file)
    const metadata = this.state
    replace(this.cache, JSON.stringify({ version: this.version, metadata, digest: checksum(metadata) }))
  }

  private project(entry: Experience, bytes: number) {
    this.state.offsets.push(this.state.bytes)
    this.state.bytes += bytes
    updateMetadata(this.state, entry, this.length - 1)
    // Clients can restore event indicators without reading all preceding pages.
    // A late call result acknowledges only events preceding its original action.
    if (entry.type === "observation" && entry.metadata.function === "call" && !entry.metadata.failed) {
      const match = /\/stream\[(\d+)\]$/.exec(entry.metadata.source ?? "")
      const index = Number(match?.[1])
      if (index < this.length - 1) {
        const call = this.read(index)
        if (call.type === "action" && call.content.function === "call" && !call.metadata.rejected) {
          const { tool } = call.content.args
          this.state.completedCalls[tool] = Math.max(this.state.completedCalls[tool] ?? 0, index)
        }
      }
    }
  }

  private rebuild() {
    const data = readFileSync(this.file, "utf8")
    if (!data.endsWith("\n")) throw Error("incomplete stream record")
    this.state = emptyMetadata()
    for (const row of data.slice(0, -1).split("\n")) {
      this.project(experienceSchema.parse(JSON.parse(row)), Buffer.byteLength(row) + 1)
    }
    this.save()
  }

  read(index: number): Experience {
    const { offsets, bytes } = this.state
    const start = offsets[index]
    if (start === undefined) throw Error("unknown experience " + index)
    const buffer = Buffer.alloc((offsets[index + 1] ?? bytes) - start)
    const fd = openSync(this.file, "r")
    try {
      let read = 0
      while (read < buffer.length) {
        const n = readSync(fd, buffer, read, buffer.length - read, start + read)
        if (!n) throw Error("incomplete experience")
        read += n
      }
      return JSON.parse(buffer.toString())
    } finally {
      closeSync(fd)
    }
  }

  action<K extends Action["function"]>(index: number, fn: K): Extract<Action, { function: K }> {
    const row = this.read(index)
    if (row.type !== "action" || row.content.function !== fn) throw Error("invalid " + fn + " pointer")
    return row.content as Extract<Action, { function: K }>
  }

  append(entry: Experience) {
    if (stamp(this.file) !== this.version) throw Error("stream changed outside this process")
    const row = JSON.stringify(entry) + "\n"
    const a = entry.type === "action" && !entry.metadata.rejected ? entry.content : null
    if (a?.function === "editExperience" || a?.function === "redactExperience") {
      // Publish the correction and its audit record together. Never shift a line number.
      const lines = readFileSync(this.file, "utf8").trimEnd().split("\n")
      const target = this.read(a.args.index)
      const redact = a.function === "redactExperience"
      const content = redact ? "" : a.args.content
      lines[a.args.index] = JSON.stringify({ ...target, content,
        metadata: { ...target.metadata, message: undefined, ...(redact && { redacted: true, asset: undefined, url: undefined, reaction: undefined, failure: undefined }) } })
      if (redact) {
        for (let i = a.args.index + 1; i < lines.length; i++) {
          const prior: Experience = JSON.parse(lines[i]!)
          if (prior.type === "action" && prior.content.function === "editExperience" &&
              prior.content.args.index === a.args.index) {
            prior.content.args.content = ""
            lines[i] = JSON.stringify(prior)
          }
        }
      }
      replace(this.file, lines.join("\n") + "\n" + row)
      this.rebuild()
    } else {
      appendFileSync(this.file, row, { flush: true })
      this.project(entry, Buffer.byteLength(row))
      this.save()
    }
    return this.length - 1
  }
}
