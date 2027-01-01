import type { CodexRequest } from "../adapters/codex.ts"
import { assetImages, imageName } from "../adapters/assets.ts"
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import sharp from "sharp"
import { AgentRuntime, creation } from "../src/index.ts"

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rootnet-assets-"))
  const requests: CodexRequest[] = []
  const runtime = new AgentRuntime({ assetName: imageName, async *streamModel(req, _, context) {
    const images = await assetImages(req.attention, context)
    requests.push(images.length ? { ...req, images } : req)
  } })
  t.after(async () => { await runtime.stop(); rmSync(root, { recursive: true, force: true }) })
  const owner = runtime.create(join(root, "owner"), [creation({ id: "a", type: "natural", model: null })])
  const reader = runtime.create(join(root, "reader"), [creation({ id: "b", type: "artificial", model: { provider: "test", name: "test" } })])
  const folder = join(root, "owner/stream/assets")
  mkdirSync(folder, { recursive: true })
  const file = join(folder, "Screenshot at 10.34.52 PM.png")
  await sharp({ create: { width: 2000, height: 100, channels: 3, background: "red" } }).png().toFile(file)
  const add = () => owner.thought("![Screenshot at 10.34.52 PM.png](assets/Screenshot%20at%2010.34.52%E2%80%AFPM.png)")
  const grant = (target: string) => owner.act({ function: "grant", args: { permission: "look", to: "@b", target } })
  async function react(target?: string) {
    const n = requests.length
    if (target) reader.act({ function: "look", args: { target } })
    else reader.observe("again")
    await runtime.idle()
    assert.equal(requests.length, n + 1)
    return requests[n]!
  }
  return { owner, reader, react, add, grant, file, folder }
}

test("only direct asset looks in attention attach pixels; check current authority every reaction", async t => {
  const { owner, reader, react, add, grant } = await fixture(t)
  const index = add(), target = `@a/stream[${index}]`, asset = target + "/asset"
  assert.equal((await react(asset)).attention.at(-1)?.metadata.failed, true)
  const permission = grant(target)
  assert.equal((await react(target)).images, undefined)
  const req = await react(asset)
  const observation = req.attention.at(-1)!
  assert.equal(observation.metadata.assetTarget, asset)
  assert.deepEqual(observation.content, { name: "Screenshot at 10.34.52 PM.png" })
  assert.equal(req.images?.[0]?.index, observation.index)
  const meta = await sharp(req.images![0]!.jpeg).metadata()
  assert.deepEqual([meta.format, meta.width, meta.height], ["jpeg", 1800, 90])
  assert.deepEqual((await react()).images, req.images)
  owner.act({ function: "revoke", args: { index: permission } })
  const revoked = await react()
  assert.equal(revoked.images, undefined)
  assert.deepEqual(revoked.attention[observation.index]!.content, observation.content)
  assert.deepEqual(reader.resolve([observation.index])[0], observation)
  grant("@a/stream")
  assert.deepEqual((await react()).images, req.images)
})

test("only two latest distinct opens, none after dropping from attention", async t => {
  const { reader, react, add, grant } = await fixture(t)
  grant("@a/stream")
  const targets = [add(), add(), add()].map(i => `@a/stream[${i}]/asset`)
  await react(targets[0]); await react(targets[1])
  const third = (await react(targets[2])).attention.at(-1)!.index
  const req = await react(targets[1])
  assert.deepEqual(req.images?.map(i => i.index), [third, req.attention.at(-1)!.index])
  reader.act({ function: "updateAttention", args: [[reader.stream.length, null]] })
  assert.equal((await react()).images, undefined)
})

test("malformed, missing, corrupt and linked images fail closed without breaking reactions", async t => {
  const { owner, react, grant, folder, file } = await fixture(t)
  grant("@a/stream")
  symlinkSync(file, join(folder, "link.png"))
  writeFileSync(join(folder, "bad.png"), "not a png")
  for (const content of ["![](assets/..%2Fprivate.png)", "![](assets/%5Cprivate.png)", "see ![](assets/link.png)",
    "![](assets/link.png)", "![](assets/gone.jpg)", "![](assets/bad.png)"]) {
    const req = await react(`@a/stream[${owner.thought(content)}]/asset`)
    assert.equal(req.images, undefined)
    const last = req.attention.at(-1)!
    if (!last.metadata.failed) assert.deepEqual(last.resolved, { error: "image unavailable" })
  }
})

test("legacy asset references and nested snapshots never request image bytes", async t => {
  const { reader, grant, add, react } = await fixture(t)
  grant("@a/stream")
  const target = `@a/stream[${add()}]/asset`
  const legacy = reader.experience({ type: "observation", content: { reference: target },
    metadata: { timestamp: new Date().toISOString(), function: "look" } }, "passive")
  const old = await react()
  assert.equal(old.images, undefined)
  assert.deepEqual(old.attention[legacy], { index: legacy, ...reader.stream.read(legacy) })
  const opened = await react(target)
  assert.equal(opened.images?.length, 1)
  const saved = opened.attention.at(-1)!.index
  reader.act({ function: "updateAttention", args: [[reader.stream.length, null]] })
  const nested = await react(`@b/stream[${saved}]`)
  assert.equal(nested.images, undefined)
  assert.deepEqual(nested.attention.at(-1)!.content, reader.resolve([saved]))
})
