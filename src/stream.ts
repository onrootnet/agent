import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { creationSchema, experienceSchema, type Range, type Tool, type Action, type Creation, type Experience } from "./schema.ts"
import { timePrefix, timeAddress, timeOf } from "./time.ts"

function emptyMetadata() {
  return {
    model: 0, attention: null as number | null, active: true,
    authority: [] as number[], subscriptions: [] as number[],
    tools: [] as number[], subagents: [] as string[], pointers: Object.create(null) as Record<string, number>
  }
}
export type AgentMetadata = ReturnType<typeof emptyMetadata>

// Pure projection. Replay must never dispatch a call or consult another agent.
function updateMetadata(m: AgentMetadata, entry: Experience, index: number) {
  if (entry.metadata.rejected || entry.metadata.failed) return
  if (entry.type === "observation") {
    const { function: fn, subscription } = entry.metadata
    if (fn === "retireSubagent" || fn === "retire") m.active = false
    if (fn === "activateSubagent" || fn === "activate") m.active = true
    // The delivery itself closes a time subscription, including during replay.
    const delivered = fn === "emit" && entry.metadata.source?.startsWith(timePrefix)
    if (subscription && (fn === "revoke" || delivered)) {
      m.subscriptions = m.subscriptions.filter(i => i !== subscription)
    }
    return
  }
  if (entry.type !== "action") return
  const a = entry.content
  switch (a.function) {
    case "point":
      if (a.args.index === null) delete m.pointers[a.args.name]
      else m.pointers[a.args.name] = a.args.index
      break
    case "updateAttention": m.attention = index; break
    case "updateModel": m.model = index; break
    case "grant": m.authority.push(index); break
    case "revoke": m.authority = m.authority.filter(i => i !== a.args.index); break
    case "listen": m.subscriptions.push(index); break
    case "unlisten": m.subscriptions = m.subscriptions.filter(i => i !== a.args.index); break
    case "createTool": m.tools.push(index); break
    case "updateTool": m.tools = m.tools.map(i => i === a.args.index ? index : i); break
    case "deleteTool": m.tools = m.tools.filter(i => i !== a.args.index); break
    case "createSubagent": m.subagents.push(creationSchema.parse(a.args[0]).content.id); break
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

export class Stream {
  readonly directory: string
  private readonly file: string
  private readonly rows: string[]
  private version: string
  private readonly state = emptyMetadata()
  readonly first: Creation

  constructor(directory: string, initial?: Experience[]) {
    this.directory = directory
    const folder = join(directory, "stream")
    this.file = join(folder, "lines.jsonl")
    if (initial) {
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      const text = initial.map(line => JSON.stringify(line) + "\n").join("")
      writeFileSync(this.file, text, { flag: "wx", mode: 0o600, flush: true })
    }
    this.version = stamp(this.file)
    const data = readFileSync(this.file, "utf8")
    if (!data.endsWith("\n")) throw Error("incomplete stream record")
    this.rows = data.slice(0, -1).split("\n")
    this.first = creationSchema.parse(this.read(0))
    for (const [index, row] of this.rows.entries()) {
      const entry = JSON.parse(row)
      // Retired operations stay in history. Only old child creation affects the tree.
      if (entry.type === "action") {
        const action = entry.content
        if (action.function === "create") action.function = "createSubagent"
        if (["retire", "activate", "redirect", "addConditioning", "removeConditioning", "redactExperience"].includes(action.function) ||
            (action.function === "createTool" && action.args.execute)) continue
      }
      updateMetadata(this.state, experienceSchema.parse(entry), index)
    }
  }

  get length() { return this.rows.length }
  get metadata(): Readonly<AgentMetadata> { return this.state }

  read(index: number, budget?: { bytes: number }): Experience {
    const row = this.rows[index]
    if (row === undefined) throw Error("unknown experience " + index)
    if (budget && (budget.bytes -= Buffer.byteLength(row) + 1) < 0) throw Error("reference too large")
    return JSON.parse(row)
  }

  action<K extends Action["function"]>(index: number, fn: K): Extract<Action, { function: K }> {
    const row = this.read(index)
    if (row.type !== "action" || row.content.function !== fn) throw Error("invalid " + fn + " pointer")
    return row.content as Extract<Action, { function: K }>
  }

  append(entry: Experience) {
    if (stamp(this.file) !== this.version) throw Error("stream changed outside this process")
    const row = JSON.stringify(entry)
    const a = entry.type === "action" && !entry.metadata.rejected ? entry.content : null
    if (a?.function === "editExperience") {
      const { index, content } = a.args
      const target = this.read(index)
      const corrected = JSON.stringify({ ...target, content, metadata: { ...target.metadata, message: undefined } })
      const lines = [...this.rows, row]
      lines[index] = corrected
      replace(this.file, lines.join("\n") + "\n")
      this.rows[index] = corrected
      // Edits cannot change any field used by the projection.
    } else {
      appendFileSync(this.file, row + "\n", { flush: true })
    }
    this.rows.push(row)
    updateMetadata(this.state, entry, this.length - 1)
    this.version = stamp(this.file)
    return this.length - 1
  }
}

export function split(target: string) {
  const parts = target.split("/")
  let n = 0
  while (parts[n]?.startsWith("@")) n++
  return { owner: parts.slice(0, n).join("/"), resource: parts.slice(n).join("/") }
}

export function lineAddress(address: string, index: number) {
  return address + "/stream[" + index + "]"
}

function bounds(range: Exclude<Range, string>, length: number) {
  const [start, end] = typeof range === "number" ? [range, range] : range
  const last = end ?? length - 1
  if (start < 0 || last >= length || start > (end ?? length)) throw Error("invalid stream range")
  return [start, last] as const
}

export function* indices(ranges: Range[], length: number, pointers: Record<string, number>) {
  for (const range of ranges) {
    if (typeof range === "string") {
      const index = pointers[range]
      if (index !== undefined) yield index
    } else {
      const [start, last] = bounds(range, length)
      for (let i = start; i <= last; i++) yield i
    }
  }
}

export function toolAt(entry: Experience): Tool {
  if (entry.type === "action") {
    if (entry.content.function === "createTool") return entry.content.args
    if (entry.content.function === "updateTool") return entry.content.args.tool
  }
  throw Error("invalid tool pointer")
}

function requireIndex(list: number[], index: number) {
  if (!list.includes(index)) throw Error("inactive or unknown pointer " + index)
}

export function validateState(
  action: Action, owner: string, m: Readonly<AgentMetadata>, length: number, read: (index: number) => Experience
) {
  switch (action.function) {
    case "point":
      if (action.args.index !== null) read(action.args.index)
      break
    case "updateAttention": {
      const ranges = action.args
      const last = ranges.at(-1)
      if (!Array.isArray(last) || last[1] !== null ||
          ranges.slice(0, -1).some(r => Array.isArray(r) && r[1] === null)) {
        throw Error("attention must end with one open range")
      }
      for (const range of ranges) {
        if (typeof range !== "string") bounds(range, length)
        else if (m.pointers[range] === undefined) throw Error("unknown pointer " + range)
      }
      break
    }
    case "grant": {
      const { to, target, permission } = action.args
      const { owner: grantor, resource } = split(target)
      if (grantor !== owner || split(to).resource) throw Error("invalid grant")
      if ((permission === "message" && resource) ||
          (permission === "call" && !/^tools\/[^/]+$/.test(resource)) ||
          (permission === "listen" && !resource.startsWith("events/"))) throw Error("invalid grant target")
      break
    }
    case "revoke": requireIndex(m.authority, action.args.index); break
    case "unlisten": requireIndex(m.subscriptions, action.args.index); break
    case "listen": {
      const { event, experience } = action.args
      const { owner, resource } = split(event)
      if (!resource.startsWith("events/")) throw Error("expected event address")
      if (owner === timeAddress) timeOf(event)
      if (m.subscriptions.some(index => {
        const row = read(index)
        return row.type === "action" && row.content.function === "listen" && row.content.args.event === event
      })) throw Error("already listening")
      if (experience !== undefined) read(experience)
      break
    }
    case "createTool":
      if (m.tools.some(i => toolAt(read(i)).id === action.args.id)) throw Error("tool already exists")
      break
    case "updateTool":
      requireIndex(m.tools, action.args.index)
      if (toolAt(read(action.args.index)).id !== action.args.tool.id) throw Error("tool id is immutable")
      break
    case "deleteTool": requireIndex(m.tools, action.args.index); break
    case "editExperience": {
      const entry = read(action.args.index)
      if (action.args.index === 0 || entry.type === "action" || entry.metadata.redacted ||
          ["retire", "activate", "retireSubagent", "activateSubagent", "react", "revoke"].includes(entry.metadata.function ?? "")) {
        throw Error("cannot rewrite agent state or a redacted experience")
      }
      if (entry.type === "thought" &&
          typeof action.args.content !== "string") throw Error("thoughts must be text")
    }
  }
}

// Synthetic history can establish local state. It cannot cause external effects.
export function initialState(input: unknown[], parent?: string) {
  const first = creationSchema.parse(input[0])
  const address = (parent ? parent + "/" : "") + "@" + first.content.id
  const entries: Experience[] = [first]
  const m = emptyMetadata()
  function read(i: number) {
    const entry = entries[i]
    if (!entry) throw Error("unknown initial experience")
    return entry
  }
  for (const value of input.slice(1)) {
    const row = experienceSchema.parse(value)
    if (row.type === "observation" && ["retire", "activate", "retireSubagent", "activateSubagent", "react", "revoke", "create"].includes(row.metadata.function ?? "")) {
      throw Error("reserved lifecycle or authority observation")
    }
    if (row.type === "action") {
      if (row.content.function === "react") throw Error("reserved runtime action")
      if (row.content.function === "createSubagent") throw Error("a synthetic creation cannot establish a child process")
      if (row.content.function === "updateModel" && first.content.type === "natural") throw Error("natural agent")
      if (!row.metadata.rejected) validateState(row.content, address, m, entries.length, read)
    }
    entries.push(row)
    updateMetadata(m, row, entries.length - 1)
  }
  return { address, first, entries, subscriptions: m.subscriptions.map(i => {
    const row = read(i)
    if (row.type !== "action" || row.content.function !== "listen") throw Error("invalid subscription")
    return row.content.args
  }) }
}
