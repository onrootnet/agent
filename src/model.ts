import { z } from "zod"
import { actionSchema, type ModelRequest } from "./schema.ts"

// Provider functions describe actions. Only the runtime can execute them.
// Function parameters must be objects, so arrays and the tool union use an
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

export function modelTools(description?: string): ModelRequest["tools"] {
  return functions.map(({ spec }) => spec.name === "call" && description
    ? { ...spec, description: spec.description + "\n" + description } : spec)
}

// Do not echo untrusted argument values into a public stream.
export function decodeCall(name: string, input: unknown) {
  const tool = functions.find(t => t.spec.name === name)
  if (!tool) return { error: "unknown model function" }
  const parsed = tool.params.safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!
    const path = issue.path.join(".") || "root"
    const reason = name === "updateAttention" && issue.code === "invalid_union"
      ? "expected an index, [start, end] or [start, null]" : issue.code
    return { error: "invalid " + name + " arguments at " + path + " (" + reason + ")" }
  }
  const { reactToResult, ...fields } = parsed.data
  const args = !tool.flat && "args" in fields ? fields.args : fields
  return { action: { function: name, args, ...(reactToResult === undefined ? {} : { reactToResult }) } }
}
