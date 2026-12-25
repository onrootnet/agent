import { constants } from "node:fs"
import { lstat, open } from "node:fs/promises"
import { join } from "node:path"
import type { Experience, IndexedExperience, ToolContext } from "../src/schema.ts"

// The client writes one standalone, percent-encoded asset link per upload.
// Never interpret message bodies, tool output, or arbitrary Markdown as paths.
export function imageName(entry: Experience) {
  if (entry.type !== "thought" || entry.metadata.redacted) throw Error("no image attachment")
  const link = /^!\[(?:\\[\[\]]|[^\[\]\\\r\n])*\]\(assets\/([^/]+)\)$/.exec(entry.content)
  const name = link && decodeURIComponent(link[1]!)
  if (!name || /[\\/\x00-\x1f\x7f\u2028\u2029]/.test(name) || !/\.(png|jpe?g|webp|gif)$/i.test(name)) {
    throw Error("no supported image attachment")
  }
  return name
}

export async function preview(directory: string, name: string) {
  const stream = join(directory, "stream"), folder = join(stream, "assets")
  if (!(await lstat(stream)).isDirectory() || !(await lstat(folder)).isDirectory()) throw Error("invalid asset directory")
  const file = await open(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let data: Buffer
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > 32 * 1024 * 1024) throw Error("invalid asset")
    data = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset)
      if (!bytesRead) throw Error("incomplete asset")
      offset += bytesRead
    }
  } finally { await file.close() }

  // Only decode raster images. Keep the optional native decoder off the startup path.
  if (!(data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
        data.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ||
        /^GIF8[79]a/.test(data.toString("latin1", 0, 6)) ||
        (data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP"))) {
    throw Error("unsupported image")
  }
  const { default: sharp } = await import("sharp")
  return sharp(data, { limitInputPixels: 40_000_000, autoOrient: true })
    .resize(1800, 1800, { fit: "inside", withoutEnlargement: true })
    .flatten({ background: "white" }).jpeg({ quality: 85 }).timeout({ seconds: 5 }).toBuffer()
}

export async function assetImages(attention: IndexedExperience[], context: ToolContext) {
  const assetTarget = /\/stream\[(\d+)\]\/asset$/
  const result: { index: number; jpeg: Buffer }[] = []
  const selected = new Map<string, typeof attention[number]>()
  for (const item of attention.slice().reverse()) {
    if (item.type !== "observation" || item.metadata.function !== "look" || item.metadata.failed ||
        item.metadata.redacted || !item.content || typeof item.content !== "object" || !("reference" in item.content)) continue
    const target = item.content.reference
    if (typeof target !== "string" || !assetTarget.test(target) || !item.resolved ||
        typeof item.resolved !== "object" || !("name" in item.resolved) || selected.has(target)) continue
    if (selected.size < 2) selected.set(target, item)
    else item.resolved = { error: "image omitted: two newer assets in attention" }
  }
  const images = await Promise.all([...selected].reverse().map(async ([target, item]) => {
    try {
      const { directory, name } = context.asset(target)
      const jpeg = await preview(directory, name)
      return { target, item, name, jpeg }
    } catch { item.resolved = { error: "image unavailable" } }
  }))
  // Authority or source contents may have changed while decoding either image.
  for (const image of images) {
    if (!image) continue
    const { target, item, name, jpeg } = image
    try {
      if (context.asset(target).name !== name) throw Error("asset changed")
      result.push({ index: item.index, jpeg })
    } catch { item.resolved = { error: "reference unavailable" } }
  }
  return result
}
