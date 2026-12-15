// API handler tests for the proxy plugin (runs under Electron-as-Node).
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { Readable } from 'node:stream'
import assert from 'node:assert'

const require = createRequire(import.meta.url)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-proxy-api-'))
process.env.DSH_HOME = tmp

const mod = await import('../index.js')

let registered = null
const disposers = []
const ctx = {
  effect(fn, label) {
    const d = fn()
    if (typeof d === 'function') disposers.push(d)
  },
  webServer: {
    register(opts) {
      registered = opts
      return () => {}
    },
  },
}
mod.apply(ctx)
assert.equal(registered.kind, 'prefix')
assert.equal(registered.path, '/proxy/api')

function makeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || {} },
    end(body) { this.body = body || '' },
    destroy() {},
  }
}
function makeReq(method, url, body, headers = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const req = Readable.from(chunks)
  req.method = method
  req.url = url
  req.headers = { ...headers }
  return req
}
async function call(method, sub, body, withHeader = true) {
  const res = makeRes()
  const headers = withHeader ? { 'x-dsh-proxy': '1' } : {}
  await registered.handler(makeReq(method, '/proxy/api' + sub, body, headers), res)
  let json = null
  try { json = JSON.parse(res.body) } catch {}
  return { status: res.status, json, raw: res.body }
}

// 1. Header guard
{
  const r = await call('GET', '/state', undefined, false)
  assert.equal(r.status, 403)
  assert.equal(r.json.ok, false)
}

// 2. Initial state
{
  const r = await call('GET', '/state')
  assert.equal(r.status, 200)
  assert.equal(r.json.state.enabled, false)
  assert.equal(r.json.status.active, false)
  assert.ok(Array.isArray(r.json.protocols))
  assert.ok(r.json.protocols.includes('socks5h'))
  assert.ok(r.json.effectiveNoProxy.includes('localhost'))
}

// 3. Invalid config refused when enabling
{
  const r = await call('POST', '/save', { enabled: true, proxy: { protocol: 'http', host: '', port: 0 } })
  assert.equal(r.status, 400)
  assert.equal(r.json.ok, false)
  assert.ok(typeof r.json.error === 'string' && r.json.error.length > 0)
}

// 4. Valid config saves and starts the engine
const mockProxy = net.createServer((socket) => {
  socket.once('data', (chunk) => {
    if (chunk.toString('utf8').startsWith('CONNECT ')) {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    } else {
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
    }
  })
  socket.on('error', () => {})
})
await new Promise((resolve) => mockProxy.listen(0, '127.0.0.1', resolve))
const proxyPort = mockProxy.address().port
{
  const r = await call('POST', '/save', {
    enabled: true,
    proxy: { protocol: 'http', host: '127.0.0.1', port: proxyPort, username: '', password: '' },
    noProxy: ['example.com'],
  })
  assert.equal(r.status, 200, r.raw)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.state.enabled, true)
  assert.equal(r.json.status.active, true)
  assert.ok(r.json.status.relayPort > 0)
  assert.ok(r.json.effectiveNoProxy.includes('example.com'))
  assert.ok(r.json.effectiveNoProxy.includes('127.0.0.1'))
  const file = path.join(tmp, 'lan-proxy', 'state.json')
  assert.ok(fs.existsSync(file), 'state file written')
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(saved.enabled, true)
  assert.equal(saved.proxy.port, proxyPort)
}

// 5. /test opens a tunnel through the upstream proxy
{
  const r = await call('POST', '/test', { target: { host: 'api.deepseek.com', port: 443 } })
  assert.equal(r.status, 200, r.raw)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.result.ok, true)
  assert.equal(r.json.result.target, 'api.deepseek.com:443')
}

// 6. Toggle off stops the engine
{
  const r = await call('POST', '/toggle', { enabled: false })
  assert.equal(r.status, 200, r.raw)
  assert.equal(r.json.state.enabled, false)
  assert.equal(r.json.status.active, false)
}

// 7. Unknown route and wrong method
{
  const r = await call('GET', '/nope')
  assert.equal(r.status, 404)
  const r2 = await call('GET', '/save')
  assert.equal(r2.status, 404)
}

// 8. Toggle on again with saved config then dispose stops the engine
{
  const r = await call('POST', '/toggle', { enabled: true })
  assert.equal(r.status, 200, r.raw)
  assert.equal(r.json.status.active, true)
  for (const d of disposers) { try { d() } catch {} }
  await new Promise((resolve) => setTimeout(resolve, 300))
  const r2 = await call('GET', '/state')
  assert.equal(r2.json.status.active, false)
}

mockProxy.close()
console.log('ok - api: state, save, validate, test, toggle, dispose')
process.exit(0)
