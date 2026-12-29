import type { AgentProcess } from "./agent.ts"
import type { AgentRuntime } from "./runtime.ts"
import { now } from "./schema.ts"

export const timeAddress = "@time"
export const timePrefix = timeAddress + "/events/"

export function timeOf(event: string) {
  const value = event.slice(timePrefix.length)
  const seconds = Number(value)
  if (!event.startsWith(timePrefix) || !/^(0|[1-9]\d*)$/.test(value) || seconds > 8_640_000_000_000) {
    throw Error("expected @time/events/<unix seconds>")
  }
  return seconds
}

type Alarm = {
  agent: AgentProcess
  subscription: AgentProcess["subscriptions"][number]
  timestamp: number
}

// The listeners' streams are the schedule. Only the next wake-up lives in memory.
export class TimeAgent {
  private timer?: NodeJS.Timeout

  stop() {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  schedule(runtime: AgentRuntime) {
    this.stop()
    if (!runtime.running) return

    const cutoff = Date.now()
    const due: Alarm[] = []
    let next = Infinity
    for (const agent of runtime.list()) {
      if (!agent.active) continue
      for (const subscription of agent.subscriptions) {
        if (!subscription.event.startsWith(timePrefix)) continue
        const timestamp = timeOf(subscription.event)
        if (timestamp * 1000 <= cutoff) due.push({ agent, subscription, timestamp })
        else next = Math.min(next, timestamp * 1000)
      }
    }

    for (const { agent, subscription, timestamp } of due.sort((a, b) => a.timestamp - b.timestamp)) {
      try {
        agent.experience({
          type: "observation",
          content: { timestamp },
          metadata: {
            timestamp: now(), function: "emit", source: subscription.event,
            subscription: subscription.index, revisit: subscription.revisitExperienceAt
          }
        }, subscription.interrupt ? "interrupt" : "schedule")
      } catch (error) {
        runtime.report(error, agent.address)
      }
    }

    if (next !== Infinity) {
      // Node's timeout is a signed 32-bit millisecond count. Recheck wall time on wake.
      const delay = Math.max(0, Math.min(next - Date.now(), 2_147_483_647))
      this.timer = setTimeout(() => this.schedule(runtime), delay)
    }
  }
}
