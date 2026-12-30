import { Worker } from "node:worker_threads"
import type { Json, Tool } from "./schema.ts"

type Primitive = "look" | "message" | "emit" | "call" | "fetch"
export type Request = { id: number; fn: Primitive; args: Json }
export type Reply = { id: number; value: string; failed: boolean }
export type Result = { wait: Request[] } | { result: Json } | { error: string }

// Bound not just bytes, but also the work of cloning and walking the tree.
export function encode(value: Json, batch = { bytes: 0, nodes: 0 }): string {
  const limit = 8 << 20
  let chars = 0
  function check(v: Json, depth: number) {
    if (typeof v === "string") chars += v.length
    if (depth > 64 || ++batch.nodes > 100_000 || chars > limit) throw Error("tool message limit exceeded")
    if (typeof v === "number" && !Number.isFinite(v)) throw Error("invalid JSON number")
    if (v && typeof v === "object") {
      if (Array.isArray(v)) {
        for (const item of v) check(item, depth + 1)
      } else {
        for (const key of Object.keys(v)) {
          chars += key.length
          check(v[key]!, depth + 1)
        }
      }
    }
  }
  check(value, 0)
  const text = JSON.stringify(value)
  if ((batch.bytes += Buffer.byteLength(text)) > limit) throw Error("tool message limit exceeded")
  return text
}

export async function runTool(
  tool: Tool, input: Json, env: string[],
  dispatch: (fn: Primitive, args: Json) => Promise<Json>, signal: AbortSignal
): Promise<Json> {
  signal.throwIfAborted()
  const url = new URL(import.meta.url.endsWith(".ts") ? "./sandbox-worker.ts" : "./sandbox-worker.js", import.meta.url)
  const worker = new Worker(url, {
    workerData: { tool: encode(tool), input: encode(input), env: encode(env) },
    env: {}, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 }
  })
  const { promise, resolve, reject } = Promise.withResolvers<Json>()
  const abort = () => reject(Error("tool aborted"))
  signal.addEventListener("abort", abort, { once: true })
  worker.once("error", () => reject(Error("tool worker failed")))
  worker.once("exit", () => reject(Error("tool worker exited")))

  // The worker yields only with an empty job queue. Wake it with one reply
  // at a time so that waiting for I/O costs nothing against its time budget.
  let remaining = 5000, started = performance.now(), waiting = false, done = false
  const timeout = () => reject(Error("tool execution time limit exceeded"))
  let timer = setTimeout(timeout, remaining)
  const replies: Reply[] = []
  let queuedBytes = 0
  function resume() {
    if (done || !waiting || !replies.length) return
    waiting = false
    started = performance.now()
    timer = setTimeout(timeout, remaining)
    const reply = replies.shift()!
    queuedBytes -= Buffer.byteLength(reply.value)
    worker.postMessage(reply)
  }
  async function send({ id, fn, args }: Request) {
    let value: string, failed = false
    try {
      const result = await dispatch(fn, args)
      if (done) return
      value = encode(result)
    } catch (e) {
      const message = e instanceof Error ? e.message : "dispatch failed"
      if (done) return
      failed = true
      value = JSON.stringify(message.slice(0, 4096))
    }
    if ((queuedBytes += Buffer.byteLength(value)) > 16 << 20) throw Error("tool reply queue limit exceeded")
    replies.push({ id, value, failed })
    resume()
  }
  worker.on("message", (message: Result) => {
    clearTimeout(timer)
    remaining -= performance.now() - started
    if (remaining <= 0) return timeout()
    if ("error" in message) return reject(Error(message.error))
    if ("result" in message) return resolve(message.result)
    waiting = true
    for (const request of message.wait) {
      if (!done && !signal.aborted) send(request).catch(reject)
    }
    resume()
  })
  try {
    return await promise
  } finally {
    done = true
    clearTimeout(timer)
    signal.removeEventListener("abort", abort)
    worker.removeAllListeners("message")
    void worker.terminate()
  }
}
