import { creationSchema, experienceSchema, type Action, type Experience, type Range, type Tool } from "./schema.ts"
import { compileCallback } from "./callback.ts"
import { emptyMetadata, updateMetadata, type AgentMetadata } from "./stream.ts"
import { timeAddress, timeOf } from "./time.ts"

export function split(target: string) {
  const parts = target.split("/")
  let n = 0
  while (parts[n]?.startsWith("@")) n++
  return { owner: parts.slice(0, n).join("/"), resource: parts.slice(n).join("/") }
}

export function lineAddress(address: string, index: number) {
  return address + "/stream[" + index + "]"
}

export function indices(ranges: Range[], length: number) {
  const result = new Set<number>()
  for (const range of ranges) {
    const [start, end] = typeof range === "number" ? [range, range] : range
    const last = end ?? length - 1
    if (start < 0 || last >= length || start > last + Number(end === null)) throw Error("invalid stream range")
    for (let i = start; i <= last; i++) result.add(i)
  }
  return [...result].sort((a, b) => a - b)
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
  action: Action, owner: string, m: Readonly<AgentMetadata>, read: (index: number) => Experience
) {
  const length = m.offsets.length
  switch (action.function) {
    case "redirect":
      if (action.args.to === owner) throw Error("redirect cycle")
      if (action.args.to && split(action.args.to).resource) throw Error("expected an agent address")
      break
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
      indices(ranges, length)
      break
    }
    case "addConditioning": indices(action.args.experiences, length); break
    case "removeConditioning": requireIndex(m.conditioning, action.args.index); break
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
      if ("execute" in action.args) compileCallback(action.args.execute)
      if (m.tools.some(i => toolAt(read(i)).id === action.args.id)) throw Error("tool already exists")
      break
    case "updateTool":
      if ("execute" in action.args.tool) compileCallback(action.args.tool.execute)
      requireIndex(m.tools, action.args.index)
      if (toolAt(read(action.args.index)).id !== action.args.tool.id) throw Error("tool id is immutable")
      break
    case "deleteTool": requireIndex(m.tools, action.args.index); break
    case "editExperience":
    case "redactExperience": {
      const entry = read(action.args.index)
      if (action.args.index === 0 || entry.type === "action" || entry.metadata.redacted ||
          ["retire", "activate", "revoke"].includes(entry.metadata.function ?? "")) {
        throw Error("cannot rewrite agent state or a redacted experience")
      }
      if (action.function === "editExperience" && entry.type === "thought" &&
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
  m.offsets.push(0)
  function read(i: number) {
    const entry = entries[i]
    if (!entry) throw Error("unknown initial experience")
    return entry
  }
  for (const value of input.slice(1)) {
    const row = experienceSchema.parse(value)
    if (row.type === "observation" && ["retire", "activate", "revoke", "create"].includes(row.metadata.function ?? "")) {
      throw Error("reserved lifecycle or authority observation")
    }
    if (row.type === "action" && !row.metadata.rejected) {
      if (row.content.function === "create") throw Error("a synthetic creation cannot establish a child process")
      if (row.content.function === "updateModel" && first.content.type === "natural") throw Error("natural agent")
      validateState(row.content, address, m, read)
    }
    entries.push(row)
    m.offsets.push(0)
    updateMetadata(m, row, entries.length - 1)
  }
  return { address, entries, redirect: m.redirect, subscriptions: m.subscriptions.map(i => {
    const row = read(i)
    if (row.type !== "action" || row.content.function !== "listen") throw Error("invalid subscription")
    return row.content.args
  }) }
}
