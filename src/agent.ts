import { actionSchema, decodeCall, modelTools, now, reactsToResult, type Experience, type IndexedExperience,
  type Json, type ModelOutput, type ModelRequest, type Range, type ToolContext } from "./schema.ts"
import { Stream, lineAddress, toolAt, validateState } from "./stream.ts"
import type { AgentRuntime, Invocation, Resolution } from "./runtime.ts"

type Draft = { text: string; timestamp: string; index: number }

// This summary goes to both the public stream and react/end subscribers.
function reactionError(error: unknown) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : ""
  const first = message.trim().split(/[\r\n]/, 1)[0] ?? ""
  if (/\b(?:authorization|bearer|api[_ -]?key|access[_ -]?token|password|sk-[\w-]+)\b/i.test(first)) {
    return "reaction failed (sensitive error details omitted)"
  }
  return first.slice(0, 300) || "reaction failed"
}

export class AgentProcess {
  readonly address: string
  readonly stream: Stream
  private readonly runtime: AgentRuntime
  private controller?: AbortController
  private current?: { index: number; started: number; contextUsed: number | null; contextWindow: number | null }
  private reaction = Promise.resolve()
  private scheduled = false
  private partial?: Draft
  private previews = new Set<(draft: Readonly<Draft>) => void>()
  onAppend?: (index: number) => void

  constructor(runtime: AgentRuntime, address: string, stream: Stream) {
    this.runtime = runtime
    this.address = address
    this.stream = stream
  }

  get type() { return this.stream.first.content.type }
  get metadata() { return this.stream.metadata }

  get active() { return this.metadata.active }

  get model() {
    const i = this.metadata.model
    return i === 0 ? this.stream.first.content.model : this.stream.action(i, "updateModel").args
  }

  get tools() { return Object.values(this.metadata.tools).map(index => ({ index, ...toolAt(this.stream.read(index)) })) }
  get grants() { return this.metadata.authority.map(index => ({ index, ...this.stream.action(index, "grant").args })) }
  get messageRedirect() {
    const index = this.metadata.messageRedirect
    if (index === null) return null
    const { to, except = [] } = this.stream.action(index, "redirectMessages").args
    return to === null ? null : { to, except }
  }
  get subscriptions() {
    return this.metadata.subscriptions.map(index => ({ index, ...this.stream.action(index, "listen").args }))
  }

  thought(content: string) {
    return this.experience({ type: "thought", content, metadata: { timestamp: now() } })
  }

  observe(content: Json) {
    return this.experience({ type: "observation", content, metadata: { timestamp: now() } })
  }

  /** Internal to the runtime. Model outputs can only submit actions and thoughts. */
  experience(entry: Experience, reaction: "interrupt" | "schedule" | "passive" = "interrupt") {
    const observation = entry.type === "observation"
    if (!this.active && !(observation && entry.metadata.function === "activateSubagent" && !entry.metadata.failed)) {
      throw Error("agent is retired")
    }
    if (observation && reaction === "interrupt") this.interrupt()
    this.runtime.publish(this, "experience/start")
    const index = this.stream.append(entry)
    this.onAppend?.(index)
    // An event or passive result can land while a thought is still being written.
    if (this.partial) this.preview("")
    this.runtime.publish(this, "experience/end", { index })
    if (observation && reaction !== "passive") this.react()
    return index
  }

  result(fn: string, source: string, content: Json, failed = false, react = true) {
    if (!this.active) return
    this.experience({ type: "observation", content,
      metadata: { timestamp: now(), function: fn, source, ...(failed && { failed: true }) } }, react ? "interrupt" : "passive")
  }

  act(input: unknown, invocation?: Invocation): number {
    if (!this.active) throw Error("agent is retired")
    const parsed = actionSchema.safeParse(input)
    if (!parsed.success) {
      if (invocation) throw Error("invalid tool action")
      const issue = parsed.error.issues[0]!
      const index = this.experience({ type: "observation",
        content: { error: "invalid action at " + issue.path.join(".") + " (" + issue.message + ")" },
        metadata: { timestamp: now(), failed: true } })
      return index
    }
    const a = parsed.data
    const fn = a.function
    const source = lineAddress(this.address, this.stream.length)
    this.runtime.publish(this, fn + "/start")
    const metadata = { timestamp: now(), ...(invocation && { source: invocation.source }) }
    const fail = (error: unknown) => {
      this.result(fn, source, { error: error instanceof Error ? error.message : String(error) },
        true, reactsToResult(a))
      invocation?.reject(error)
      this.runtime.publish(this, fn + "/end", { failed: true })
    }

    let execute: ReturnType<AgentRuntime["prepare"]>
    try {
      validateState(a, this.address, this.metadata, this.stream.length, i => this.stream.read(i))
      execute = this.runtime.prepare(this, a, source, invocation)
    } catch (error) {
      const index = this.experience({ type: "action", content: a, metadata: { ...metadata, rejected: true } })
      fail(error)
      return index
    }

    const index = this.experience({ type: "action", content: a, metadata })
    const finish = (value: Json | void) => {
      if (value !== undefined) this.result(fn, source, value, false, reactsToResult(a))
      if (invocation) {
        try {
          if (fn === "look" && value && typeof value === "object" &&
              "reference" in value && typeof value.reference === "string") {
            value = this.runtime.inspect(this, value.reference, {
              readers: [], path: [], budget: { bytes: 8 * 1024 * 1024 }
            })
          }
          invocation.resolve(value ?? null)
        } catch (error) { invocation.reject(error) }
      }
      this.runtime.publish(this, fn + "/end")
    }
    try {
      const work = execute()
      if (work instanceof Promise) this.runtime.track(work.then(finish, fail))
      else finish(work)
    } catch (error) {
      fail(error)
    }
    return index
  }

  resolve(ranges: Range[], resolution?: Resolution, length = this.stream.length): IndexedExperience[] {
    const read = (index: number) => this.stream.read(index, resolution?.budget)
    return Array.from(this.stream.indices(ranges, length), index => {
      const entry = read(index)
      const item: IndexedExperience = { index, ...entry }
      if (entry.type === "observation" && !entry.metadata.redacted) {
        const { revisit, function: fn } = entry.metadata
        if (revisit !== undefined) item.resolved = { index: revisit, ...read(revisit) }
        if (fn === "look" && entry.content && typeof entry.content === "object" &&
            "reference" in entry.content && typeof entry.content.reference === "string") {
          try { item.resolved = this.runtime.inspect(this, entry.content.reference, resolution) }
          catch { item.resolved = { error: "reference unavailable" } }
        }
      }
      return item
    })
  }

  attention(resolution?: Resolution, length = this.stream.length) {
    const { attention } = this.metadata
    return this.resolve(attention === null ? [[0, null]] : this.stream.action(attention, "updateAttention").args, resolution ?? {
      readers: [], path: [this.address + "/attention"], budget: { bytes: 64 * 1024 * 1024 }
    }, length)
  }

  private toolContext(): ToolContext {
    return {
      address: this.address,
      asset: target => this.runtime.asset(this, target),
      image: index => this.runtime.toolImage(this, index)
    }
  }

  buildRequest(length = this.stream.length): ModelRequest {
    const model = this.model
    if (!model) throw Error("agent has no model")
    return { model, tools: modelTools, attention: this.attention(undefined, length) }
  }

  // Previews are ephemeral. Only finishThought assigns a permanent stream index.
  watchThought(send: (draft: Readonly<Draft>) => void) {
    if (this.partial) send(this.partial)
    this.previews.add(send)
    return () => this.previews.delete(send)
  }

  private preview(delta: string) {
    const draft = this.partial = {
      timestamp: this.partial?.timestamp ?? now(),
      text: (this.partial?.text ?? "") + delta,
      index: this.stream.length
    }
    for (const send of this.previews) {
      try { send(draft) }
      catch (error) { this.previews.delete(send); this.runtime.report(error, this.address) }
    }
  }

  private finishThought(interrupted: boolean) {
    const draft = this.partial
    this.partial = undefined
    if (draft) this.experience({ type: "thought", content: draft.text,
      metadata: { timestamp: draft.timestamp, ...(interrupted && { interrupted: true }) } })
  }

  private accept(output: ModelOutput) {
    if (output.type === "usage") {
      if (this.current) {
        this.current.contextUsed = output.contextUsed
        this.current.contextWindow = output.contextWindow
      }
      return
    }
    if (output.type === "thoughtDelta") {
      if (output.text) this.preview(output.text)
      return
    }
    if (output.type === "thoughtEnd") return this.finishThought(false)
    if (this.partial) throw Error("action before thoughtEnd")
    if (output.type === "thought") return this.thought(output.content)
    if (output.type === "action") return this.act(output.action)
    const call = output.type === "invalid" ? output : decodeCall(output.name, output.input)
    if (call.error !== undefined) {
      this.experience({ type: "observation", content: { error: call.error },
        metadata: { timestamp: now(), failed: true } })
    } else this.act(call.action)
  }

  private finishReaction(interrupted: boolean, error?: string) {
    if (!this.current) return
    const { index, started, contextUsed, contextWindow } = this.current
    this.current = undefined
    this.finishThought(true)
    const durationMs = Math.round(performance.now() - started)
    this.result("react", lineAddress(this.address, index), {
      contextUsed, contextWindow, durationMs, ...(interrupted && { interrupted }), ...(error && { error })
    }, !!error, false)
    this.runtime.publish(this, "react/end", { interrupted, ...(error && { failed: true, error }) })
  }

  interrupt() {
    this.controller?.abort()
    this.finishReaction(true)
  }

  react() {
    if (this.scheduled || !this.runtime.running || !this.active || !this.model) return
    this.scheduled = true
    // Coalesce until the input boundary and wait for actual provider teardown.
    this.reaction = this.reaction.then(async () => {
      this.scheduled = false
      if (!this.runtime.running || !this.active || !this.model) return
      this.controller = new AbortController()
      const { signal } = this.controller
      const index = this.experience({ type: "action", content: { function: "react", args: {} },
        metadata: { timestamp: now() } })
      this.current = { index, started: performance.now(), contextUsed: null, contextWindow: null }
      this.runtime.publish(this, "react/start")
      let failure: string | undefined
      try {
        // The marker separates the input from the output of this reaction.
        const request = this.buildRequest(index)
        const { adapters } = this.runtime
        const { providers } = adapters
        const { provider } = request.model
        const streamModel = providers && Object.hasOwn(providers, provider) ? providers[provider] : adapters.streamModel
        if (!streamModel) throw Error("no adapter for " + provider)
        for await (const output of streamModel(request, signal, this.toolContext())) {
          if (signal.aborted) break
          this.accept(output)
          if (signal.aborted) break
        }
      } catch (error) {
        if (!signal.aborted) {
          failure = reactionError(error)
          this.runtime.report(error, this.address)
        }
      } finally {
        this.finishReaction(signal.aborted, failure)
      }
    })
    this.runtime.track(this.reaction)
  }
}
