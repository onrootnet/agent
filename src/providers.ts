import { streamCodex } from "./codex.ts"
import type { Adapters, ModelAdapter } from "./schema.ts"

const builtins = new Map<string, ModelAdapter>([["codex", streamCodex]])

export function providerFor(adapters: Adapters, name: string) {
  const { providers, streamModel } = adapters
  if (providers && Object.hasOwn(providers, name)) return providers[name]
  return streamModel ?? builtins.get(name)
}
