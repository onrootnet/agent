import { existsSync, readdirSync } from "node:fs"
import { basename, join } from "node:path"
import { runTool } from "./sandbox.ts"
import { loadSecrets, toolFetch, type Secrets } from "./secrets.ts"
import { AgentProcess } from "./agent.ts"
import { actionSchema, now, reactsToResult, type Tool, type Action, type Adapters, type Experience, type Grant, type Json } from "./schema.ts"
import { Stream, initialState, split } from "./stream.ts"
import { TimeAgent, timeAddress, timePrefix } from "./time.ts"

type Agent = AgentProcess
type Scope = { signal: AbortSignal; depth: number; budget: { remaining: number } }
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
  private readonly calls = new Map<AbortController, Agent>()
  private readonly secrets = new Map<string, Secrets>()

  get running() { return !this.stopping }

  list() { return [...this.agents.values()] }

  async stop() {
    this.stopping = true
    this.time.stop()
    for (const controller of this.calls.keys()) controller.abort()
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
    const { type } = seed.first.content
    for (const row of seed.entries) {
      if (row.type !== "action" || row.metadata.rejected || row.metadata.failed) continue
      if (row.content.function === "grant") this.checkGrant(seed.address, row.content.args)
      if (row.content.function === "redirectMessages") this.checkRedirect(seed.address, row.content.args.to)
    }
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
    if (!parent) this.secrets.set(address, loadSecrets(directory))
    const agent = new AgentProcess(this, address, stream)
    this.agents.set(address, agent)
    for (const id of stream.metadata.subagents) {
      const child = this.openTree(join(directory, "@" + id), address)
      if (child.address !== address + "/@" + id) throw Error("child identity mismatch")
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
    const implicit = (address: string) => (permission === "look" || permission === "listen" || permission === "message") &&
      owner.address.startsWith(address + "/@")
    if (actor === owner.address || implicit(actor)) return true

    // Only the owner can grant across branches. Visit the actor's ancestors
    // root first, keeping whole-stream grants distinct from exact targets.
    const stream = owner.address + "/stream"
    const exact = new Set<string>(), whole = new Set<string>()
    const extend = (grantor: Agent, canGrantStream: boolean) => {
      for (const g of grantor.grants) {
        if (g.permission !== permission) continue
        if (g.target === target) exact.add(g.to)
        else if (permission === "look" && canGrantStream && g.target === stream) whole.add(g.to)
      }
    }
    extend(owner, true)
    for (let i = actor.indexOf("/"); i !== -1; i = actor.indexOf("/", i + 1)) {
      if (exact.has(actor) || whole.has(actor)) return true
      const ancestor = actor.slice(0, i)
      if (ancestor === owner.address) continue
      const full = implicit(ancestor) || whole.has(ancestor)
      if (full || exact.has(ancestor)) extend(this.get(ancestor), full)
    }
    return exact.has(actor) || whole.has(actor)
  }

  private checkGrant(address: string, { permission, target }: Grant) {
    if (split(target).owner !== address) this.authorize(address, permission, target)
  }

  private authorize(actor: string, permission: Grant["permission"], target: string) {
    if (permission === "look" && assetTarget.test(target)) target = target.slice(0, -"/asset".length)
    const owner = this.get(split(target).owner)
    if (!this.allowed(actor, owner, permission, target)) throw Error("permission denied")
    return owner
  }

  private checkRedirect(address: string, to: string | null) {
    if (to !== null) this.messageRoute(address, to)
  }

  // With no sender, validate the entire proposed chain starting at the redirecting agent.
  private messageRoute(from: string, to: string, sender?: string) {
    const via = new Set<string>()
    if (sender === undefined) via.add(from)
    let original: Agent | undefined
    function failed(reason: string) {
      if (!original) throw Error(reason)
      return { recipient: original, metadata: { redirectFailed: true as const } }
    }
    while (true) {
      if (via.has(to)) return failed("message redirect cycle")
      const recipient = this.agents.get(to)
      if (!recipient) return failed("unknown agent " + to)
      if (!this.allowed(from, recipient, "message", to)) return failed("permission denied")
      if (!recipient.active) return failed("recipient is retired")
      const redirect = recipient.messageRedirect
      if (!redirect || (sender !== undefined && redirect.except.includes(sender))) {
        return { recipient, metadata: via.size ? { via: [...via] } : {} }
      }
      if (sender !== undefined) original ??= recipient
      via.add(to)
      from = to
      to = redirect.to
    }
  }

  private toolFor(actor: string, target: string) {
    const owner = this.authorize(actor, "call", target)
    if (!owner.active) throw Error("tool owner is retired")
    const tool = owner.tools.find(t => owner.address + "/tools/" + t.id === target)
    if (!tool) throw Error("unknown tool")
    return tool
  }

  private async invoke(owner: Agent, tool: Tool, input: Json, source: string, parent?: Scope) {
    if (!this.running || !owner.active) throw Error("tool unavailable")
    if (this.calls.size >= 8) throw Error("too many active tools")
    const depth = (parent?.depth ?? 0) + 1
    if (depth > 4) throw Error("tool call depth exceeded")
    const budget = parent?.budget ?? { remaining: 64 }
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, parent?.signal ?? AbortSignal.timeout(3_700_000)])
    signal.throwIfAborted()
    const secrets: Secrets = this.secrets.get(owner.address.split("/")[0]!) ?? new Map()
    const env = [...secrets].filter(([, secret]) => secret.agents.includes(owner.address)).map(([name]) => name)
    this.calls.set(controller, owner)
    try {
      return await runTool(tool, input, env, async (fn, args) => {
        signal.throwIfAborted()
        if (!this.running || !owner.active) throw Error("tool unavailable")
        if (--budget.remaining < 0) throw Error("tool action limit exceeded")
        if (fn === "fetch") return toolFetch(secrets, owner.address, args, signal)
        if (!["look", "message", "emit", "call"].includes(fn)) throw Error("invalid tool action")
        // Reuse validation and effects, but keep internal requests off the action stream.
        const parsed = actionSchema.safeParse({ function: fn, args })
        if (!parsed.success) throw Error("invalid tool action")
        const execute = this.prepare(owner, parsed.data, source, { signal, depth, budget })
        return (await execute()) ?? null
      }, signal)
    } finally {
      controller.abort()
      this.calls.delete(controller)
    }
  }

  // Only a successful result of this agent's own authorized call can supply a preview.
  async toolImage(actor: Agent, index: number) {
    const fetch = this.adapters.toolImage
    if (!fetch) return
    const row = actor.stream.read(index)
    if (row.type !== "observation" || row.metadata.function !== "call" || row.metadata.failed ||
        row.metadata.redacted || !row.content || typeof row.content !== "object" ||
        !("imageId" in row.content) || typeof row.content.imageId !== "string") return
    const source = row.metadata.source ?? ""
    const from = Number(/\/stream\[(\d+)\]$/.exec(source)?.[1])
    if (!(from < index) || source !== actor.address + "/stream[" + from + "]") return
    const action = actor.stream.action(from, "call")
    const target = action.args.tool
    const tool = this.toolFor(actor.address, target)
    const image = await fetch(tool, row.content.imageId, actor.address, target)
    if (this.toolFor(actor.address, target).index === tool.index) return image
  }

  canPreview(reader: Agent, owner: Agent, index: number) {
    return reader.active && reader.metadata.subscriptions.includes(index) &&
      this.allowed(reader.address, owner, "listen", owner.address + "/events/experience/end") &&
      this.allowed(reader.address, owner, "look", owner.address + "/stream")
  }

  asset(actor: Agent, target: string) {
    const match = assetTarget.exec(target)
    if (!match || !this.adapters.assetName) throw Error("asset unavailable")
    const { stream } = this.authorize(actor.address, "look", target)
    return { directory: stream.directory, name: this.adapters.assetName(stream.read(Number(match[1]))) }
  }

  inspect(actor: Agent, target: string, resolution?: Resolution): Json {
    if (target === timeAddress) {
      return { address: timeAddress, type: "artificial", active: true, model: null,
        tools: [], subagents: [], events: [timePrefix + "<unix seconds>"] }
    }
    const agent = this.authorize(actor.address, "look", target)
    for (const reader of resolution?.readers ?? []) this.authorize(reader, "look", target)
    const { resource } = split(target)
    const { stream, metadata: m } = agent
    if (resource === "attention") {
      const path = resolution?.path ?? []
      if (path.includes(target) || path.length >= 16) throw Error("recursive reference")
      const next = {
        readers: [...(resolution?.readers ?? []), actor.address], path: [...path, target],
        budget: resolution?.budget ?? { bytes: 64 * 1024 * 1024 }
      }
      return agent.attention(next)
    }
    const asset = assetTarget.exec(target)
    if (asset) return { name: this.asset(actor, target).name }
    if (resource.startsWith("pointers/")) return stream.pointer(resource.slice("pointers/".length))
    // A frozen pointer can contain several absolute ranges in any order.
    const selector = /^stream\[([\d,-]+)\]$/.exec(resource)?.[1]
    if (selector) {
      const rows = []
      for (const part of selector.split(",")) {
        const range = /^(\d+)(?:-(\d+))?$/.exec(part)
        if (!range) throw Error("invalid stream range")
        const first = Number(range[1]), last = Number(range[2] ?? first)
        if (last < first || last >= stream.length) throw Error("invalid stream range")
        for (let index = first; index <= last; index++) rows.push({ index, ...stream.read(index, resolution?.budget) })
      }
      return rows
    }
    if (resource.startsWith("tools/")) {
      const tool = agent.tools.find(t => "tools/" + t.id === resource)
      if (!tool) throw Error("unknown tool")
      return tool
    }
    const subagents = () => m.subagents.map(id => agent.address + "/@" + id)
    switch (resource) {
      case "": return { address: agent.address, type: agent.type, active: agent.active, model: agent.model,
        tools: agent.tools.map(t => t.id), subagents: subagents() }
      case "stream": return { length: stream.length }
      case "tools": return agent.tools
      case "authority": return agent.grants
      case "subscriptions": return agent.subscriptions
      case "messageRedirect": return agent.messageRedirect
      case "subagents": return subagents()
      default: throw Error("unknown resource")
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

  publish(agent: Agent, name: string, payload: Json = null, callSource?: string) {
    const event = agent.address + "/events/" + name
    for (const listener of this.agents.values()) {
      if (!listener.active) continue
      for (const sub of listener.subscriptions) {
        if (sub.event !== event) continue
        this.track(Promise.resolve().then(() => {
          if (!listener.active || !listener.metadata.subscriptions.includes(sub.index) ||
              !this.allowed(listener.address, agent, "listen", event)) return
          listener.experience({
            type: "observation", content: payload,
            metadata: { timestamp: now(), function: "emit", revisit: sub.revisitExperienceAt,
              ...(callSource ? { source: callSource, event } : { source: event }) }
          }, sub.interrupt ? "interrupt" : "schedule")
        }))
      }
    }
  }

  private recheck(listener: Agent, revokedEvent?: string, source?: string) {
    if (!listener.active) return
    for (const { event, index } of listener.subscriptions) {
      if (event.startsWith(timePrefix)) continue
      if (revokedEvent && event !== revokedEvent) continue
      const publisher = this.get(split(event).owner)
      if (!this.allowed(listener.address, publisher, "listen", event)) {
        listener.experience({ type: "observation", content: { event, reason: "permission revoked" },
          metadata: { timestamp: now(), function: "revoke", subscription: index, source: source ?? publisher.address } })
      }
    }
  }

  // Freeze a lookup against the stream before the look action itself is appended.
  // Dynamic selectors require authority over the stream. An exact grant on a
  // permanent index only authorizes that absolute address.
  lookup(actor: Agent, target: string) {
    if (target === timeAddress) return target
    const owner = this.authorize(actor.address, "look", target)
    const { resource } = split(target)
    const asset = assetTarget.exec(target)
    if (asset) {
      this.asset(actor, target)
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
    const selection = owner.stream.pointer(selector)
    if (!selection) return null
    const parts = Array.from(owner.stream.ranges(selection), r => typeof r === "number" ? r : r.join("-"))
    return owner.address + "/stream[" + parts.join(",") + "]"
  }

  // Direct actions run the effect after recording; tool requests run it immediately.
  prepare(actor: Agent, a: Action, source: string, parent?: Scope): () => Json | void | Promise<Json> {
    const address = actor.address
    switch (a.function) {
      case "updateModel":
        if (actor.type === "natural") throw Error("natural agent")
        break
      case "grant":
        this.checkGrant(address, a.args)
        break
      case "revoke": {
        const grant = actor.stream.action(a.args.index, "grant").args
        if (grant.permission !== "listen") break
        return () => { for (const listener of this.agents.values()) this.recheck(listener, grant.target, source) }
      }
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
        return () => this.publish(actor, a.args.event, a.args.payload, parent ? source : undefined)
      case "redirectMessages":
        this.checkRedirect(address, a.args.to)
        break
      case "message": {
        if (split(a.args.to).resource) throw Error("expected an agent address")
        const { recipient, metadata } = this.messageRoute(address, a.args.to, address)
        return () => {
          recipient.experience({ type: "observation", content: a.args.message,
            metadata: { timestamp: now(), function: "message", source, to: a.args.to,
              ...(parent && { from: address }), ...metadata } })
          if (parent) return "delivered"
          actor.result("message", source, "delivered", false, reactsToResult(a), {
            deliveredTo: recipient.address, ...("via" in metadata && { via: metadata.via })
          })
        }
      }
      case "look": {
        const target = this.lookup(actor, a.args.target)
        return () => {
          if (target === null) return null
          if (parent) return this.inspect(actor, target, {
            readers: [], path: [], budget: { bytes: 8 * 1024 * 1024 }
          })
          const { resource } = split(target)
          return resource.startsWith("stream[") || resource === "attention"
            ? { reference: target } : this.inspect(actor, target)
        }
      }
      case "call": {
        const tool = this.toolFor(address, a.args.tool)
        const owner = this.get(split(a.args.tool).owner)
        return () => this.invoke(owner, tool, a.args.input, source, parent)
      }
      case "createSubagent": {
        const seed = initialState(a.args, address)
        const { first } = seed
        if (first.content.type !== "artificial") throw Error("can only create artificial agents")
        this.checkSeed(seed)
        const directory = join(actor.stream.directory, "@" + first.content.id)
        if (existsSync(directory)) throw Error("agent directory already exists")
        first.metadata.source = source
        return () => { this.start(directory, seed.address, seed.entries) }
      }
      case "retireSubagent":
      case "activateSubagent": {
        const target = this.get(a.args.target)
        if (!target.address.startsWith(address + "/@")) throw Error("expected a descendant")
        if (target.active === (a.function === "activateSubagent")) throw Error("already in that state")
        return () => {
          target.experience({ type: "observation", content: a.function,
            metadata: { timestamp: now(), function: a.function, source } })
          if (target.active) this.recheck(target)
          else for (const [controller, owner] of this.calls) if (owner === target) controller.abort()
          this.time.schedule(this)
        }
      }
    }
    return () => {}
  }
}
