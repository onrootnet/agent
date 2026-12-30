import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentRuntime, creation } from '../src/index.ts'
import { loadSecrets, toolFetch } from '../src/secrets.ts'

const value = 'dummy-only-credential'
const agents = ['@me']
const origin = 'https://example.invalid'
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'rootnet-secrets-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, '.rootnet.secrets.json')
  const write = (data: unknown) => writeFileSync(file, JSON.stringify(data), { mode: 0o600 })
  return { dir, file, write }
}

test('missing secrets are empty; malformed or unsafe files fail without exposing contents', t => {
  const { dir, file, write } = fixture(t)
  assert.equal(loadSecrets(dir).size, 0)
  const invalid = () => assert.throws(() => loadSecrets(dir), { message: 'invalid .rootnet.secrets.json or unsafe permissions' })
  writeFileSync(file, value, { mode: 0o600 })
  invalid()
  const entry = { value, agents, origin }
  for (const patch of [{ origin: 'http://example.invalid' }, { origin: origin + '/path' },
    { agents: ['@me/*'] }, { agents: [] }, { value: 'a\nb' }, { header: 'Authorization' }]) {
    write({ KEY: { ...entry, ...patch } })
    invalid()
  }
  write({ KEY: entry })
  assert.deepEqual(loadSecrets(dir).get('KEY'), entry)
  chmodSync(file, 0o644)
  invalid()
  rmSync(file)
  symlinkSync('missing', file)
  invalid()
})

test('fetch checks exact owners, origins and headers before connecting', async t => {
  const { dir, write } = fixture(t)
  write({ KEY: { value, agents, origin }, OTHER: { value, agents, origin: 'https://other.invalid' } })
  const secrets = loadSecrets(dir)
  const ref = { secret: 'KEY', prefix: 'Bearer ' }
  const request = (url: string, headers = { Authorization: ref } as Record<string, string | typeof ref>, owner = '@me') =>
    toolFetch(secrets, owner, { url, headers, method: 'GET' }, AbortSignal.timeout(2000))
  await assert.rejects(request(origin, undefined, '@me/@child'), /not configured/)
  for (const url of [origin + ':8443', origin + '.invalid', 'https://other.invalid', 'http://example.invalid', 'https://user@example.invalid']) {
    await assert.rejects(request(url), /not configured|denied|invalid/)
  }
  for (const key of ['Host', 'Content-Length', 'X-Request-ID', 'X-Forwarded-For', 'Proxy-Authorization']) {
    await assert.rejects(request(origin, { [key]: ref }), /denied|invalid/)
  }
  await assert.rejects(request(origin, { Authorization: ref, authorization: 'duplicate' }), /invalid/)
  await assert.rejects(request(origin, { Authorization: { ...ref, prefix: 'not allowed' } }), /invalid/)
  await assert.rejects(request(origin, { 'X-Test': 'a\rb' }), /invalid/)
})

test('function tools reach a trusted HTTPS service without exposing credentials in either stream', async t => {
  const { dir, write } = fixture(t)
  const key = join(dir, 'test.key'), cert = join(dir, 'test.crt')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' })
  const trusted = getCACertificates('default')
  t.after(() => setDefaultCACertificates(trusted))
  const paths: string[] = []
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    paths.push(req.url!)
    if (req.headers.authorization !== 'Bearer ' + value || req.headers['x-api-key'] !== value) {
      res.writeHead(401).end(); return
    }
    if (req.url === '/redirect') res.writeHead(302, { location: '/unexpected' }).end()
    else if (req.url === '/echo') res.end(value)
    else if (req.url === '/large') res.end('a'.repeat((8 << 20) + 1))
    else {
      let input = ''
      req.setEncoding('utf8').on('data', chunk => input += chunk).on('end', () => res.end(input))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert(address && typeof address !== 'string')
  const url = 'https://127.0.0.1:' + address.port
  const setup = new AgentRuntime()
  const root = setup.create(dir, [creation({ id: 'me', type: 'natural', model: null })])
  root.act({ function: 'createSubagent', args: [creation({ id: 'child', type: 'artificial', model: null })] })
  const tool = '@me/tools/test'
  root.act({ function: 'grant', args: { to: '@me/@child', permission: 'call', target: tool } })
  root.act({ function: 'createTool', args: { id: 'test', description: '', input: {}, output: {}, execute: `async (self, input) => {
    const res = await fetch('${url}' + input, { method: 'POST', body: JSON.stringify('hello π'),
      headers: { Authorization: ['Bearer ',self.env.KEY], 'X-API-Key': self.env.KEY } })
    return res.ok ? await res.json() : res.status
  }` } })
  await setup.stop()
  write({ KEY: { value, agents, origin: url } })
  const runtime = new AgentRuntime()
  t.after(() => runtime.stop())
  const owner = runtime.open(dir)
  const child = runtime.get('@me/@child')
  async function call(input: string) {
    child.act({ function: 'call', args: { tool, input } })
    await runtime.idle()
    return child.stream.read(child.stream.length - 1).content
  }
  const failure = { error: 'HTTPS request failed' }
  assert.deepEqual(await call('/untrusted'), failure)
  setDefaultCACertificates([readFileSync(cert, 'utf8')])
  assert.equal(await call('/run'), 'hello π')
  assert.equal(await call('/redirect'), 302)
  assert.deepEqual(await call('/echo'), failure)
  assert.deepEqual(await call('/large'), failure)
  assert.deepEqual(paths, ['/run', '/redirect', '/echo', '/large'])
  for (const agent of [owner, child]) assert(!JSON.stringify(agent.attention()).includes(value))
})
