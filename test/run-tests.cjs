'use strict'

// Self-contained tests for the DSH LAN proxy plugin core.
// Run with:  node test/run-tests.cjs
// (or with the DSH Electron runtime: ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/run-tests.cjs)

const assert = require('node:assert')
const http = require('node:http')
const https = require('node:https')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')

const config = require('../lib/config.cjs')
const { createRelay } = require('../lib/relay.cjs')
const { connectViaProxy } = require('../lib/tunnel.cjs')
const { ProxyEngine, loadUndici } = require('../lib/engine.cjs')

const tests = []
function test(name, fn) { tests.push({ name, fn }) }

function lanAddress() {
  const interfaces = os.networkInterfaces()
  for (const list of Object.values(interfaces)) {
    for (const item of list || []) {
      if (item && item.family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.')) return item.address
    }
  }
  return null
}

function listen(server, host = '0.0.0.0') {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, () => resolve(server.address().port))
  })
}

function startTarget() {
  const state = { requests: [] }
  const server = http.createServer((req, res) => {
    state.requests.push({ url: req.url, host: req.headers.host })
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end(`target:${req.url}`)
  })
  return { server, state }
}

function startHttpProxy() {
  const state = { connects: [], requests: [] }
  const server = http.createServer((req, res) => {
    state.requests.push(req.url)
    let url
    try { url = new URL(req.url) } catch { res.writeHead(400); res.end('bad absolute url'); return }
    const headers = { ...req.headers }
    delete headers['proxy-connection']
    delete headers['proxy-authorization']
    delete headers.connection
    headers.host = url.host
    headers.connection = 'close'
    const up = http.request({ host: url.hostname, port: Number(url.port) || 80, method: req.method, path: url.pathname + url.search, headers }, (ur) => {
      res.writeHead(ur.statusCode || 502, ur.headers)
      ur.pipe(res)
    })
    up.on('error', (err) => { try { res.writeHead(502); res.end(String(err)) } catch {} })
    req.pipe(up)
  })
  server.on('connect', (req, clientSocket, head) => {
    state.connects.push(req.url)
    const colon = req.url.lastIndexOf(':')
    const host = req.url.slice(0, colon).replace(/^\[|\]$/g, '')
    const port = Number(req.url.slice(colon + 1)) || 443
    const up = net.connect(port, host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head && head.length) up.write(head)
      up.pipe(clientSocket)
      clientSocket.pipe(up)
    })
    up.on('error', () => { try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n') } catch {} })
    clientSocket.on('error', () => up.destroy())
  })
  return { server, state }
}

function startSocks4Proxy() {
  const state = { connects: [] }
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0)
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (buf.length < 9) return
      if (buf[0] !== 4) { socket.destroy(); return }
      const port = buf.readUInt16BE(2)
      const ip = [buf[4], buf[5], buf[6], buf[7]]
      let offset = 8
      const userEnd = buf.indexOf(0, offset)
      if (userEnd === -1) return
      offset = userEnd + 1
      let host
      if (ip[0] === 0 && ip[1] === 0 && ip[2] === 0 && ip[3] !== 0) {
        const hostEnd = buf.indexOf(0, offset)
        if (hostEnd === -1) return
        host = buf.toString('utf8', offset, hostEnd)
        offset = hostEnd + 1
      } else {
        host = ip.join('.')
      }
      socket.removeListener('data', onData)
      state.connects.push(`${host}:${port}`)
      const up = net.connect(port, host, () => {
        socket.write(Buffer.from([0, 0x5a, 0, 0, 0, 0, 0, 0]))
        if (buf.length > offset) up.write(buf.subarray(offset))
        socket.pipe(up)
        up.pipe(socket)
      })
      up.on('error', () => { try { socket.end(Buffer.from([0, 0x5b, 0, 0, 0, 0, 0, 0])) } catch {} })
      socket.on('error', () => up.destroy())
    }
    socket.on('data', onData)
    socket.on('error', () => {})
  })
  return { server, state }
}

function startSocks5Proxy() {
  const state = { connects: [], auth: [] }
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0)
    let stage = 'greeting'
    let target = null
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        if (stage === 'greeting') {
          if (buf.length < 2) return
          const n = buf[1]
          if (buf.length < 2 + n) return
          const methods = [...buf.subarray(2, 2 + n)]
          buf = buf.subarray(2 + n)
          state.auth.push(methods)
          socket.write(Buffer.from([0x05, 0x00]))
          stage = 'request'
        } else if (stage === 'request') {
          if (buf.length < 4) return
          const atyp = buf[3]
          let addrLen
          if (atyp === 0x01) addrLen = 4
          else if (atyp === 0x04) addrLen = 16
          else if (atyp === 0x03) {
            if (buf.length < 5) return
            addrLen = buf[4]
          } else { socket.destroy(); return }
          const need = 4 + (atyp === 0x03 ? 1 : 0) + addrLen + 2
          if (buf.length < need) return
          let host
          if (atyp === 0x01) host = [...buf.subarray(4, 8)].join('.')
          else if (atyp === 0x03) host = buf.toString('utf8', 5, 5 + addrLen)
          else host = 'ipv6'
          const portOffset = need - 2
          const port = buf.readUInt16BE(portOffset)
          buf = buf.subarray(need)
          target = { host, port }
          state.connects.push(`${host}:${port}`)
          socket.removeListener('data', onData)
          const up = net.connect(port, host, () => {
            socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            if (buf.length) up.write(buf)
            socket.pipe(up)
            up.pipe(socket)
          })
          up.on('error', () => { try { socket.end(Buffer.from([0x05, 0x01, 0, 1, 0, 0, 0, 0, 0, 0])) } catch {} })
          socket.on('error', () => up.destroy())
          return
        } else return
      }
    }
    socket.on('data', onData)
    socket.on('error', () => {})
  })
  return { server, state }
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(() => resolve()))
}

function proxyRequestThroughRelay(relayPort, targetUrl) {
  return new Promise((resolve, reject) => {
    const url = new URL(targetUrl)
    const req = http.request({
      host: '127.0.0.1',
      port: relayPort,
      method: 'GET',
      path: targetUrl,
      headers: { host: url.host, connection: 'close' },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
}

function connectThroughRelay(relayPort, targetHost, targetPort, payload) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: relayPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: { host: `${targetHost}:${targetPort}` },
    })
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { reject(new Error('CONNECT status ' + res.statusCode)); return }
      let data = ''
      socket.on('data', (chunk) => { data += chunk.toString('utf8') })
      socket.on('end', () => resolve(data))
      socket.on('error', reject)
      socket.write(payload)
    })
    req.on('error', reject)
    req.end()
  })
}

test('config: bypass rules, CIDR, ports, URL parsing', () => {
  const effective = config.effectiveNoProxy(['10.0.0.0/8', '.corp.example', 'example.org', '192.168.1.5:8080', '*'])
  assert.deepStrictEqual(effective, ['*'])
  const list = config.effectiveNoProxy(['10.0.0.0/8', '.corp.example', 'example.org', '192.168.1.5:8080'])
  assert.ok(list.includes('localhost') && list.includes('127.0.0.1') && list.includes('::1'))
  assert.ok(config.shouldBypass(list, '10.20.30.40', 443))
  assert.ok(config.shouldBypass(list, 'foo.corp.example', 443))
  assert.ok(config.shouldBypass(list, 'corp.example', 443))
  assert.ok(config.shouldBypass(list, 'a.example.org', 443))
  assert.ok(config.shouldBypass(list, '192.168.1.5', 8080))
  assert.ok(!config.shouldBypass(list, '192.168.1.5', 443))
  assert.ok(!config.shouldBypass(list, 'example.com', 443))
  assert.ok(config.shouldBypass(list, 'localhost', 80))
  assert.ok(config.shouldBypass(list, '127.0.0.1', 62849))
  assert.ok(config.shouldBypass(list, '::1', 80))
  assert.ok(config.shouldBypass(['*'], 'example.com', 443))

  const parsed = config.parseProxyUrl('socks5h://user:p%40ss@10.0.0.1:1080')
  assert.strictEqual(parsed.protocol, 'socks5h')
  assert.strictEqual(parsed.host, '10.0.0.1')
  assert.strictEqual(parsed.port, 1080)
  assert.strictEqual(parsed.username, 'user')
  assert.strictEqual(parsed.password, 'p@ss')
  assert.strictEqual(config.buildProxyUrl(parsed), 'socks5h://user:p%40ss@10.0.0.1:1080')
  assert.strictEqual(config.validateProxyConfig({ protocol: 'http', host: '', port: 8080 }), '请填写代理服务器地址')
  assert.strictEqual(config.validateProxyConfig({ protocol: 'http', host: 'http://x', port: 8080 }), '代理服务器地址只填主机名或 IP，不要带协议前缀')
  assert.ok(config.validateProxyConfig({ protocol: 'socks4', host: 'x', port: 1080, password: 'p' }))
  assert.strictEqual(config.validateProxyConfig({ protocol: 'http', host: '192.168.1.1', port: 8080 }), null)
})

test('relay: HTTP proxy upstream (absolute-form + CONNECT)', async () => {
  const lan = lanAddress()
  assert.ok(lan, 'no non-loopback IPv4 address available for tests')
  const target = startTarget()
  const proxy = startHttpProxy()
  const targetPort = await listen(target.server)
  const proxyPort = await listen(proxy.server)
  const relay = createRelay({ proxy: { protocol: 'http', host: '127.0.0.1', port: proxyPort }, noProxy: [] })
  const relayPort = await relay.start()
  try {
    const res = await proxyRequestThroughRelay(relayPort, `http://${lan}:${targetPort}/hello?a=1`)
    assert.strictEqual(res.status, 200)
    assert.strictEqual(res.body, 'target:/hello?a=1')
    assert.ok(proxy.state.requests.some((u) => u === `http://${lan}:${targetPort}/hello?a=1`))

    const tunneled = await connectThroughRelay(
      relayPort, lan, targetPort,
      `GET /via-connect HTTP/1.1\r\nHost: ${lan}:${targetPort}\r\nConnection: close\r\n\r\n`,
    )
    assert.ok(tunneled.includes('target:/via-connect'), tunneled)
    assert.ok(proxy.state.connects.includes(`${lan}:${targetPort}`))
  } finally {
    await relay.close()
    await closeServer(proxy.server)
    await closeServer(target.server)
  }
})

test('relay: SOCKS4 upstream', async () => {
  const lan = lanAddress()
  const target = startTarget()
  const proxy = startSocks4Proxy()
  const targetPort = await listen(target.server)
  const proxyPort = await listen(proxy.server)
  const relay = createRelay({ proxy: { protocol: 'socks4', host: '127.0.0.1', port: proxyPort }, noProxy: [] })
  const relayPort = await relay.start()
  try {
    const res = await proxyRequestThroughRelay(relayPort, `http://${lan}:${targetPort}/socks4`)
    assert.strictEqual(res.status, 200)
    assert.strictEqual(res.body, 'target:/socks4')
    assert.ok(proxy.state.connects.includes(`${lan}:${targetPort}`))
    const tunneled = await connectThroughRelay(
      relayPort, lan, targetPort,
      `GET /socks4-connect HTTP/1.1\r\nHost: ${lan}:${targetPort}\r\nConnection: close\r\n\r\n`,
    )
    assert.ok(tunneled.includes('target:/socks4-connect'), tunneled)
  } finally {
    await relay.close()
    await closeServer(proxy.server)
    await closeServer(target.server)
  }
})

test('relay: SOCKS5 and SOCKS5H upstream', async () => {
  const lan = lanAddress()
  const target = startTarget()
  const proxy = startSocks5Proxy()
  const targetPort = await listen(target.server)
  const proxyPort = await listen(proxy.server)
  for (const protocol of ['socks5', 'socks5h']) {
    const relay = createRelay({ proxy: { protocol, host: '127.0.0.1', port: proxyPort }, noProxy: [] })
    const relayPort = await relay.start()
    try {
      const res = await proxyRequestThroughRelay(relayPort, `http://${lan}:${targetPort}/${protocol}`)
      assert.strictEqual(res.status, 200)
      assert.strictEqual(res.body, `target:/${protocol}`)
      assert.ok(proxy.state.connects.includes(`${lan}:${targetPort}`))
    } finally {
      await relay.close()
    }
  }
  await closeServer(proxy.server)
  await closeServer(target.server)
})

test('relay: bypass list connects directly and never touches upstream', async () => {
  const lan = lanAddress()
  const target = startTarget()
  const proxy = startHttpProxy()
  const targetPort = await listen(target.server)
  const proxyPort = await listen(proxy.server)
  const relay = createRelay({ proxy: { protocol: 'http', host: '127.0.0.1', port: proxyPort }, noProxy: [lan] })
  const relayPort = await relay.start()
  try {
    const res = await proxyRequestThroughRelay(relayPort, `http://${lan}:${targetPort}/direct`)
    assert.strictEqual(res.status, 200)
    assert.strictEqual(res.body, 'target:/direct')
    assert.strictEqual(proxy.state.requests.length, 0)
    assert.strictEqual(proxy.state.connects.length, 0)
  } finally {
    await relay.close()
    await closeServer(proxy.server)
    await closeServer(target.server)
  }
})

test('tunnel: direct SOCKS5 connect helper', async () => {
  const lan = lanAddress()
  const target = startTarget()
  const proxy = startSocks5Proxy()
  const targetPort = await listen(target.server)
  const proxyPort = await listen(proxy.server)
  try {
    const { socket } = await connectViaProxy({ protocol: 'socks5', host: '127.0.0.1', port: proxyPort }, lan, targetPort)
    const reply = await new Promise((resolve, reject) => {
      let data = ''
      socket.on('data', (c) => { data += c.toString('utf8') })
      socket.on('end', () => resolve(data))
      socket.on('error', reject)
      socket.resume()
      socket.write(`GET /tunnel HTTP/1.1\r\nHost: ${lan}:${targetPort}\r\nConnection: close\r\n\r\n`)
    })
    assert.ok(reply.includes('target:/tunnel'), reply)
    socket.destroy()
  } finally {
    await closeServer(proxy.server)
    await closeServer(target.server)
  }
})

test('engine: undici fetch + node:http through proxy, env, toggle off restores', async () => {
  const lan = lanAddress()
  const target = startTarget()
  const proxy = startHttpProxy()
  const targetPort = await listen(target.server)
  const proxyPort = await listen(proxy.server)
  const engine = new ProxyEngine()
  const state = {
    enabled: true,
    proxy: { protocol: 'http', host: '127.0.0.1', port: proxyPort, username: '', password: '' },
    noProxy: [],
  }
  const originalHttpProxy = process.env.HTTP_PROXY
  try {
    const status = await engine.start(state)
    assert.strictEqual(status.active, true)
    assert.ok(status.relayPort > 0)
    assert.strictEqual(process.env.HTTP_PROXY, `http://127.0.0.1:${status.relayPort}`)
    assert.strictEqual(process.env.NODE_USE_ENV_PROXY, '1')
    assert.ok(process.env.NO_PROXY.includes('localhost'))

    const fetched = await fetch(`http://${lan}:${targetPort}/via-fetch`)
    assert.strictEqual(await fetched.text(), 'target:/via-fetch')

    const viaHttp = await new Promise((resolve, reject) => {
      http.get(`http://${lan}:${targetPort}/via-http`, (res) => {
        let body = ''
        res.on('data', (c) => { body += c })
        res.on('end', () => resolve(body))
      }).on('error', reject)
    })
    assert.strictEqual(viaHttp, 'target:/via-http')
    assert.ok(proxy.state.requests.some((u) => u.includes('/via-fetch')))
    assert.ok(proxy.state.connects.some((u) => u === `${lan}:${targetPort}`))

    // Loopback stays direct even while enabled.
    const before = proxy.state.requests.length
    const direct = await fetch(`http://127.0.0.1:${targetPort}/loopback`)
    assert.strictEqual(await direct.text(), 'target:/loopback')
    assert.strictEqual(proxy.state.requests.length, before)

    const probe = await engine.test(state)
    assert.strictEqual(probe.ok, true)

    await engine.stop()
    assert.strictEqual(process.env.HTTP_PROXY, originalHttpProxy)
    assert.strictEqual(process.env.NODE_USE_ENV_PROXY, undefined)
    const countAfterStop = proxy.state.requests.length
    const directAfter = await fetch(`http://${lan}:${targetPort}/after-stop`)
    assert.strictEqual(await directAfter.text(), 'target:/after-stop')
    assert.strictEqual(proxy.state.requests.length, countAfterStop)
  } finally {
    await engine.stop()
    await closeServer(proxy.server)
    await closeServer(target.server)
  }
})

test('engine: SOCKS5 upstream works for fetch and node:http; invalid config throws', async () => {
  const lan = lanAddress()
  const target = startTarget()
  const proxy = startSocks5Proxy()
  const targetPort = await listen(target.server)
  const proxyPort = await listen(proxy.server)
  const engine = new ProxyEngine()
  try {
    await assert.rejects(
      () => engine.start({ enabled: true, proxy: { protocol: 'http', host: '', port: 8080 }, noProxy: [] }),
      /请填写代理服务器地址/,
    )
    await engine.start({
      enabled: true,
      proxy: { protocol: 'socks5', host: '127.0.0.1', port: proxyPort, username: '', password: '' },
      noProxy: [],
    })
    const fetched = await fetch(`http://${lan}:${targetPort}/socks-fetch`)
    assert.strictEqual(await fetched.text(), 'target:/socks-fetch')
    const viaHttp = await new Promise((resolve, reject) => {
      http.get(`http://${lan}:${targetPort}/socks-http`, (res) => {
        let body = ''
        res.on('data', (c) => { body += c })
        res.on('end', () => resolve(body))
      }).on('error', reject)
    })
    assert.strictEqual(viaHttp, 'target:/socks-http')
    assert.ok(proxy.state.connects.length >= 2)
  } finally {
    await engine.stop()
    await closeServer(proxy.server)
    await closeServer(target.server)
  }
})

async function main() {
  let failed = 0
  for (const item of tests) {
    try {
      await item.fn()
      console.log(`ok - ${item.name}`)
    } catch (err) {
      failed++
      console.error(`FAIL - ${item.name}`)
      console.error(err && err.stack ? err.stack : err)
    }
  }
  if (failed) {
    console.error(`${failed}/${tests.length} test(s) failed`)
    process.exitCode = 1
  } else {
    console.log(`all ${tests.length} tests passed`)
  }
}

main()
