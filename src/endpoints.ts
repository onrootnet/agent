import { request } from "node:http"
import { join } from "node:path"
import type { Adapters, Json, Tool } from "./schema.ts"

// Only the host chooses the socket directory. A definition cannot supply a
// filesystem path, a remote URL or a different operation.
export function endpoints(directory: string): Required<Pick<Adapters, "callTool" | "toolImage">> {
  async function send(tool: Tool, input: Json, caller: string, target: string, path: "/call" | "/image") {
    const name = /^rootnet:([a-zA-Z0-9_-]+)$/.exec(tool.endpoint)?.[1]
    if (!name) throw Error("unsupported tool endpoint")
    const socketPath = join(directory, name + ".sock")
    if (Buffer.byteLength(socketPath) > 103) throw Error("tool socket path too long")
    return new Promise<Json>((resolve, reject) => {
      const req = request({ socketPath, path, method: "POST", agent: false,
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(path === "/image" ? 5000 : 3700000)
      }, res => {
        const chunks: Buffer[] = []
        let size = 0
        res.on("data", chunk => {
          if ((size += chunk.length) > 8 * 1024 * 1024) res.destroy(Error("tool response too large"))
          else chunks.push(chunk)
        })
        res.on("error", () => reject(Error("incomplete tool response")))
        res.on("end", () => {
          try {
            const result = JSON.parse(Buffer.concat(chunks).toString())
            if (res.statusCode === 200) resolve(result)
            else reject(Error(typeof result?.error === "string" ? result.error : "tool request failed"))
          } catch { reject(Error("invalid tool response")) }
        })
      })
      req.on("error", () => reject(Error(tool.endpoint + " unavailable or interrupted")))
      req.end(JSON.stringify({ caller, target, input }))
    })
  }
  return {
    callTool: (tool, input, caller, target) => send(tool, input, caller, target, "/call"),
    async toolImage(tool, id, caller, target) {
      const image = await send(tool, id, caller, target, "/image")
      if (typeof image === "string") return Buffer.from(image, "base64")
    }
  }
}
