'use strict'

// Low-level upstream connectors for the DSH LAN proxy plugin.
//
// Every connector opens a TCP tunnel to a target host:port through the
// configured proxy (HTTP CONNECT, HTTPS CONNECT, SOCKS4/4a, SOCKS5/5h) and
// returns the raw socket plus any bytes the upstream already sent after the
// handshake.  The relay, the undici dispatcher and the node:http/https patch
// all share these connectors, so protocol support lives in exactly one place.

const net = require('node:net')
const tls = require('node:tls')
const dns = require('node:dns')

const { normalizeProxy } = require('./config.cjs')

const DEFAULT_TIMEOUT_MS = 15000

function formatAuthority(host, port) {
  const h = String(host ?? '')
  const formatted = h.includes(':') && !h.startsWith('[') ? `[${h}]` : h
  return `${formatted}:${port}`
}

function basicAuth(username, password) {
  return 'Basic ' + Buffer.from(`${username ?? ''}:${password ?? ''}`, 'utf8').toString('base64')
}

function ipv6ToBytes(address) {
  const [head, tail] = String(address).split('::')
  const parse = (part) => {
    if (!part) return []
    const out = []
    for (const piece of part.split(':')) {
      if (piece.includes('.')) {
        const nums = piece.split('.').map(Number)
        out.push((nums[0] << 8) | nums[1], (nums[2] << 8) | nums[3])
      } else {
        out.push(parseInt(piece, 16) & 0xffff)
      }
    }
    return out
  }
  const headGroups = parse(head)
  const tailGroups = tail !== undefined ? parse(tail) : []
  const groups = tail !== undefined
    ? [...headGroups, ...new Array(8 - headGroups.length - tailGroups.length).fill(0), ...tailGroups]
    : headGroups
  const buffer = Buffer.alloc(16)
  for (let i = 0; i < 8; i++) buffer.writeUInt16BE(groups[i] & 0xffff, i * 2)
  return buffer
}

function connectTcp(host, port, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error(`连接超时: ${formatAuthority(host, port)}`))
    }, timeoutMs)
    const onError = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    }
    socket.once('error', onError)
    socket.once('connect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeListener('error', onError)
      resolve(socket)
    })
  })
}

function upgradeToTls(socket, servername, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false
    const tlsSocket = tls.connect({
      socket,
      servername,
      ALPNProtocols: ['http/1.1'],
      rejectUnauthorized: true,
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      tlsSocket.destroy()
      reject(new Error(`TLS 握手超时: ${servername}`))
    }, timeoutMs)
    const onError = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    }
    tlsSocket.once('error', onError)
    tlsSocket.once('secureConnect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      tlsSocket.removeListener('error', onError)
      resolve(tlsSocket)
    })
  })
}

// Buffers handshake bytes until the caller has read what it needs and can
// hand the remaining bytes back to the data path (`detach`).
class HandshakeReader {
  constructor(socket) {
    this.socket = socket
    this.buffer = Buffer.alloc(0)
    this.ended = false
    this.error = null
    this.waiter = null
    this.onData = (chunk) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
      this.pump()
    }
    this.onEnd = () => {
      this.ended = true
      this.pump()
    }
    this.onError = (err) => {
      this.error = err
      this.pump()
    }
    socket.on('data', this.onData)
    socket.once('end', this.onEnd)
    socket.once('close', this.onEnd)
    socket.once('error', this.onError)
  }

  pump() {
    if (this.waiter) this.waiter()
  }

  wait(check) {
    return new Promise((resolve, reject) => {
      const attempt = () => {
        if (this.error) {
          this.waiter = null
          reject(this.error)
          return
        }
        let value
        try {
          value = check(this.buffer, this.ended)
        } catch (err) {
          this.waiter = null
          reject(err)
          return
        }
        if (value === undefined) {
          if (this.ended) {
            this.waiter = null
            reject(new Error('连接在握手完成前被关闭'))
          }
          return
        }
        this.waiter = null
        resolve(value)
      }
      this.waiter = attempt
      attempt()
    })
  }

  async readExact(n) {
    return this.wait((buffer) => {
      if (buffer.length < n) return undefined
      const out = buffer.subarray(0, n)
      this.buffer = buffer.subarray(n)
      return out
    })
  }

  async readUntil(delimiter, maxBytes) {
    return this.wait((buffer) => {
      const index = buffer.indexOf(delimiter)
      if (index === -1) {
        if (buffer.length > maxBytes) throw new Error('握手响应过长')
        return undefined
      }
      const end = index + delimiter.length
      if (end > maxBytes) throw new Error('握手响应过长')
      const out = buffer.subarray(0, end)
      this.buffer = buffer.subarray(end)
      return out
    })
  }

  detach() {
    this.socket.removeListener('data', this.onData)
    this.socket.removeListener('end', this.onEnd)
    this.socket.removeListener('close', this.onEnd)
    this.socket.removeListener('error', this.onError)
    this.socket.pause()
    const rest = this.buffer
    this.buffer = Buffer.alloc(0)
    return rest
  }
}

async function openHttpProxyTunnel(proxy, targetHost, targetPort, timeoutMs = DEFAULT_TIMEOUT_MS) {
  let socket = await connectTcp(proxy.host, proxy.port, timeoutMs)
  try {
    if (proxy.protocol === 'https') {
      try {
        socket = await upgradeToTls(socket, proxy.host, timeoutMs)
      } catch (err) {
        socket.destroy()
        throw err
      }
    }
    const reader = new HandshakeReader(socket)
    try {
      const authority = formatAuthority(targetHost, targetPort)
      const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`]
      if (proxy.username || proxy.password) {
        lines.push(`Proxy-Authorization: ${basicAuth(proxy.username, proxy.password)}`)
      }
      lines.push('Proxy-Connection: keep-alive', '', '')
      socket.write(lines.join('\r\n'))
      const head = await reader.readUntil(Buffer.from('\r\n\r\n'), 64 * 1024)
      const statusLine = head.toString('latin1').split('\r\n', 1)[0]
      const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(statusLine)
      if (!match) throw new Error(`代理返回了无法识别的响应: ${statusLine}`)
      if (match[1] !== '200') throw new Error(`代理 CONNECT 失败: ${statusLine}`)
      const rest = reader.detach()
      return { socket, rest }
    } catch (err) {
      reader.detach()
      socket.destroy()
      throw err
    }
  } catch (err) {
    socket.destroy()
    throw err
  }
}

async function openSocks4Tunnel(proxy, targetHost, targetPort, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (net.isIPv6(targetHost)) throw new Error('SOCKS4 不支持 IPv6 目标地址')
  const socket = await connectTcp(proxy.host, proxy.port, timeoutMs)
  const reader = new HandshakeReader(socket)
  try {
    const isIpv4 = net.isIPv4(targetHost)
    const address = isIpv4 ? targetHost.split('.').map(Number) : [0, 0, 0, 1]
    const parts = [Buffer.from([0x04, 0x01, (targetPort >> 8) & 0xff, targetPort & 0xff, ...address])]
    const userId = Buffer.from(String(proxy.username || ''), 'utf8')
    if (userId.length) parts.push(userId)
    parts.push(Buffer.from([0x00]))
    if (!isIpv4) {
      const hostName = Buffer.from(String(targetHost), 'utf8')
      parts.push(hostName, Buffer.from([0x00]))
    }
    socket.write(Buffer.concat(parts))
    const reply = await reader.readExact(8)
    if (reply[0] !== 0x00 && reply[0] !== 0x04) throw new Error('SOCKS4 响应格式错误')
    if (reply[1] !== 0x5a) throw new Error(`SOCKS4 代理拒绝了连接 (code 0x${reply[1].toString(16)})`)
    const rest = reader.detach()
    return { socket, rest }
  } catch (err) {
    reader.detach()
    socket.destroy()
    throw err
  }
}

async function lookupIpv4(host) {
  const results = await dns.promises.lookup(host, { all: true })
  return results.find((item) => item.family === 4) || results[0]
}

async function openSocks5Tunnel(proxy, targetHost, targetPort, remoteDns, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const socket = await connectTcp(proxy.host, proxy.port, timeoutMs)
  const reader = new HandshakeReader(socket)
  try {
    const hasAuth = Boolean(proxy.username || proxy.password)
    const methods = hasAuth ? [0x00, 0x02] : [0x00]
    socket.write(Buffer.from([0x05, methods.length, ...methods]))
    const greeting = await reader.readExact(2)
    if (greeting[0] !== 0x05) throw new Error('SOCKS5 响应格式错误')
    const method = greeting[1]
    if (method === 0x02) {
      if (!hasAuth) throw new Error('SOCKS5 代理要求用户名密码认证')
      const username = Buffer.from(String(proxy.username || ''), 'utf8')
      const password = Buffer.from(String(proxy.password || ''), 'utf8')
      socket.write(Buffer.concat([Buffer.from([0x01, username.length]), username, Buffer.from([password.length]), password]))
      const authReply = await reader.readExact(2)
      if (authReply[0] !== 0x01 || authReply[1] !== 0x00) throw new Error('SOCKS5 用户名或密码错误')
    } else if (method !== 0x00) {
      throw new Error(`SOCKS5 代理不支持认证方式 0x${method.toString(16)}`)
    }

    let addressType
    let addressBytes
    if (net.isIPv4(targetHost)) {
      addressType = 0x01
      addressBytes = Buffer.from(targetHost.split('.').map(Number))
    } else if (net.isIPv6(targetHost)) {
      addressType = 0x04
      addressBytes = ipv6ToBytes(targetHost)
    } else if (remoteDns) {
      const hostName = Buffer.from(String(targetHost), 'utf8')
      addressType = 0x03
      addressBytes = Buffer.concat([Buffer.from([hostName.length]), hostName])
    } else {
      const resolved = await lookupIpv4(targetHost)
      if (!resolved) throw new Error(`无法解析目标主机: ${targetHost}`)
      if (resolved.family === 6) {
        addressType = 0x04
        addressBytes = ipv6ToBytes(resolved.address)
      } else {
        addressType = 0x01
        addressBytes = Buffer.from(resolved.address.split('.').map(Number))
      }
    }
    const portBytes = Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff])
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, addressType]), addressBytes, portBytes]))
    const replyHead = await reader.readExact(4)
    if (replyHead[0] !== 0x05) throw new Error('SOCKS5 响应格式错误')
    if (replyHead[1] !== 0x00) throw new Error(`SOCKS5 代理拒绝了连接 (code 0x${replyHead[1].toString(16)})`)
    let boundLength
    if (replyHead[3] === 0x01) boundLength = 4
    else if (replyHead[3] === 0x04) boundLength = 16
    else if (replyHead[3] === 0x03) boundLength = (await reader.readExact(1))[0]
    else throw new Error('SOCKS5 响应地址类型错误')
    await reader.readExact(boundLength + 2)
    const rest = reader.detach()
    return { socket, rest }
  } catch (err) {
    reader.detach()
    socket.destroy()
    throw err
  }
}

async function connectDirect(targetHost, targetPort, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const socket = await connectTcp(targetHost, targetPort, timeoutMs)
  return { socket, rest: Buffer.alloc(0) }
}

async function connectViaProxy(proxy, targetHost, targetPort, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const p = normalizeProxy(proxy)
  switch (p.protocol) {
    case 'http':
    case 'https':
      return openHttpProxyTunnel(p, targetHost, targetPort, timeoutMs)
    case 'socks4':
      return openSocks4Tunnel(p, targetHost, targetPort, timeoutMs)
    case 'socks5':
      return openSocks5Tunnel(p, targetHost, targetPort, false, timeoutMs)
    case 'socks5h':
      return openSocks5Tunnel(p, targetHost, targetPort, true, timeoutMs)
    default:
      throw new Error(`不支持的代理协议: ${p.protocol}`)
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  formatAuthority,
  basicAuth,
  connectTcp,
  upgradeToTls,
  HandshakeReader,
  openHttpProxyTunnel,
  openSocks4Tunnel,
  openSocks5Tunnel,
  connectDirect,
  connectViaProxy,
}
