import { z } from "zod"

const id = z.string().regex(/^[\p{L}\p{N}_-]+$/u)
export const agentAddress = z.string().regex(/^@[\p{L}\p{N}_-]+(?:\/@[\p{L}\p{N}_-]+)*$/u)
const address = z.string().regex(/^@[\p{L}\p{N}_-]+(?:\/@[\p{L}\p{N}_-]+)*(?:\/[\p{L}\p{N}_/-]+(?:\[\d+(?:-\d+)?\])?)?$/u)
const pointer = z.string().regex(/^[\p{L}_][\p{L}\p{N}_-]*$/u)
const streamLookup = z.string().regex(/^@[\p{L}\p{N}_-]+(?:\/@[\p{L}\p{N}_-]+)*\/stream\[(?:[\p{L}_][\p{L}\p{N}_-]*|-[1-9]\d*:?)\]$/u)
const assetLookup = z.string().regex(/^@[\p{L}\p{N}_-]+(?:\/@[\p{L}\p{N}_-]+)*\/stream\[\d+\]\/asset$/u)
const index = z.int().nonnegative()
const range = z.union([index, z.tuple([index, index])])
const selection = z.array(z.union([range, pointer])).min(1)
const openRange = z.tuple([index, z.null()])
const object = z.record(z.string(), z.json())
const model = z.strictObject({ provider: z.string().min(1), name: z.string().min(1), options: object.optional() })
const tool = z.strictObject({
  id, description: z.string(), execute: z.string().regex(/^\s*async\b/, "expected async JavaScript function source"), input: object, output: object
})
const grant = z.strictObject({
  to: address, permission: z.enum(["look", "message", "call", "listen"]), target: address
})
const subscription = z.strictObject({ event: address, revisitExperienceAt: index.optional(), interrupt: z.boolean().optional() })
const reactToResult = z.boolean().optional().describe("An action result triggers a new reaction unless false.")

function action<const K extends string, T extends z.ZodType>(name: K, args: T) {
  return z.strictObject({ function: z.literal(name), args, reactToResult })
}

const byIndex = z.strictObject({ index })
const target = z.strictObject({ target: address })

export const actionSchema = z.discriminatedUnion("function", [
  action("updateAttention", z.array(z.union([range, pointer, openRange])).min(1))
    .describe("Ordered indices, pointer names, and inclusive ranges. End with one [start, null] range."),
  action("updateModel", model.nullable()),
  action("grant", grant).describe("Grant access to your own resources, or delegate access you have to a descendant. Delegated access lasts only while you have it."),
  action("revoke", byIndex).describe("Use the original grant index."),
  action("updatePointer", z.strictObject({ name: pointer, selection: selection.nullable() }))
    .describe("Name an ordered selection of indices, inclusive ranges and other pointers. Use null to delete an unused name."),
  action("look", z.strictObject({ target: z.union([address, streamLookup, assetLookup]), reactToResult }))
    .describe("Read an agent or its /stream, /attention, /pointers/name, /authority, /tools, /subagents, /subscriptions or /messageRedirect. Stream selectors include [2-5], [-1], [-10:], [name] and [42]/asset. References resolve with current access."),
  action("message", z.strictObject({ to: address, message: z.string(), reactToResult }))
    .describe("Send a message to an agent, following its message redirects."),
  action("redirectMessages", z.strictObject({ to: agentAddress.nullable(), except: z.array(agentAddress).optional() }))
    .describe("Redirect incoming messages except those from the listed original senders. Use [] for no exceptions and null as the destination to clear."),
  action("emit", z.strictObject({ event: id, payload: z.json() })),
  action("listen", subscription)
    .describe("Listen at an agent's /events/name, /events/function/start or /events/function/end. One-shot timers use @time/events/<unix seconds>. Delivery schedules a reaction. Use interrupt: true only to interrupt an ongoing reaction. revisitExperienceAt selects a local index."),
  action("unlisten", byIndex).describe("Use the listen action index."),
  action("createTool", tool).describe("Define async (self, input) => result as JavaScript source. Use self.look, self.message, self.emit, self.call, self.env and fetch."),
  action("updateTool", tool).describe("Replace the complete definition by id."),
  action("deleteTool", z.strictObject({ id })),
  action("call", z.strictObject({ tool: address, input: z.json(), reactToResult }))
    .describe("Append /tools/name to the tool owner's address."),
  // Initial experiences are validated in order against the new agent's own stream.
  action("createSubagent", z.array(z.json()).min(1))
    .describe('Supply initial experiences. The first is an observation with content {id, type: "artificial", model: null or {provider, name}} and metadata {function: "create", timestamp}. Use an ISO 8601 timestamp. Initial actions set up the subagent without running external effects.'),
  action("retireSubagent", target),
  action("activateSubagent", target),
])

const timestamp = z.iso.datetime({ offset: true })
export const creationSchema = z.strictObject({
  type: z.literal("observation"),
  content: z.discriminatedUnion("type", [
    z.strictObject({ id, type: z.literal("natural"), model: z.null() }),
    z.strictObject({ id, type: z.literal("artificial"), model: model.nullable() })
  ]),
  metadata: z.strictObject({ timestamp, function: z.literal("create"), source: address.optional() })
})

const metadata = z.strictObject({
  timestamp,
  function: z.string().optional(),
  source: address.optional(),
  from: agentAddress.optional(),
  event: address.optional(),
  to: address.optional(),
  via: z.array(agentAddress).optional(),
  redirectFailed: z.literal(true).optional(),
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

// Historical actions are readable but not callable.
const edit = action("editExperience", z.strictObject({ index, content: z.json() }))
const point = action("point", z.strictObject({ name: pointer, index: index.nullable() }))
const reaction = z.strictObject({ function: z.literal("react"), args: z.strictObject({}) })

export const experienceSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("thought"), content: z.string(), metadata }),
  z.strictObject({ type: z.literal("action"), content: z.union([actionSchema, reaction, point, edit]), metadata }),
  z.strictObject({ type: z.literal("observation"), content: z.json(), metadata })
])

export type Json = z.infer<ReturnType<typeof z.json>>
export type Model = z.infer<typeof model>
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
export type Range = Extract<Action, { function: "updateAttention" }>["args"][number]
export type IndexedExperience = Experience & { index: number; resolved?: Json }

export type ModelRequest = {
  model: Model
  tools: { name: string; description: string; inputSchema: z.core.JSONSchema.JSONSchema }[]
  attention: IndexedExperience[]
}

export type ModelOutput =
  | { type: "thought"; content: string }
  | { type: "invalid"; error: string }
  | { type: "thoughtDelta"; text: string }
  | { type: "thoughtEnd" }
  | { type: "usage"; contextUsed: number | null; contextWindow: number | null }
  | { type: "call"; name: string; input: unknown }
  | { type: "action"; action: unknown } // validated by act

export type ModelAdapter = (request: ModelRequest, signal: AbortSignal, context: ToolContext) => AsyncIterable<ModelOutput>
export type ToolContext = {
  address: string
  asset: (target: string) => { directory: string; name: string }
  image: (index: number) => Promise<Buffer | undefined>
}

export type Adapters = {
  providers?: Record<string, ModelAdapter>
  streamModel?: ModelAdapter
  assetName?: (entry: Experience) => string
  toolImage?: (tool: Tool, id: string, caller: string, target: string) => Promise<Buffer | undefined>
  onError?: (error: unknown, agent: string) => void
}

export const now = () => new Date().toISOString()

export function creation(content: Creation["content"]): Creation {
  return creationSchema.parse({ type: "observation", content, metadata: { function: "create", timestamp: now() } })
}

// Provider functions describe actions. Only the runtime can execute them.
// Function parameters must be objects, so arrays and nullable values use an
// args field. Common actions such as message take their fields directly.
const functions = actionSchema.options.map(action => {
  const { args, reactToResult } = action.shape
  const name = action.shape.function.value
  const flat = args instanceof z.ZodObject
  const params = flat ? args.extend({ reactToResult }) : z.strictObject({ args, reactToResult })
  const { $schema, ...inputSchema } = z.toJSONSchema(params)
  const spec = { name, description: action.description ?? "rootnet action " + name, inputSchema }
  return { spec, flat, params }
})

export const modelTools = functions.map(({ spec }) => spec)

// Do not echo untrusted argument values into a public stream.
export function decodeCall(name: string, input: unknown) {
  const tool = functions.find(t => t.spec.name === name)
  if (!tool) return { error: "unknown model function" }
  const parsed = tool.params.safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!
    const path = issue.path.join(".") || "root"
    const reason = name === "updateAttention" && issue.code === "invalid_union"
      ? "expected an index, pointer, [start, end] or [start, null]" : issue.code
    return { error: "invalid " + name + " arguments at " + path + " (" + reason + ")" }
  }
  const { reactToResult, ...fields } = parsed.data
  const args = !tool.flat && "args" in fields ? fields.args : fields
  return { action: { function: name, args, ...(reactToResult === undefined ? {} : { reactToResult }) } }
}
