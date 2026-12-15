'use strict'

// Configuration model for the DSH LAN proxy plugin (CommonJS copy so the
// host plugin, the child-process preload and the tests all share one model).

const PROXY_PROTOCOLS = ['http', 'https', 'socks4', 'socks5', 'socks5h']

const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1', '::1', '[::1]']

function defaultState() {
  return {
    version: 1,
    enabled: false,
    proxy: {
      protocol: 'http',
      host: '',
      port: 8080,
      username: '',
      password: '',
    },
    noProxy: [],
    updatedAt: null,
  }
}

function normalizeProxyProtocol(value) {
  const raw = String(value ?? '').trim().toLowerCase()
  if (raw === 'socks4a') return 'socks4'
  if (raw === 'socks' || raw === 'socks5') return 'socks5'
  if (raw === 'socks5h') return 'socks5h'
  if (PROXY_PROTOCOLS.includes(raw)) return raw
  return 'http'
}

function defaultPortForProtocol(protocol) {
  if (protocol === 'http') return 80
  if (protocol === 'https') return 443
  return 1080
}

function normalizeProxy(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const protocol = normalizeProxyProtocol(src.protocol)
  const host = typeof src.host === 'string' ? src.host.trim() : ''
  const portNum = Number(src.port)
  const port = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : defaultPortForProtocol(protocol)
  return {
    protocol,
    host,
    port,
    username: typeof src.username === 'string' ? src.username : '',
    password: typeof src.password === 'string' ? src.password : '',
  }
}

function normalizeNoProxy(raw) {
  let list = []
  if (Array.isArray(raw)) list = raw.map((item) => String(item ?? ''))
  else if (typeof raw === 'string') list = raw.split(/[\n,]+/)
  const seen = new Set()
  const out = []
  for (const item of list) {
    const entry = item.trim()
    if (!entry) continue
    const key = entry.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}

function normalizeState(raw) {
  const base = defaultState()
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    version: 1,
    enabled: Boolean(src.enabled),
    proxy: normalizeProxy(src.proxy ?? base.proxy),
    noProxy: normalizeNoProxy(src.noProxy ?? []),
    updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : null,
  }
}

function validateProxyConfig(proxy) {
  const p = normalizeProxy(proxy)
  if (!p.host) return '请填写代理服务器地址'
  if (/\s/.test(p.host)) return '代理服务器地址不能包含空格'
  if (p.host.includes('://')) return '代理服务器地址只填主机名或 IP，不要带协议前缀'
  if (!Number.isInteger(p.port) || p.port < 1 || p.port > 65535) return '代理端口必须在 1-65535 之间'
  if (p.protocol === 'socks4' && p.password) return 'SOCKS4 只支持用户 ID，不支持密码'
  if ((p.protocol === 'socks4' || p.protocol === 'socks5' || p.protocol === 'socks5h') && p.username.length > 255) {
    return 'SOCKS 用户名过长'
  }
  if (p.protocol !== 'socks4' && p.password.length > 255) return '代理密码过长'
  return null
}

function buildProxyUrl(proxy) {
  const p = normalizeProxy(proxy)
  const auth = p.username || p.password
    ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password)}@`
    : ''
  const host = p.host.includes(':') && !p.host.startsWith('[') ? `[${p.host}]` : p.host
  return `${p.protocol}://${auth}${host}:${p.port}`
}

/** Parse a proxy URL (or bare host:port) into a proxy config object. */
function parseProxyUrl(text) {
  const input = String(text ?? '').trim()
  if (!input) return null
  let url
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `http://${input}`)
  } catch {
    return null
  }
  let protocol = url.protocol.replace(/:$/, '').toLowerCase()
  if (protocol === 'socks4a') protocol = 'socks4'
  if (protocol === 'socks') protocol = 'socks5'
  if (!PROXY_PROTOCOLS.includes(protocol)) return null
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (!host) return null
  const port = Number(url.port) || defaultPortForProtocol(protocol)
  return normalizeProxy({
    protocol,
    host,
    port,
    username: decodeURIComponent(url.username || ''),
    password: decodeURIComponent(url.password || ''),
  })
}

function isLoopbackHost(hostname) {
  let host = String(hostname ?? '').trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (host === '') return false
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === '::1' || host === '::' || host === '0.0.0.0') return true
  if (host.startsWith('::ffff:')) host = host.slice(7)
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (m) return Number(m[1]) <= 255 && Number(m[2]) <= 255 && Number(m[3]) <= 255
  return false
}

/** User-configured bypass list plus the always-bypassed loopback entries. */
function effectiveNoProxy(userList) {
  const entries = normalizeNoProxy(userList)
  if (entries.includes('*')) return ['*']
  const present = new Set(entries.map((entry) => entry.toLowerCase()))
  for (const entry of LOOPBACK_NO_PROXY) {
    if (!present.has(entry.toLowerCase())) entries.push(entry)
  }
  return entries
}

function splitHostPort(entry) {
  if (entry.startsWith('[')) {
    const close = entry.indexOf(']')
    if (close !== -1) {
      const rest = entry.slice(close + 1)
      const host = entry.slice(1, close)
      if (rest.startsWith(':')) return { host, port: rest.slice(1) }
      return { host }
    }
  }
  const colon = entry.indexOf(':')
  if (colon !== -1 && entry.indexOf(':', colon + 1) === -1) {
    return { host: entry.slice(0, colon), port: entry.slice(colon + 1) }
  }
  return { host: entry }
}

function parseIpv4(text) {
  const parts = String(text ?? '').split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n > 255) return null
    value = value * 256 + n
  }
  return value >>> 0
}

function matchesIpv4Cidr(host, entry) {
  const slash = entry.indexOf('/')
  if (slash === -1) return false
  const base = parseIpv4(entry.slice(0, slash))
  const hostValue = parseIpv4(host)
  if (base === null || hostValue === null) return false
  const bits = Number(entry.slice(slash + 1))
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false
  if (bits === 0) return true
  const mask = bits === 32 ? 0xffffffff : (~((1 << (32 - bits)) - 1)) >>> 0
  return (hostValue & mask) === (base & mask)
}

function shouldBypass(noProxyList, hostname, port) {
  if (isLoopbackHost(hostname)) return true
  const host = String(hostname ?? '').trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (!host) return true
  const targetPort = String(port ?? '')
  for (const raw of normalizeNoProxy(noProxyList)) {
    const entry = raw.toLowerCase()
    if (entry === '*') return true
    if (entry.includes('/')) {
      if (matchesIpv4Cidr(host, entry)) return true
      continue
    }
    const split = splitHostPort(entry)
    if (split.port !== undefined && targetPort !== '' && split.port !== targetPort) continue
    const candidate = split.host.replace(/^\*?\./, '').replace(/\.$/, '')
    if (!candidate) continue
    if (host === candidate || host.endsWith(`.${candidate}`)) return true
  }
  return false
}

module.exports = {
  PROXY_PROTOCOLS,
  LOOPBACK_NO_PROXY,
  defaultState,
  normalizeProxyProtocol,
  defaultPortForProtocol,
  normalizeProxy,
  normalizeNoProxy,
  normalizeState,
  validateProxyConfig,
  buildProxyUrl,
  parseProxyUrl,
  isLoopbackHost,
  effectiveNoProxy,
  shouldBypass,
}
