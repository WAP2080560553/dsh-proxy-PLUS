'use strict'

// Host-side proxy engine for the DSH LAN proxy plugin.
//
// While enabled, every outbound path of the DSH host process goes through the
// user's upstream proxy (HTTP / HTTPS / SOCKS4 / SOCKS5 / SOCKS5H):
//
//   1. A loopback relay (lib/relay.cjs) speaks HTTP proxy on 127.0.0.1 and
//      tunnels each connection through the upstream proxy.
//   2. undici's global dispatcher (used by global fetch and every bundled
//      undici copy in the DSH process) is replaced with an Agent that sends
//      non-bypassed origins to the relay.
//   3. node:http / node:https Agent.prototype.createConnection is patched to
//      CONNECT through the relay, covering got / OpenTelemetry / ws and any
//      other direct http(s).request consumer.
//   4. HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY and
//      NODE_USE_ENV_PROXY=1 are exported to child processes (git, pnpm, npx,
//      curl, Node-based MCP servers, ...), which point at the relay.
//
// The Windows system proxy is never read or written.

const path = require('node:path')
const { createRequire } = require('node:module')

const {
  normalizeProxy,
  normalizeNoProxy,
  validateProxyConfig,
  effectiveNoProxy,
  shouldBypass,
  buildProxyUrl,
} = require('./config.cjs')
const { connectViaProxy, DEFAULT_TIMEOUT_MS } = require('./tunnel.cjs')
const { createRelay } = require('./relay.cjs')
const { patchHttpAgents } = require('./patch.cjs')

const ENV_KEYS = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'NODE_USE_ENV_PROXY',
]

function loadUndici() {
  const candidates = []
  if (process.env.DSH_INSTALL_DIR) candidates.push(process.env.DSH_INSTALL_DIR)
  if (process.env.DSH_PROFILE_DIR) candidates.push(process.env.DSH_PROFILE_DIR)
  candidates.push(path.resolve(__dirname, '..'))
  const errors = []
  for (const dir of candidates) {
    try {
      const req = createRequire(path.join(dir, 'package.json'))
      const resolved = req.resolve('undici')
      return req('undici')
    } catch (err) {
      errors.push(`${dir}: ${err?.message || err}`)
    }
  }
  throw new Error(`无法加载 undici（DSH 内置的 HTTP 客户端）: ${errors.join('; ')}`)
}

function connectViaRelay(relayPort, targetHost, targetPort, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return connectViaProxy(
    { protocol: 'http', host: '127.0.0.1', port: relayPort, username: '', password: '' },
    targetHost,
    targetPort,
    { timeoutMs },
  )
}

function createProxyDispatcher(undici, options) {
  const { relayUrl, bypass } = options
  const { Agent, Pool, ProxyAgent } = undici
  return new Agent({
    factory(origin, passedOptions) {
      let url
      try {
        url = new URL(origin)
      } catch {
        return new Pool(origin, passedOptions)
      }
      const host = url.hostname.replace(/^\[|\]$/g, '')
      const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80)
      if (bypass(host, port)) return new Pool(origin, passedOptions)
      return new ProxyAgent({ ...passedOptions, uri: relayUrl })
    },
  })
}

class ProxyEngine {
  constructor(deps = {}) {
    this.undici = deps.undici || null
    this.relayFactory = deps.relayFactory || createRelay
    this.patchFactory = deps.patchFactory || patchHttpAgents
    this.connect = deps.connect || connectViaRelay
    this.state = null
    this.relay = null
    this.relayUrl = null
    this.dispatcher = null
    this.previousDispatcher = null
    this.unpatchHttp = null
    this.envSnapshot = null
    this.active = false
    this.error = null
    this.startedAt = null
  }

  get status() {
    return {
      active: this.active,
      relayPort: this.relay ? this.relay.port : null,
      proxyUrl: this.state ? buildProxyUrl(this.state.proxy).replace(/\/\/([^/@]*)@/, '//***@') : null,
      noProxy: this.state ? effectiveNoProxy(this.state.noProxy) : [],
      error: this.error,
      startedAt: this.startedAt,
    }
  }

  snapshotEnv() {
    const snapshot = {}
    for (const key of ENV_KEYS) snapshot[key] = process.env[key]
    return snapshot
  }

  restoreEnv(snapshot) {
    for (const key of ENV_KEYS) {
      const value = snapshot[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }

  applyEnv(relayUrl, noProxyList) {
    const noProxy = effectiveNoProxy(noProxyList).join(',')
    for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
      process.env[key] = relayUrl
    }
    process.env.NO_PROXY = noProxy
    process.env.no_proxy = noProxy
    process.env.NODE_USE_ENV_PROXY = '1'
  }

  /**
   * Start proxying with the given state.  Throws when the config is invalid
   * or the relay cannot listen; in that case the engine stays inactive and
   * all interception layers remain untouched.
   */
  async start(state) {
    if (this.active) await this.stop()
    const configError = validateProxyConfig(state?.proxy)
    if (configError) throw new Error(configError)
    const proxy = normalizeProxy(state.proxy)
    const noProxy = normalizeNoProxy(state.noProxy)
    const effective = effectiveNoProxy(noProxy)
    const bypass = (host, port) => shouldBypass(effective, host, port)
    const timeoutMs = Number.isFinite(Number(state.connectTimeout)) ? Number(state.connectTimeout) : DEFAULT_TIMEOUT_MS

    const relay = this.relayFactory({ proxy, noProxy, connectTimeout: timeoutMs })
    const port = await relay.start()
    const relayUrl = `http://127.0.0.1:${port}`

    const undici = this.undici || loadUndici()
    const previousDispatcher = undici.getGlobalDispatcher()
    const dispatcher = createProxyDispatcher(undici, { relayUrl, bypass })

    const envSnapshot = this.snapshotEnv()
    let unpatch = null
    try {
      unpatch = this.patchFactory({
        bypass,
        tunnel: (host, targetPort) => this.connect(port, host, targetPort, timeoutMs),
      })
      undici.setGlobalDispatcher(dispatcher)
      this.applyEnv(relayUrl, noProxy)
    } catch (err) {
      if (unpatch) {
        try { unpatch() } catch {}
      }
      try { undici.setGlobalDispatcher(previousDispatcher) } catch {}
      this.restoreEnv(envSnapshot)
      try { await dispatcher.close?.() } catch {}
      try { await relay.close() } catch {}
      throw err
    }

    this.undici = undici
    this.relay = relay
    this.relayUrl = relayUrl
    this.dispatcher = dispatcher
    this.previousDispatcher = previousDispatcher
    this.unpatchHttp = unpatch
    this.envSnapshot = envSnapshot
    this.state = { ...state, proxy, noProxy }
    this.active = true
    this.error = null
    this.startedAt = new Date().toISOString()
    return this.status
  }

  async stop() {
    if (!this.active && !this.relay) return
    const undici = this.undici
    const previous = this.previousDispatcher
    const dispatcher = this.dispatcher
    const relay = this.relay
    const unpatch = this.unpatchHttp
    const envSnapshot = this.envSnapshot

    this.active = false
    this.relay = null
    this.relayUrl = null
    this.dispatcher = null
    this.previousDispatcher = null
    this.unpatchHttp = null
    this.envSnapshot = null
    this.startedAt = null

    if (envSnapshot) this.restoreEnv(envSnapshot)
    if (unpatch) {
      try { unpatch() } catch {}
    }
    if (undici && previous) {
      try { undici.setGlobalDispatcher(previous) } catch {}
    }
    if (dispatcher) {
      try { await dispatcher.close?.() } catch {}
    }
    if (relay) {
      try { await relay.close() } catch {}
    }
  }

  /** Probe the configured upstream proxy by opening a tunnel to a target. */
  async test(state, target = {}) {
    const configError = validateProxyConfig(state?.proxy)
    if (configError) return { ok: false, error: configError }
    const proxy = normalizeProxy(state.proxy)
    const host = String(target.host || 'api.deepseek.com')
    const port = Number(target.port) || 443
    const started = Date.now()
    try {
      const { socket } = await connectViaProxy(proxy, host, port, { timeoutMs: DEFAULT_TIMEOUT_MS })
      socket.destroy()
      return { ok: true, target: `${host}:${port}`, ms: Date.now() - started }
    } catch (err) {
      return { ok: false, target: `${host}:${port}`, ms: Date.now() - started, error: err?.message || String(err) }
    }
  }
}

module.exports = { ProxyEngine, loadUndici, createProxyDispatcher, connectViaRelay, ENV_KEYS }
