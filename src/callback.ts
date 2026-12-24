import { createRequire } from "node:module"
import type ts from "typescript"
import type { Json } from "./schema.ts"

type Dispatch = (action: unknown) => Json
type Context = { locals: Json[]; dispatch: Dispatch }
type Expression = (context: Context) => Json
type Statement = (context: Context) => Json | undefined

const require = createRequire(import.meta.url)
const forbidden = new Set(["__proto__", "prototype", "constructor"])

// Count repeated references separately, before serialization or schema validation
// can expand a small tree of shared objects into a very large one.
function bounded(value: Json) {
  let remaining = 65536
  function visit(item: Json, depth: number) {
    remaining -= typeof item === "string" ? item.length + 1 : 1
    if (remaining < 0 || depth > 32) throw Error("callback data limit exceeded")
    if (item && typeof item === "object") {
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue
        remaining -= key.length
        visit((item as Record<string, Json>)[key]!, depth + 1)
      }
    }
  }
  visit(value, 0)
  return value
}

// TypeScript supplies only the parser. Build an interpreter from an allowlist
// of syntax nodes. No source, host object or JS function enters the value space.
export function compileCallback(source: string): (input: Json, dispatch: Dispatch) => Json {
  if (source.length > 8192) throw Error("callback source too long")
  const ts: typeof import("typescript") = require("typescript")
  const k = ts.SyntaxKind
  const file = ts.createSourceFile("callback.ts", source, ts.ScriptTarget.Latest)
  const statement = file.statements[0]
  if ((file as typeof file & { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics.length ||
      file.statements.length !== 1 || !statement || !ts.isExpressionStatement(statement) ||
      !ts.isArrowFunction(statement.expression)) throw Error("expected a callback arrow function")
  const fn = statement.expression
  if (fn.modifiers || fn.typeParameters || fn.type || fn.parameters.length < 1 || fn.parameters.length > 2 ||
      fn.parameters.some((p, i) => !ts.isIdentifier(p.name) || p.name.text !== (i ? "input" : "self") ||
        p.dotDotDotToken || p.initializer || p.modifiers || p.questionToken || p.type)) {
    throw Error("expected (self) or (self, input)")
  }

  let nodes = 0, calls = 0, slots = 1
  const bindings = new Map<string, number>()
  if (fn.parameters.length === 2) bindings.set("input", 0)
  function step() {
    if (++nodes > 256) throw Error("callback exceeds 256 steps")
  }
  function key(name: string) {
    if (forbidden.has(name)) throw Error("invalid callback property")
    return name
  }

  function expression(node: ts.Expression): Expression {
    step()
    if (ts.isParenthesizedExpression(node)) return expression(node.expression)
    if (ts.isStringLiteral(node)) return () => node.text
    if (ts.isNumericLiteral(node) && Number.isFinite(Number(node.text))) return () => Number(node.text)
    if (node.kind === k.NullKeyword) return () => null
    if (node.kind === k.TrueKeyword || node.kind === k.FalseKeyword) return () => node.kind === k.TrueKeyword
    if (ts.isIdentifier(node)) {
      const index = bindings.get(node.text)
      if (index === undefined) throw Error("unknown callback variable " + node.text)
      return ctx => ctx.locals[index] ?? null
    }
    if (ts.isPrefixUnaryExpression(node) && node.operator === k.ExclamationToken) {
      const operand = expression(node.operand)
      return ctx => !operand(ctx)
    }
    if (ts.isBinaryExpression(node)) {
      const left = expression(node.left), right = expression(node.right)
      switch (node.operatorToken.kind) {
        case k.EqualsEqualsEqualsToken: return ctx => left(ctx) === right(ctx)
        case k.ExclamationEqualsEqualsToken: return ctx => left(ctx) !== right(ctx)
        case k.AmpersandAmpersandToken: return ctx => left(ctx) && right(ctx)
        case k.BarBarToken: return ctx => left(ctx) || right(ctx)
      }
    }
    if (ts.isArrayLiteralExpression(node)) {
      const items = node.elements.map(expression)
      return ctx => bounded(items.map(item => item(ctx)))
    }
    if (ts.isObjectLiteralExpression(node)) {
      const fields = node.properties.map(p => {
        if (ts.isShorthandPropertyAssignment(p) && !p.objectAssignmentInitializer) {
          return [key(p.name.text), expression(p.name)] as const
        }
        if (!ts.isPropertyAssignment(p) || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
          throw Error("expected a plain callback property")
        }
        return [key(p.name.text), expression(p.initializer)] as const
      })
      return ctx => bounded(Object.fromEntries(fields.map(([name, read]) => [name, read(ctx)])))
    }
    if (ts.isPropertyAccessExpression(node) && !node.questionDotToken && ts.isIdentifier(node.name)) {
      const read = expression(node.expression), name = key(node.name.text)
      return ctx => {
        const data = read(ctx)
        if (data && typeof data === "object" && Object.hasOwn(data, name)) {
          return (data as Record<string, Json>)[name]!
        }
        return null
      }
    }
    if (ts.isCallExpression(node) && !node.questionDotToken && !node.typeArguments &&
        ts.isPropertyAccessExpression(node.expression) && !node.expression.questionDotToken &&
        ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "self" &&
        node.arguments.length === 1 && ts.isObjectLiteralExpression(node.arguments[0]!)) {
      const name = node.expression.name.text
      if (!["look", "message", "point", "emit"].includes(name)) throw Error("unsupported callback action " + name)
      if (++calls > 10) throw Error("callback exceeds 10 calls")
      const args = expression(node.arguments[0]!)
      return ctx => {
        const { reactToResult, ...data } = args(ctx) as Record<string, Json>
        return bounded(ctx.dispatch({ function: name, args: data, reactToResult }))
      }
    }
    throw Error("unsupported callback expression")
  }

  function compile(node: ts.Statement): Statement {
    step()
    if (ts.isBlock(node)) {
      const outer = new Map(bindings)
      const body = node.statements.map(compile)
      bindings.clear()
      for (const [name, index] of outer) bindings.set(name, index)
      return ctx => {
        for (const run of body) {
          const result = run(ctx)
          if (result !== undefined) return result
        }
      }
    }
    if (ts.isVariableStatement(node) && !node.modifiers && (node.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const) {
      const [decl] = node.declarationList.declarations
      if (!decl || node.declarationList.declarations.length !== 1 || !ts.isIdentifier(decl.name) ||
          decl.type || !decl.initializer || decl.name.text === "self" || bindings.has(decl.name.text)) {
        throw Error("expected a new callback constant")
      }
      const init = expression(decl.initializer), index = slots++
      bindings.set(decl.name.text, index)
      return ctx => { ctx.locals[index] = init(ctx); return undefined }
    }
    if (ts.isIfStatement(node)) {
      const condition = expression(node.expression)
      const yes = compile(node.thenStatement), no = node.elseStatement && compile(node.elseStatement)
      return ctx => condition(ctx) ? yes(ctx) : no?.(ctx)
    }
    if (ts.isReturnStatement(node)) return node.expression ? expression(node.expression) : () => null
    if (ts.isExpressionStatement(node)) {
      const run = expression(node.expression)
      return ctx => { run(ctx); return undefined }
    }
    throw Error("unsupported callback statement")
  }

  const run = ts.isBlock(fn.body) ? compile(fn.body) : expression(fn.body)
  return (input, dispatch) => run({ locals: [bounded(input)], dispatch }) ?? null
}
