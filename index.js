// DSH LAN proxy plugin (host side).
//
// Toggles a process-wide outbound proxy for DeepSeek Harness:
//   - Settings GUI lives in client.js (settings.section "proxy").
//   - This module owns state persistence and the HTTP API the GUI calls.
//   - lib/engine.cjs installs the proxy on undici, node:http/https and the
//     environment of child processes; lib/relay.cjs is the loopback relay.
//
// Supported upstream protocols: HTTP, HTTPS (TLS to proxy), SOCKS4/4a,
// SOCKS5, SOCKS5H.  The Windows system proxy is never consulted.

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { ProxyEngine } = require('./lib/engine.cjs')
const {
  PROXY_PROTOCOLS,
  normalizeState,
  validateProxyConfig,
  effectiveNoProxy,
} = require('./lib/config.cjs')
const { loadState, saveState } = require('./lib/store.cjs')

export const name = 'proxy'
export const inject = ['webServer']

const API_PREFIX = '/proxy/api'
const MAX_BODY_BYTES = 1024 * 1024

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(parsed && typeof parsed === 'object' ? parsed : {})
      } catch {
        reject(new Error('请求体不是合法的 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  try {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': Buffer.byteLength(body),
    })
    res.end(body)
  } catch {
    try { res.destroy() } catch {}
  }
}

export function apply(ctx) {
  const engine = new ProxyEngine()
  let state = loadState()
  let chain = Promise.resolve()

  function enqueue(fn) {
    const run = chain.then(fn, fn)
    chain = run.then(() => {}, () => {})
    return run
  }

  async function applyEngine() {
    try {
      if (state.enabled) {
        await engine.start(state)
      } else {
        await engine.stop()
        engine.error = null
      }
    } catch (err) {
      engine.error = err?.message || String(err)
    }
  }

  function snapshot() {
    return {
      ok: true,
      state,
      status: engine.status,
      effectiveNoProxy: effectiveNoProxy(state.noProxy),
      protocols: PROXY_PROTOCOLS,
    }
  }

  // Apply the persisted state as soon as the plugin loads.
  enqueue(applyEngine)

  async function handle(req, res) {
    try {
      if (req.headers['x-dsh-proxy'] !== '1') {
        sendJson(res, 403, { ok: false, error: '缺少插件请求头' })
        return
      }
      const url = new URL(req.url || '/', 'http://localhost')
      const sub = url.pathname.slice(API_PREFIX.length) || '/'
      if (req.method === 'GET' && sub === '/state') {
        sendJson(res, 200, snapshot())
        return
      }
      if (req.method === 'POST' && sub === '/save') {
        const body = await readJsonBody(req)
        const candidate = normalizeState({
          ...state,
          enabled: body.enabled === undefined ? state.enabled : Boolean(body.enabled),
          proxy: body.proxy === undefined ? state.proxy : body.proxy,
          noProxy: body.noProxy === undefined ? state.noProxy : body.noProxy,
          updatedAt: new Date().toISOString(),
        })
        if (candidate.enabled) {
          const error = validateProxyConfig(candidate.proxy)
          if (error) {
            sendJson(res, 400, { ok: false, error })
            return
          }
        }
        state = saveState(candidate)
        await enqueue(applyEngine)
        sendJson(res, 200, snapshot())
        return
      }
      if (req.method === 'POST' && sub === '/toggle') {
        const body = await readJsonBody(req)
        const enabled = Boolean(body.enabled)
        const candidate = normalizeState({
          ...state,
          enabled,
          updatedAt: new Date().toISOString(),
        })
        if (enabled) {
          const error = validateProxyConfig(candidate.proxy)
          if (error) {
            sendJson(res, 400, { ok: false, error })
            return
          }
        }
        state = saveState(candidate)
        await enqueue(applyEngine)
        sendJson(res, 200, snapshot())
        return
      }
      if (req.method === 'POST' && sub === '/test') {
        const body = await readJsonBody(req)
        const candidate = normalizeState({
          ...state,
          proxy: body.proxy === undefined ? state.proxy : body.proxy,
        })
        const result = await engine.test(candidate, body.target || {})
        sendJson(res, 200, { ok: true, result })
        return
      }
      sendJson(res, 404, { ok: false, error: '未知接口' })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) })
    }
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, handler: handle }),
    'proxy: api',
  )

  ctx.effect(
    () => () => {
      void engine.stop()
    },
    'proxy: engine',
  )
}
