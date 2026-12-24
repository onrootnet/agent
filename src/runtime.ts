import { existsSync, readdirSync } from "node:fs"
import { basename, join } from "node:path"
import { z } from "zod"
import { imageName, preview } from "./assets.ts"
import { AgentProcess } from "./agent.ts"
import { creationSchema, now, reactsToResult, type Action, type Adapters, type Experience, type Grant, type Json, type ModelRequest } from "./schema.ts"
import { initialState, split } from "./state.ts"
import { Stream } from "./stream.ts"
import { TimeAgent, timeAddress, timePrefix } from "./time.ts"

type Agent = AgentProcess
const assetTarget = /\/stream\[(\d+)\]\/asset$/

// Nested looks must be visible to every reader along the path.
export type Resolution = {
  readers: string[]
  path: string[]
  budget: { bytes: number }
}

// @root groups independent trees. It contributes neither an address nor authority.
export function memberDirectories(directory: string) {
  if (basename(directory) !== "@root") return [directory]
  const members = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith("@"))
    .map(entry => join(directory, entry.name))
    .filter(path => existsSync(join(path, "stream", "lines.jsonl")))
    .sort()
  if (!members.length) throw Error("no members in @root. run rootnet init @me inside it")
  return members
}
const automatic = (resource: string, type: Agent["type"]) =>
  /^events\/experience\/(start|end)$/.test(resource) ||
  (type === "artificial" && /^events\/react\/(start|end)$/.test(resource))

export class AgentRuntime {
  readonly adapters: Adapters
  private readonly agents = new Map<string, Agent>()
  private readonly time = new TimeAgent()
  private readonly pending = new Set<Promise<void>>()
  private stopping = false

  get running() { return !this.stopping }

  list() { return [...this.agents.values()] }

  async stop() {
    this.stopping = true
    this.time.stop()
    for (const agent of this.agents.values()) agent.interrupt()
    await this.idle()
  }

  constructor(adapters: Adapters = {}) {
    this.adapters = adapters
  }

  get(address: string): Agent {
    const agent = this.agents.get(address)
    if (!agent) throw Error("unknown agent " + address)
    return agent
  }

  create(directory: string, initial: Experience[]) {
    const seed = initialState(initial)
    this.checkSeed(seed)
    return this.start(directory, seed.address, seed.entries)
  }

  private checkSeed(seed: ReturnType<typeof initialState>) {
    if (seed.address === timeAddress) throw Error("@time is reserved by rootnet")
    if (this.agents.has(seed.address)) throw Error("agent already exists")
    if (seed.redirect) this.messageDestination(seed.address, seed.redirect, true)
    const type = creationSchema.parse(seed.entries[0]).content.type
    for (const { event } of seed.subscriptions) {
      if (event.startsWith(timePrefix)) continue
      const { owner, resource } = split(event)
      if (owner !== seed.address) this.authorize(seed.address, "listen", event)
      else if (automatic(resource, type)) throw Error("automatic subscription cycle")
    }
  }

  private start(directory: string, address: string, entries: Experience[]) {
    const agent = new AgentProcess(this, address, new Stream(directory, entries))
    this.agents.set(address, agent)
    agent.react()
    this.time.schedule(this)
    return agent
  }

  /** Restore the whole tree before delivering any overdue observations. */
  open(directory: string, as?: string): Agent {
    const members = memberDirectories(directory).map(path => {
      const member = this.openTree(path)
      if (basename(directory) === "@root" && member.address !== basename(path)) throw Error("member identity mismatch")
      return member
    })
    const natural = members.filter(member => member.type === "natural")
    const root = as ? members.find(member => member.address === as)
      : members.length === 1 ? members[0] : natural.length === 1 ? natural[0] : undefined
    if (!root) throw Error("expected one natural member in @root")
    this.time.schedule(this)
    return root
  }

  private openTree(directory: string, parent?: string): Agent {
    const stream = new Stream(directory)
    const address = (parent ? parent + "/" : "") + "@" + stream.first.content.id
    if (address === timeAddress) throw Error("@time is reserved by rootnet")
    if (this.agents.has(address)) throw Error("agent already open")
    const agent = new AgentProcess(this, address, stream)
    this.agents.set(address, agent)
    for (const index of stream.metadata.subagents) {
      const first = creationSchema.parse(stream.action(index, "create").args[0])
      const child = this.openTree(join(directory, "@" + first.content.id), address)
      if (child.address !== address + "/@" + first.content.id) throw Error("child identity mismatch")
    }
    return agent
  }

  report(error: unknown, address: string) {
    if (this.adapters.onError) this.adapters.onError(error, address)
    else console.error(address, error)
  }

  track(work: Promise<void>) {
    this.pending.add(work)
    void work.then(() => this.pending.delete(work), error => {
      this.pending.delete(work)
      this.report(error, "runtime")
    })
  }

  async idle() {
    while (this.pending.size) await Promise.all([...this.pending])
  }

  private allowed(actor: string, owner: Agent, permission: Grant["permission"], target: string) {
    if (actor === owner.address) return true
    if ((permission === "look" || permission === "listen") && owner.address.startsWith(actor + "/@")) return true
    return owner.grants.some(g => g.to === actor && g.permission === permission &&
      (g.target === target || (permission === "look" && g.target === owner.address + "/stream" &&
        target.startsWith(g.target + "["))))
  }

  private authorize(actor: string, permission: Grant["permission"], target: string) {
    if (permission === "look" && assetTarget.test(target)) target = target.slice(0, -"/asset".length)
    const owner = this.get(split(target).owner)
    if (!this.allowed(actor, owner, permission, target)) throw Error("permission denied")
    return owner
  }

  canCallExternal(actor: string, target: string, endpoint: string) {
    const owner = this.agents.get(split(target).owner)
    return !!owner?.active && this.allowed(actor, owner, "call", target) &&
      owner.tools.some(t => "endpoint" in t && t.endpoint === endpoint && owner.address + "/tools/" + t.id === target)
  }

  canPreview(reader: Agent, owner: Agent, index: number) {
    return reader.active && reader.metadata.subscriptions.includes(index) &&
      this.allowed(reader.address, owner, "listen", owner.address + "/events/experience/end") &&
      this.allowed(reader.address, owner, "look", owner.address + "/stream")
  }

  private messageDestination(sender: string, to: string, settingRedirect = false): Agent {
    const seen = new Set<string>()
    // Validate a proposed edge as part of the graph, without the return exception.
    if (settingRedirect) seen.add(sender)
    let from = sender
    while (true) {
      if (seen.has(to)) throw Error("redirect cycle")
      seen.add(to)
      const agent = this.authorize(from, "message", to)
      if (!agent.active) throw Error("recipient is retired")
      const next = agent.metadata.redirect
      if (!next || (!settingRedirect && seen.size === 1 && next === sender)) return agent
      from = to
      to = next
    }
  }

  inspect(actor: Agent, target: string, byteLimit = Infinity, resolution?: Resolution): Json {
    if (target === timeAddress) {
      return { address: timeAddress, type: "artificial", active: true, model: null,
        tools: [], subagents: [], events: [timePrefix + "<unix seconds>"] }
    }
    const agent = this.authorize(actor.address, "look", target)
    for (const reader of resolution?.readers ?? []) this.authorize(reader, "look", target)
    const { resource } = split(target)
    const { stream, metadata: m } = agent
    if (resource === "attention" || resource === "conditioning") {
      const path = resolution?.path ?? []
      if (path.includes(target) || path.length >= 16) throw Error("recursive reference")
      const next = {
        readers: [...(resolution?.readers ?? []), actor.address], path: [...path, target],
        budget: resolution?.budget ?? { bytes: Math.min(byteLimit, 64 * 1024 * 1024) }
      }
      return resource === "attention" ? agent.attention(next) : agent.conditioning(next)
    }
    const asset = assetTarget.exec(target)
    if (asset) return { name: imageName(stream.read(Number(asset[1]))) }
    const range = /^stream\[(\d+)(?:-(\d+))?\]$/.exec(resource)
    if (range) {
      const first = Number(range[1]), last = Number(range[2] ?? first)
      if (first < 0 || last < first || last >= stream.length) throw Error("invalid stream range")
      const bytes = (m.offsets[last + 1] ?? m.bytes) - m.offsets[first]!
      if (resolution && (resolution.budget.bytes -= bytes) < 0) throw Error("reference too large")
      if (bytes > byteLimit) throw Error("callback stream read exceeds 256 kib")
      return Array.from({ length: last - first + 1 }, (_, n) => ({ index: first + n, ...stream.read(first + n) }))
    }
    if (resource.startsWith("tools/")) {
      const tool = agent.tools.find(t => "tools/" + t.id === resource)
      if (!tool) throw Error("unknown tool")
      return tool
    }
    const subagents = () => m.subagents.map(i => agent.address + "/@" +
      creationSchema.parse(stream.action(i, "create").args[0]).content.id)
    switch (resource) {
      case "": return { address: agent.address, type: agent.type, active: agent.active, model: agent.model,
        tools: agent.tools.map(t => t.id), subagents: subagents() }
      case "stream": return { length: stream.length }
      case "tools": return agent.tools
      case "authority": return agent.grants
      case "redirect": return m.redirect
      case "subscriptions": return agent.subscriptions
      case "subagents": return subagents()
      default: throw Error("unknown resource")
    }
  }

  // Only direct asset observations in attention opt into pixels. Nested looks,
  // conditioning, callbacks and the browser receive descriptions, never buffers.
  async attachImages(actor: Agent, request: ModelRequest, signal: AbortSignal) {
    const selected = new Map<string, typeof request.attention[number]>()
    for (const item of request.attention.slice().reverse()) {
      if (item.type !== "observation" || item.metadata.function !== "look" || item.metadata.failed ||
          item.metadata.redacted || !item.content || typeof item.content !== "object" || !("reference" in item.content)) continue
      const target = item.content.reference
      if (typeof target !== "string" || !assetTarget.test(target) || !item.resolved ||
          typeof item.resolved !== "object" || !("name" in item.resolved) || selected.has(target)) continue
      if (selected.size < 2) selected.set(target, item)
      else item.resolved = { error: "image omitted: two newer assets in attention" }
    }
    const images = await Promise.all([...selected].reverse().map(async ([target, item]) => {
      try {
        const owner = this.authorize(actor.address, "look", target)
        const index = Number(assetTarget.exec(target)![1])
        const name = imageName(owner.stream.read(index))
        const jpeg = await preview(owner.stream.directory, name)
        return { target, item, index, name, jpeg }
      } catch { item.resolved = { error: "image unavailable" } }
    }))
    if (signal.aborted) return
    // Authority or source contents may have changed while decoding either image.
    for (const image of images) {
      if (!image) continue
      const { target, item, index, name, jpeg } = image
      try {
        const owner = this.authorize(actor.address, "look", target)
        if (imageName(owner.stream.read(index)) !== name) throw Error("asset changed")
        ;(request.images ??= []).push({ index: item.index, jpeg })
      } catch { item.resolved = { error: "reference unavailable" } }
    }
  }

  // Only experience and reaction events can propagate without a deliberate action.
  private checkCycle(listener: Agent, event: string) {
    const { owner, resource } = split(event)
    if (!automatic(resource, this.get(owner).type)) return
    const seen = new Set<string>()
    const stack = [owner]
    while (stack.length) {
      const current = stack.pop()!
      if (current === listener.address) throw Error("automatic subscription cycle")
      if (seen.has(current)) continue
      seen.add(current)
      for (const subscription of this.get(current).subscriptions) {
        if (subscription.event.startsWith(timePrefix)) continue
        const source = split(subscription.event)
        if (automatic(source.resource, this.get(source.owner).type)) stack.push(source.owner)
      }
    }
  }

  publish(agent: Agent, name: string, payload: Json = null) {
    const event = agent.address + "/events/" + name
    for (const listener of this.agents.values()) {
      if (!listener.active) continue
      for (const sub of listener.subscriptions) {
        if (sub.event !== event) continue
        this.track(Promise.resolve().then(() => {
          if (!listener.active || !listener.metadata.subscriptions.includes(sub.index) ||
              !this.allowed(listener.address, agent, "listen", event)) return
          listener.experience({ type: "observation", content: payload,
            metadata: { timestamp: now(), function: "emit", source: event, revisit: sub.experience } })
        }))
      }
    }
  }

  private recheck(listener: Agent, owner?: Agent, source?: string) {
    if (!listener.active) return
    for (const { event, index } of listener.subscriptions) {
      if (event.startsWith(timePrefix)) continue
      const publisher = this.get(split(event).owner)
      if (owner && publisher !== owner) continue
      if (!this.allowed(listener.address, publisher, "listen", event)) {
        listener.experience({ type: "observation", content: { event, reason: "permission revoked" },
          metadata: { timestamp: now(), function: "revoke", subscription: index, source: source ?? publisher.address } })
      }
    }
  }

  // Freeze a lookup against the stream before the look action itself is appended.
  // Dynamic selectors require authority over the stream. An exact grant on a
  // permanent index only authorizes that absolute address.
  private lookup(actor: Agent, target: string) {
    if (target === timeAddress) return target
    const owner = this.authorize(actor.address, "look", target)
    const { resource } = split(target)
    const asset = assetTarget.exec(target)
    if (asset) {
      imageName(owner.stream.read(Number(asset[1])))
      return target
    }
    const selector = /^stream\[(.+)\]$/.exec(resource)?.[1]
    if (!selector) return target
    const length = owner.stream.length
    const absolute = /^(\d+)(?:-(\d+))?$/.exec(selector)
    if (absolute) {
      const first = Number(absolute[1]), last = Number(absolute[2] ?? first)
      if (first > last || last >= length) throw Error("invalid stream range")
      return target
    }
    if (selector.startsWith("-")) {
      const tail = selector.endsWith(":")
      const count = Number(selector.slice(1, tail ? -1 : undefined))
      if (!Number.isSafeInteger(count) || (!tail && count > length)) throw Error("invalid stream index")
      const first = Math.max(0, length - count)
      return owner.address + "/stream[" + first + (tail ? "-" + (length - 1) : "") + "]"
    }
    const index = owner.metadata.pointers[selector]
    return index === undefined ? null : owner.address + "/stream[" + index + "]"
  }

  // Prepare validates before recording. The returned effect runs only after the append.
  prepare(actor: Agent, a: Action, source: string): (internal: boolean) => void | Json | Promise<void> {
    const address = actor.address
    const result = (value: Json) => actor.result(a.function, source, value, false, reactsToResult(a))
    switch (a.function) {
      case "updateModel":
        if (actor.type === "natural") throw Error("natural agent")
        break
      case "grant":
      case "revoke":
        return () => { for (const listener of this.agents.values()) this.recheck(listener, actor, source) }
      case "listen":
        if (a.args.event.startsWith(timePrefix)) return () => this.time.schedule(this)
        this.authorize(address, "listen", a.args.event)
        this.checkCycle(actor, a.args.event)
        break
      case "unlisten":
        if (actor.stream.action(a.args.index, "listen").args.event.startsWith(timePrefix)) {
          return () => this.time.schedule(this)
        }
        break
      case "emit":
        return () => this.publish(actor, a.args.event, a.args.payload)
      case "redirect":
        if (a.args.to) this.messageDestination(address, a.args.to, true)
        break
      case "message": {
        if (split(a.args.to).resource) throw Error("expected an agent address")
        const recipient = this.messageDestination(address, a.args.to)
        return () => {
          recipient.experience({ type: "observation", content: a.args.message,
            metadata: { timestamp: now(), function: "message", source, to: a.args.to } })
          result("delivered")
          return { delivered: true }
        }
      }
      case "look": {
        const target = this.lookup(actor, a.args.target)
        return internal => {
          if (target === null) return result(null)
          const { resource } = split(target)
          if (!resource.startsWith("stream[") && resource !== "attention" && resource !== "conditioning") {
            const value = this.inspect(actor, target)
            result(value)
            return value
          }
          // Reading a page is deferred until resolution, except for synchronous callbacks.
          const rows = internal ? this.inspect(actor, target, 256 * 1024) : null
          result({ reference: target })
          return Array.isArray(rows) && /\[\d+\]$/.test(target) ? rows[0]! : rows
        }
      }
      case "call": {
        const owner = this.authorize(address, "call", a.args.tool)
        if (!owner.active) throw Error("tool owner is retired")
        const tool = owner.tools.find(t => owner.address + "/tools/" + t.id === a.args.tool)
        if (!tool) throw Error("unknown tool")
        if ("execute" in tool) {
          return () => result(owner.invoke(tool.execute, a.args.input, source))
        }
        const call = this.adapters.callTool
        if (!call) throw Error("missing tool adapter")
        return async () => {
          result(z.json().parse(await call(tool, a.args.input, address, a.args.tool)))
        }
      }
      case "create": {
        const seed = initialState(a.args, address)
        const first = creationSchema.parse(seed.entries[0])
        if (first.content.type !== "artificial") throw Error("can only create artificial agents")
        this.checkSeed(seed)
        const directory = join(actor.stream.directory, "@" + first.content.id)
        if (existsSync(directory)) throw Error("agent directory already exists")
        first.metadata.source = source
        seed.entries[0] = first
        return () => { this.start(directory, seed.address, seed.entries) }
      }
      case "retire":
      case "activate": {
        const target = this.get(a.args.target)
        if (!target.address.startsWith(address + "/@")) throw Error("expected a descendant")
        if (target.active === (a.function === "activate")) throw Error("already in that state")
        return () => {
          target.experience({ type: "observation", content: a.function,
            metadata: { timestamp: now(), function: a.function, source } })
          if (target.active) this.recheck(target)
          this.time.schedule(this)
        }
      }
    }
    return () => {}
  }
}
