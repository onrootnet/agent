import { z } from "zod"
import type { Action, ModelOutput, ModelRequest } from "../src/schema.ts"

// Strict output needs closed objects with every field required. Only open-ended
// JSON values travel as strings. The runtime checks the decoded actions again.
const json = z.string().transform((text, ctx): unknown => {
  try { return JSON.parse(text) }
  catch {
    ctx.addIssue({ code: "custom", message: "expected JSON" })
    return z.NEVER
  }
}).describe("A JSON-encoded value, including quotes for a string.")
const text = z.string()
const index = z.int().nonnegative()
const byIndex = z.strictObject({ index })
const target = z.strictObject({ target: text })
const tool = z.strictObject({ id: text, description: text, endpoint: text, input: json, output: json })
const range = z.array(index).length(2)
const args = {
  updateAttention: z.array(z.union([index, text, z.array(index.nullable()).length(2)])).min(1),
  updatePointer: z.strictObject({ name: text, selection: z.array(z.union([index, text, range])).min(1).nullable() }),
  updateModel: z.strictObject({ provider: text, name: text, options: json.nullable() })
    .transform(({ options, ...model }) => options === null ? model : { ...model, options }).nullable(),
  grant: z.strictObject({ to: text, permission: z.enum(["look", "message", "call", "listen"]), target: text }),
  revoke: byIndex,
  look: target,
  message: z.strictObject({ to: text, message: text }),
  redirectMessages: z.strictObject({ to: text.nullable(), except: z.array(text) }),
  emit: z.strictObject({ event: text, payload: json }),
  listen: z.strictObject({ event: text, revisitExperienceAt: index.nullable(), interrupt: z.boolean() })
    .transform(({ revisitExperienceAt, ...rest }) => revisitExperienceAt === null ? rest : { ...rest, revisitExperienceAt }),
  unlisten: byIndex,
  createTool: tool,
  updateTool: z.strictObject({ index, tool }),
  deleteTool: byIndex,
  call: z.strictObject({ tool: text, input: json }),
  createSubagent: json.describe("A JSON-encoded array of initial experiences."),
  retireSubagent: target,
  activateSubagent: target
} satisfies Record<Action["function"], z.ZodType>

export function responseFormat(tools: ModelRequest["tools"]) {
  const [first, ...rest] = tools.map(({ name, description }) => z.strictObject({
    function: z.enum([name]), args: args[name as Action["function"]],
    reactToResult: z.boolean().describe("Use true unless the result should be passive.")
  }).describe(description))
  if (!first) throw Error("missing action definitions")
  const item = z.discriminatedUnion("type", [
    z.strictObject({ type: z.enum(["thought"]), content: text }),
    z.strictObject({ type: z.enum(["action"]), content: z.discriminatedUnion("function", [first, ...rest]) })
  ])
  const response = z.strictObject({ experiences: z.array(item) })
  const { $schema, ...outputSchema } = z.toJSONSchema(response, {
    io: "input",
    // Strict providers accept anyOf, not oneOf. The tags are mutually exclusive.
    override({ jsonSchema }) {
      if (jsonSchema.oneOf) {
        jsonSchema.anyOf = jsonSchema.oneOf
        delete jsonSchema.oneOf
      }
    }
  })

  // Parse the envelope once, but only decode each entry when the runtime asks
  // for it. An interruption can close the iterator at any yield.
  function* decode(answer: string): Generator<ModelOutput> {
    let value: unknown
    try { value = JSON.parse(answer) } catch { throw Error("invalid response JSON") }
    const envelope = z.strictObject({ experiences: z.array(z.unknown()) }).safeParse(value)
    if (!envelope.success) throw Error("invalid response envelope")
    for (const [i, raw] of envelope.data.experiences.entries()) {
      const result = item.safeParse(raw)
      if (!result.success) {
        const issue = result.error.issues[0]!
        const field = issue.path.join(".") || "experience"
        yield { type: "invalid", error: `item ${i + 1}: invalid ${field} (${issue.code})` }
        return
      }
      const entry = result.data
      if (entry.type === "thought") yield entry
      else yield { type: "action", action: entry.content }
    }
  }
  return { outputSchema, decode }
}
