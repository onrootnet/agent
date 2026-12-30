import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs"
import { request } from "node:https"
import { join } from "node:path"
import { z } from "zod"
import { agentAddress, type Json } from "./schema.ts"

const secret = z.strictObject({
  value: z.string().regex(/^[!-~]+$/),
  agents: z.array(agentAddress).min(1),
  origin: z.string().refine(value => {
    const url = new URL(value)
    return url.protocol === "https:" && url.origin === value
  })
})
export type Secrets = Map<string, z.infer<typeof secret>>

export function loadSecrets(directory: string): Secrets {
  let fd: number | undefined
  try {
    fd = openSync(join(directory, ".rootnet.secrets.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.uid !== process.getuid?.()) throw Error()
    const data = JSON.parse(readFileSync(fd, "utf8"))
    if (!data || typeof data !== "object" || Array.isArray(data)) throw Error()
    const secrets: Secrets = new Map()
    for (const [name, entry] of Object.entries(data)) {
      if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(name) || name === "__proto__") throw Error()
      secrets.set(name, secret.parse(entry))
    }
    return secrets
  } catch (error) {
    if (fd === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return new Map()
    // Neither parser diagnostics nor file contents belong in logs or streams.
    throw Error("invalid .rootnet.secrets.json or unsafe permissions")
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

const options = z.strictObject({
  url: z.string(),
  method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
  headers: z.record(z.string(), z.union([z.string(), z.strictObject({
    secret: z.string(), prefix: z.enum(["", "Bearer "])
  })])),
  body: z.string().optional()
})
const reserved = /^(host|connection|content-length|transfer-encoding|upgrade|expect|trailer|te|proxy-.*)$/i

// Authorize the destination before resolving any reference. No redirects,
// agent-selected routing, ambient credentials or response headers.
export async function toolFetch(secrets: Secrets, owner: string, args: Json, signal: AbortSignal) {
  const parsed = options.safeParse(args)
  if (!parsed.success) throw Error("invalid fetch options")
  const { method, body } = parsed.data
  const url = URL.parse(parsed.data.url)
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash ||
      (body !== undefined && (method === "GET" || method === "HEAD"))) throw Error("invalid HTTPS request")
  const allowed = (entry: z.infer<typeof secret>) => entry.origin === url.origin && entry.agents.includes(owner)
  if (![...secrets.values()].some(allowed)) throw Error("fetch origin not configured for owner")
  const headers: Record<string, string> = Object.create(null)
  const used: string[] = []
  for (const [key, value] of Object.entries(parsed.data.headers)) {
    const name = key.toLowerCase()
    if (!/^[a-zA-Z0-9_-]+$/.test(key) || reserved.test(name) || Object.hasOwn(headers, name)) {
      throw Error("invalid fetch header")
    }
    if (typeof value === "string") {
      if (!/^[ -~]*$/.test(value)) throw Error("invalid fetch header")
      headers[name] = value
    } else {
      const entry = secrets.get(value.secret)
      if (!entry || !allowed(entry) || (name !== "authorization" && name !== "x-api-key")) {
        throw Error("secret use denied")
      }
      headers[name] = value.prefix + entry.value
      used.push(entry.value)
    }
  }
  if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body))
  try {
    signal.throwIfAborted()
    return await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(url, { agent: false, method, headers, signal, rejectUnauthorized: true }, res => {
        const chunks: Buffer[] = []
        let size = 0
        res.on("error", reject)
        res.on("data", chunk => {
          if ((size += chunk.length) > 8 * 1024 * 1024) res.destroy(Error("response too large"))
          else chunks.push(chunk)
        })
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString()
          if (!res.complete || used.some(value => text.includes(value))) return reject(Error())
          resolve({ status: res.statusCode!, body: text })
        })
      })
      req.on("error", reject)
      req.end(body)
    })
  } catch {
    throw Error("HTTPS request failed")
  }
}
