import { z } from "zod"

const id = z.string().regex(/^[\p{L}\p{N}_-]+$/u)
const address = z.string().regex(/^@[\p{L}\p{N}_-]+(?:\/@[\p{L}\p{N}_-]+)*(?:\/[\p{L}\p{N}_/-]+(?:\[\d+(?:-\d+)?\])?)?$/u)
const pointer = z.string().regex(/^[\p{L}_][\p{L}\p{N}_-]*$/u)
const streamLookup = z.string().regex(/^@[\p{L}\p{N}_-]+(?:\/@[\p{L}\p{N}_-]+)*\/stream\[(?:[\p{L}_][\p{L}\p{N}_-]*|-[1-9]\d*:?)\]$/u)
const assetLookup = z.string().regex(/^@[\p{L}\p{N}_-]+(?:\/@[\p{L}\p{N}_-]+)*\/stream\[\d+\]\/asset$/u)
const index = z.int().nonnegative()
const range = z.union([index, z.tuple([index, index])])
const openRange = z.tuple([index, z.null()])
const object = z.record(z.string(), z.json())
const model = z.strictObject({ provider: z.string().min(1), name: z.string().min(1), options: object.optional() })
const externalTool = z.strictObject({
  id, description: z.string(), endpoint: z.string().min(1), input: object, output: object
})
const internalTool = z.strictObject({
  id, description: z.string().optional(), execute: z.string().min(1).max(8192),
  input: object.optional(), output: object.optional()
})
const tool = z.union([externalTool, internalTool])
const grant = z.strictObject({
  to: address, permission: z.enum(["look", "message", "call", "listen"]), target: address
})
const subscription = z.strictObject({ event: address, experience: index.optional() })
const conditioning = z.strictObject({ experiences: z.array(range).min(1), reward: z.string().min(1) })

const reactToResult = z.boolean().optional()

function action<const K extends string, T extends z.ZodType>(name: K, args: T) {
  return z.strictObject({ function: z.literal(name), args, reactToResult })
}

const byIndex = z.strictObject({ index })
const target = z.strictObject({ target: address })

export const actionSchema = z.discriminatedUnion("function", [
  action("updateAttention", z.array(z.union([range, openRange])).min(1))
    .describe("i choose indices and ranges from my stream. i end with [start, null] to include future experiences."),
  action("updateModel", model),
  action("addConditioning", conditioning),
  action("removeConditioning", byIndex).describe("i use the index of the action that added the conditioning."),
  action("grant", grant).describe("i give one agent permission to use a specific resource of mine."),
  action("revoke", byIndex).describe("i use the index of the original grant."),
  action("point", z.strictObject({ name: pointer, index: index.nullable() }))
    .describe("i name an experience in my stream. reusing the name moves it. a null index clears it."),
  action("look", z.strictObject({ target: z.union([address, streamLookup, assetLookup]), reactToResult }))
    .describe("i can add /stream, /attention, /conditioning, /authority, /tools, /subagents or /subscriptions to an agent's address. /attention and /conditioning give live references to the selected experiences and conditioning rewards. /stream gives the length. /stream[2-5] includes both ends. /stream[-1] is the latest experience. /stream[-10:] gives up to ten recent experiences. /stream[draft] follows a named pointer. /stream[42]/asset opens an attached image. the two latest distinct image looks in my attention include previews. i see the current contents of a reference in resolved if i still have access."),
  action("message", z.strictObject({ to: address, message: z.string(), reactToResult }))
    .describe("i address the intended agent. rootnet follows its redirects. incoming messages have the original sender's action in metadata.source and intended recipient in metadata.to. a receipt confirms delivery."),
  action("redirect", z.strictObject({ to: address.nullable() }))
    .describe("i redirect my incoming messages to an agent i can message, or clear with null. messages from that agent to me arrive directly. i can look at my /redirect."),
  action("emit", z.strictObject({ event: id, payload: z.json() })),
  action("listen", subscription)
    .describe("i listen at an agent's /events/name, /events/function/start or /events/function/end. i can also listen once at @time/events/<unix seconds>. i can choose an experience to revisit when the event arrives."),
  action("unlisten", byIndex).describe("i use the index of the listen action."),
  action("createTool", tool)
    .describe("i can use an external endpoint or a callback that acts as me. a callback like (self, input) => { return input } can use const, if, return, json values and up to ten calls to self.look, self.message, self.point or self.emit."),
  action("updateTool", z.strictObject({ index, tool })),
  action("deleteTool", byIndex),
  action("call", z.strictObject({ tool: address, input: z.json(), reactToResult }))
    .describe("i add /tools/name to the tool owner's address."),
  // Initial experiences are validated in order against the new agent's own stream.
  action("create", z.array(z.json()).min(1))
    .describe('i give my subagent a list of initial experiences. the first is an observation with content {id, type: "artificial", model: {provider, name}} and metadata {function: "create", timestamp}. i use an iso 8601 timestamp. initial actions set up the subagent without running external effects.'),
  action("retire", target),
  action("activate", target),
  action("editExperience", z.strictObject({ index, content: z.json() })),
  action("redactExperience", byIndex)
])

const timestamp = z.iso.datetime({ offset: true })
export const creationSchema = z.strictObject({
  type: z.literal("observation"),
  content: z.discriminatedUnion("type", [
    z.strictObject({ id, type: z.literal("natural"), model: z.null() }),
    z.strictObject({ id, type: z.literal("artificial"), model })
  ]),
  metadata: z.strictObject({ timestamp, function: z.literal("create"), source: address.optional() })
})

const metadata = z.strictObject({
  timestamp,
  function: z.string().optional(),
  source: address.optional(),
  to: address.optional(),
  interrupted: z.literal(true).optional(),
  rejected: z.literal(true).optional(),
  failed: z.literal(true).optional(),
  revisit: index.optional(),
  subscription: index.optional(),
  redacted: z.literal(true).optional(),
  author: z.string().optional(),
  reaction: z.string().optional(),
  message: z.string().optional(),
  failure: z.string().optional(),
  asset: z.strictObject({ name: z.string(), path: z.string() }).optional(),
  url: z.string().optional(),
  timestampSource: z.enum(["import", "migration"]).optional()
})

export const experienceSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("thought"), content: z.string(), metadata }),
  z.strictObject({ type: z.literal("action"), content: actionSchema, metadata }),
  z.strictObject({ type: z.literal("observation"), content: z.json(), metadata })
])

export type Json = z.infer<ReturnType<typeof z.json>>
export type Model = z.infer<typeof model>
export type ExternalTool = z.infer<typeof externalTool>
export type Tool = z.infer<typeof tool>
export type Grant = z.infer<typeof grant>
export type Action = z.infer<typeof actionSchema>
export function reactsToResult(a: Action) {
  if (a.function === "look" || a.function === "message" || a.function === "call") {
    return a.reactToResult ?? a.args.reactToResult ?? true
  }
  return a.reactToResult ?? true
}

export type Creation = z.infer<typeof creationSchema>
export type Experience = z.infer<typeof experienceSchema>
export type Range = z.infer<typeof range> | z.infer<typeof openRange>
export type IndexedExperience = Experience & { index: number; resolved?: Json }

export type ModelRequest = {
  images?: { index: number; jpeg: Buffer }[]
  model: Model
  system: string
  tools: { name: string; description: string; inputSchema: z.core.JSONSchema.JSONSchema }[]
  conditioning: { index: number; experiences: IndexedExperience[]; reward: string }[]
  attention: IndexedExperience[]
}

export type ModelOutput =
  | { type: "thoughtDelta"; text: string }
  | { type: "thoughtEnd" }
  | { type: "call"; name: string; input: unknown }
  | { type: "action"; action: Action } // already structured adapters

export type ModelAdapter = (request: ModelRequest, signal: AbortSignal) => AsyncIterable<ModelOutput>
export type ToolContext = {
  address: string
  canCall: (target: string, endpoint: string) => boolean
}

export type Adapters = {
  providers?: Record<string, ModelAdapter>
  streamModel?: ModelAdapter
  describe?: (context: ToolContext) => string
  images?: (attention: IndexedExperience[], context: ToolContext) => ModelRequest["images"]
  callTool?: (tool: ExternalTool, input: Json, caller: string, target: string) => Promise<Json>
  onError?: (error: unknown, agent: string) => void
}

export const now = () => new Date().toISOString()

export function creation(content: Creation["content"]): Creation {
  return creationSchema.parse({ type: "observation", content, metadata: { function: "create", timestamp: now() } })
}
