'use strict'

// Local loopback HTTP proxy that forwards everything through the configured
// upstream proxy (HTTP / HTTPS / SOCKS4 / SOCKS5 / SOCKS5H).
//
// Why a local relay:
//  - Node's native env proxy (NODE_USE_ENV_PROXY), curl, git, pnpm, undici's
//    EnvHttpProxyAgent and third-party plugins only understand an HTTP proxy
//    URL.  Pointing all of them at this relay gives every consumer uniform
//    support for SOCKS4/SOCKS5 without touching the Windows system proxy.
//  - The undici global dispatcher, the node:http/https patch and the
//    child-process preload can all simply tunnel to this relay.
//
// The relay itself opens raw sockets to the upstream proxy, so it never
// loops through the interception layers.

const http = require('node:http')
const https = require('node:https')
const net = require('node:net')
const tls = require('node:tls')

const { normalizeProxy, effectiveNoProxy, shouldBypass } = require('./config.cjs')
const { connectViaProxy, connectDirect, formatAuthority, basicAuth, DEFAULT_TIMEOUT_MS } = require('./tunnel.cjs')

const PREFERRED_PORTS = [39731, 39732, 39733, 39734, 39735, 39736, 39737, 39738, 39739, 39740]

function splitAuthority(authority, defaultPort) {
  const text = String(authority ?? '').trim()
  if (!text) return null
  let host
  let portText = ''
  if (text.startsWith('[')) {
    const close = text.indexOf(']')
    if (close === -1) return null
    host = text.slice(1, close)
    const rest = text.slice(close + 1)
    if (rest.startsWith(':')) portText = rest.slice(1)
    else if (rest) return null
  } else {
    const colon = text.lastIndexOf(':')
    if (colon !== -1 && text.indexOf(':') === colon) {
      host = text.slice(0, colon)
      portText = text.slice(colon + 1)
    } else {
      host = text
    }
  }
  if (!host) return null
  const port = portText ? Number(portText) : defaultPort
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

function parseRequestTarget(req) {
  const raw = req.url || '/'
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let url
    try {
      url = new URL(raw)
    } catch {
      return null
    }
    if (url.protocol !== 'http:') return null
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (!host) return null
    const port = Number(url.port) || 80
    return { host, port, path: (url.pathname || '/') + (url.search || '') }
  }
  const parsed = splitAuthority(req.headers.host, 80)
  if (!parsed) return null
  return { host: parsed.host, port: parsed.port, path: raw.startsWith('/') ? raw : '/' + raw }
}

function makeDirectAgent(mod, connectFn) {
  const agent = new mod.Agent({ keepAlive: false })
  // Own property shadows the global node:http/https Agent prototype patch.
  agent.createConnection = connectFn
  return agent
}

function sendText(res, status, message) {
  const body = Buffer.from(message, 'utf8')
  try {
    res.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      Connection: 'close',
    })
    res.end(body)
  } catch {
    try { res.destroy() } catch {}
  }
}

function rejectTunnel(socket, status, message) {
  const reason = status === 400 ? 'Bad Request' : 'Bad Gateway'
  const body = Buffer.from(message, 'utf8')
  try {
    socket.end(
      `HTTP/1.1 ${status} ${reason}\r\n` +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      `Content-Length: ${body.length}\r\n` +
      'Connection: close\r\n\r\n' +
      message,
    )
  } catch {}
}

function filterResponseHeaders(headers) {
  const out = {}
  for (const [name, value] of Object.entries(headers || {})) {
    const lower = name.toLowerCase()
    if (
      lower === 'connection' || lower === 'keep-alive' || lower === 'proxy-connection' ||
      lower === 'proxy-authenticate' || lower === 'transfer-encoding' || lower === 'upgrade' ||
      lower === 'te' || lower === 'trailer'
    ) continue
    out[name] = value
  }
  return out
}

function createRelay(options = {}) {
  const proxy = normalizeProxy(options.proxy)
  const noProxy = effectiveNoProxy(options.noProxy || [])
  const connectTimeout = options.connectTimeout ?? DEFAULT_TIMEOUT_MS
  const preferredPorts = Array.isArray(options.preferredPorts) ? options.preferredPorts : PREFERRED_PORTS
  const sockets = new Set()
  let closed = false
  let listenPort = null

  const httpDirectAgent = makeDirectAgent(http, (opts, cb) => net.connect(opts, cb))
  const httpsDirectAgent = makeDirectAgent(https, (opts, cb) => tls.connect(opts, cb))

  function track(socket) {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    return socket
  }

  function bypass(host, port) {
    return shouldBypass(noProxy, host, port)
  }

  function openUpstream(host, port) {
    if (bypass(host, port)) return connectDirect(host, port, connectTimeout)
    return connectViaProxy(proxy, host, port, { timeoutMs: connectTimeout })
  }

  function pipeTunnel(clientSocket, upstreamSocket, rest, head) {
    track(upstreamSocket)
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (rest && rest.length) clientSocket.write(rest)
    if (head && head.length) upstreamSocket.write(head)
    upstreamSocket.pipe(clientSocket)
    clientSocket.pipe(upstreamSocket)
    upstreamSocket.on('close', () => clientSocket.destroy())
    clientSocket.on('close', () => upstreamSocket.destroy())
  }

  function forwardUpstreamRequest(req, res, upstreamReq, label) {
    let finished = false
    const fail = (err) => {
      if (finished) return
      finished = true
      const message = `上游代理转发失败${label ? ` (${label})` : ''}: ${err?.message || err}`
      if (!res.headersSent) sendText(res, 502, message)
      else {
        try { res.destroy() } catch {}
      }
    }
    upstreamReq.on('error', fail)
    upstreamReq.on('response', (upstreamRes) => {
      if (finished) {
        upstreamRes.destroy()
        return
      }
      finished = true
      try {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.statusMessage || undefined, filterResponseHeaders(upstreamRes.headers))
      } catch (err) {
        upstreamRes.destroy()
        try { res.destroy() } catch {}
        return
      }
      upstreamRes.on('error', () => { try { res.destroy() } catch {} })
      upstreamRes.pipe(res)
    })
    req.on('aborted', () => {
      try { upstreamReq.destroy() } catch {}
    })
    res.on('close', () => {
      if (!finished) {
        try { upstreamReq.destroy() } catch {}
      }
    })
    req.pipe(upstreamReq)
  }

  function forwardDirect(req, res, target, headers) {
    const upstreamReq = http.request({
      host: target.host,
      port: target.port,
      method: req.method,
      path: target.path,
      headers,
      agent: httpDirectAgent,
    })
    forwardUpstreamRequest(req, res, upstreamReq, 'direct')
  }

  function forwardViaHttpProxy(req, res, target, headers) {
    const isTlsProxy = proxy.protocol === 'https'
    const absoluteUrl = `http://${formatAuthority(target.host, target.port)}${target.path}`
    const proxyHeaders = { ...headers, host: formatAuthority(target.host, target.port) }
    if (proxy.username || proxy.password) {
      proxyHeaders['proxy-authorization'] = basicAuth(proxy.username, proxy.password)
    }
    const requestOptions = {
      host: proxy.host,
      port: proxy.port,
      method: req.method,
      path: absoluteUrl,
      headers: proxyHeaders,
      agent: isTlsProxy ? httpsDirectAgent : httpDirectAgent,
    }
    if (isTlsProxy) requestOptions.servername = proxy.host
    const upstreamReq = (isTlsProxy ? https : http).request(requestOptions)
    forwardUpstreamRequest(req, res, upstreamReq, 'http-proxy')
  }

  async function forwardViaSocks(req, res, target, headers) {
    let tunnel
    try {
      tunnel = await connectViaProxy(proxy, target.host, target.port, { timeoutMs: connectTimeout })
    } catch (err) {
      sendText(res, 502, `上游 SOCKS 代理连接失败: ${err?.message || err}`)
      return
    }
    const socket = tunnel.socket
    track(socket)
    const agent = new http.Agent({ keepAlive: false })
    agent.createConnection = (opts, cb) => {
      if (tunnel.rest && tunnel.rest.length) {
        socket.unshift(tunnel.rest)
        tunnel.rest = null
      }
      cb(null, socket)
      setImmediate(() => {
        try { socket.resume() } catch {}
      })
    }
    const upstreamReq = http.request({
      host: target.host,
      port: target.port,
      method: req.method,
      path: target.path,
      headers,
      agent,
    })
    forwardUpstreamRequest(req, res, upstreamReq, 'socks')
  }

  function requestHandler(req, res) {
    const target = parseRequestTarget(req)
    if (!target) {
      sendText(res, 400, '代理请求必须使用绝对 URL (http://host:port/path)')
      return
    }
    const headers = {}
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase()
      if (lower === 'proxy-connection' || lower === 'proxy-authorization' || lower === 'connection' || lower === 'keep-alive') continue
      headers[name] = value
    }
    headers.host = formatAuthority(target.host, target.port)
    headers.connection = 'close'

    if (bypass(target.host, target.port)) {
      forwardDirect(req, res, target, headers)
    } else if (proxy.protocol === 'http' || proxy.protocol === 'https') {
      forwardViaHttpProxy(req, res, target, headers)
    } else {
      forwardViaSocks(req, res, target, headers).catch((err) => {
        if (!res.headersSent) sendText(res, 502, `上游转发失败: ${err?.message || err}`)
        else {
          try { res.destroy() } catch {}
        }
      })
    }
  }

  function connectHandler(req, clientSocket, head) {
    track(clientSocket)
    const target = splitAuthority(req.url, 443)
    if (!target) {
      rejectTunnel(clientSocket, 400, 'CONNECT 目标格式错误')
      return
    }
    openUpstream(target.host, target.port).then(({ socket: upstreamSocket, rest }) => {
      if (closed) {
        upstreamSocket.destroy()
        clientSocket.destroy()
        return
      }
      pipeTunnel(clientSocket, upstreamSocket, rest, head)
    }, (err) => {
      rejectTunnel(clientSocket, 502, `上游代理连接失败: ${err?.message || err}`)
    })
  }

  function upgradeHandler(req, clientSocket, head) {
    track(clientSocket)
    const target = parseRequestTarget(req)
    if (!target) {
      rejectTunnel(clientSocket, 400, 'WebSocket 目标格式错误')
      return
    }
    openUpstream(target.host, target.port).then(({ socket: upstreamSocket, rest }) => {
      if (closed) {
        upstreamSocket.destroy()
        clientSocket.destroy()
        return
      }
      track(upstreamSocket)
      const useAbsolute = !bypass(target.host, target.port) && (proxy.protocol === 'http' || proxy.protocol === 'https')
      const requestPath = useAbsolute ? `http://${formatAuthority(target.host, target.port)}${target.path}` : target.path
      const lines = [`${req.method} ${requestPath} HTTP/1.1`]
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i]
        const lower = name.toLowerCase()
        if (lower === 'proxy-connection' || lower === 'proxy-authorization') continue
        lines.push(`${name}: ${req.rawHeaders[i + 1]}`)
      }
      if (useAbsolute && (proxy.username || proxy.password)) {
        lines.push(`Proxy-Authorization: ${basicAuth(proxy.username, proxy.password)}`)
      }
      lines.push('', '')
      upstreamSocket.write(lines.join('\r\n'))
      if (rest && rest.length) clientSocket.write(rest)
      if (head && head.length) upstreamSocket.write(head)
      upstreamSocket.pipe(clientSocket)
      clientSocket.pipe(upstreamSocket)
      upstreamSocket.on('close', () => clientSocket.destroy())
      clientSocket.on('close', () => upstreamSocket.destroy())
    }, (err) => {
      rejectTunnel(clientSocket, 502, `上游代理连接失败: ${err?.message || err}`)
    })
  }

  const server = http.createServer(requestHandler)
  server.on('connection', (socket) => track(socket))
  server.on('connect', connectHandler)
  server.on('upgrade', upgradeHandler)
  server.on('clientError', (err, socket) => {
    try {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      else socket.destroy()
    } catch {
      try { socket.destroy() } catch {}
    }
  })

  function listenOn(port) {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        listenPort = server.address().port
        resolve(listenPort)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, '127.0.0.1')
    })
  }

  async function start() {
    for (const port of preferredPorts) {
      try {
        return await listenOn(port)
      } catch (err) {
        if (err && err.code === 'EADDRINUSE') continue
        throw err
      }
    }
    return await listenOn(0)
  }

  async function close() {
    if (closed) return
    closed = true
    for (const socket of sockets) {
      try { socket.destroy() } catch {}
    }
    sockets.clear()
    if (!server.listening) return
    await new Promise((resolve) => {
      try {
        server.close(() => resolve())
      } catch {
        resolve()
      }
    })
  }

  return {
    get port() { return listenPort },
    get proxy() { return proxy },
    get noProxy() { return noProxy },
    start,
    close,
  }
}

module.exports = { createRelay, splitAuthority, PREFERRED_PORTS }
