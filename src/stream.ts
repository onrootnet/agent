import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { creationSchema, experienceSchema, type Range, type Tool, type Action, type Creation, type Experience } from "./schema.ts"
import { timePrefix, timeAddress, timeOf } from "./time.ts"

function emptyMetadata() {
  return {
    model: 0, attention: null as number | null, active: true, lastReactionFailed: false,
    messageRedirect: null as number | null,
    authority: [] as number[], subscriptions: [] as number[],
    tools: Object.create(null) as Record<string, number>, subagents: [] as string[], pointers: Object.create(null) as Record<string, number>
  }
}
export type AgentMetadata = ReturnType<typeof emptyMetadata>

// Pure projection. Replay must never dispatch a call or consult another agent.
function updateMetadata(m: AgentMetadata, entry: Experience, index: number) {
  if (entry.type === "observation" && entry.metadata.function === "react") {
    m.lastReactionFailed = entry.metadata.failed === true
    return
  }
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
    case "updatePointer":
      if ((a.function === "point" ? a.args.index : a.args.selection) === null) delete m.pointers[a.args.name]
      else m.pointers[a.args.name] = index
      break
    case "updateAttention": m.attention = index; break
    case "updateModel": m.model = index; break
    case "grant": m.authority.push(index); break
    case "revoke": m.authority = m.authority.filter(i => i !== a.args.index); break
    case "redirectMessages": m.messageRedirect = a.args.to === null ? null : index; break
    case "listen": m.subscriptions.push(index); break
    case "unlisten": m.subscriptions = m.subscriptions.filter(i => i !== a.args.index); break
    case "createTool":
    case "updateTool": m.tools[a.args.id] = index; break
    case "deleteTool": delete m.tools[a.args.id]; break
    case "createSubagent": m.subagents.push(creationSchema.parse(a.args[0]).content.id); break
  }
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
      // Replay old streams without rewriting their entries.
      if (entry.type === "action") {
        const action = entry.content
        if (action.function === "listen") delete action.args.experience
        if (action.function === "create") action.function = "createSubagent"
        // Retired endpoint definitions, synchronous callbacks and index-based
        // mutations remain in history but cannot install executable code.
        if (action.function === "createTool" && (entry.metadata.rejected || entry.metadata.failed ||
            !/^\s*async\b/.test(action.args.execute ?? ""))) continue
        if ((action.function === "updateTool" || action.function === "deleteTool") && "index" in action.args) continue
        if (["retire", "activate", "redirect", "addConditioning", "removeConditioning", "redactExperience"].includes(action.function)) continue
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

  pointer(name: string) {
    const index = this.state.pointers[name]
    return index === undefined ? null : selectionAt(this.read(index))
  }

  *ranges(selection: Range[]) {
    const stack = [...selection].reverse()
    while (stack.length) {
      const item = stack.pop()!
      if (typeof item !== "string") yield item
      else {
        // Old streams could clear a name still used in attention.
        const nested = this.pointer(item) ?? []
        for (let i = nested.length - 1; i >= 0; i--) stack.push(nested[i]!)
      }
    }
  }

  *indices(selection: Range[], length = this.length) {
    for (const range of this.ranges(selection)) {
      const [start, last] = bounds(range, length)
      for (let i = start; i <= last; i++) yield i
    }
  }

  append(entry: Experience) {
    if (stamp(this.file) !== this.version) throw Error("stream changed outside this process")
    const row = JSON.stringify(entry)
    appendFileSync(this.file, row + "\n", { flush: true })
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

function selectionAt(entry: Experience): Range[] {
  if (entry.type === "action") {
    const a = entry.content
    if (a.function === "updateAttention") return a.args
    if (a.function === "updatePointer" && a.args.selection) return a.args.selection
    if (a.function === "point" && a.args.index !== null) return [a.args.index]
  }
  throw Error("invalid selection")
}

export function toolAt(entry: Experience): Tool {
  if (entry.type === "action") {
    if (entry.content.function === "createTool") return entry.content.args
    if (entry.content.function === "updateTool") return entry.content.args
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
    case "updatePointer": {
      const { name, selection } = action.args
      if (selection === null) {
        const users = Object.entries(m.pointers)
          .filter(([, i]) => selectionAt(read(i)).includes(name))
          .map(([key]) => "pointer " + key)
        if (m.attention !== null && selectionAt(read(m.attention)).includes(name)) users.push("attention")
        if (users.length) throw Error("cannot delete " + name + ": referenced by " + users.join(", "))
        break
      }
      // Only a path back to the changed name can introduce a cycle.
      const seen = new Set<string>()
      const pending: Range[] = [...selection]
      while (pending.length) {
        const item = pending.pop()!
        if (typeof item !== "string") {
          bounds(item, length)
          continue
        }
        if (item === name) throw Error("pointer cycle through " + name)
        if (seen.has(item)) continue
        seen.add(item)
        const index = m.pointers[item]
        if (index === undefined) throw Error("unknown pointer " + item)
        for (const child of selectionAt(read(index))) pending.push(child)
      }
      break
    }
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
      const { owner: resourceOwner, resource } = split(target)
      if (split(to).resource) throw Error("invalid grant")
      if (resourceOwner !== owner && !to.startsWith(owner + "/@")) throw Error("expected a descendant")
      if ((permission === "message" && resource) ||
          (permission === "call" && !/^tools\/[^/]+$/.test(resource)) ||
          (permission === "listen" && !resource.startsWith("events/"))) throw Error("invalid grant target")
      break
    }
    case "revoke": requireIndex(m.authority, action.args.index); break
    case "unlisten": requireIndex(m.subscriptions, action.args.index); break
    case "listen": {
      const { event, revisitExperienceAt } = action.args
      const { owner, resource } = split(event)
      if (!resource.startsWith("events/")) throw Error("expected event address")
      if (owner === timeAddress) timeOf(event)
      if (m.subscriptions.some(index => {
        const row = read(index)
        return row.type === "action" && row.content.function === "listen" && row.content.args.event === event
      })) throw Error("already listening")
      if (revisitExperienceAt !== undefined) read(revisitExperienceAt)
      break
    }
    case "createTool":
      if (Object.hasOwn(m.tools, action.args.id)) throw Error("tool already exists")
      break
    case "updateTool":
    case "deleteTool":
      if (!Object.hasOwn(m.tools, action.args.id)) throw Error("unknown tool")
      break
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
      if (row.content.function === "editExperience") throw Error("historical action only")
      if (row.content.function === "point") throw Error("use updatePointer")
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
