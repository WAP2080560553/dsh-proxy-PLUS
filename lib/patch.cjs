'use strict'

// Routes node:http / node:https connections through the local relay by
// replacing Agent.prototype.createConnection.  Covers the built-in global
// agents, `agent: false`, ws, got, OpenTelemetry exporters and any other
// library that creates an http(s).Agent without its own createConnection.
//
// The relay URL is an HTTP proxy, so a plain TCP CONNECT tunnel to it works
// for both http:// and https:// targets (TLS is negotiated end-to-end by the
// original https path or by our own tls.connect wrapper).

const http = require('node:http')
const https = require('node:https')
const tls = require('node:tls')

function parseTlsCreateArgs(args) {
  if (!args.length) return null
  let options = {}
  let cb = null
  if (args[0] !== null && typeof args[0] === 'object') options = args[0]
  else if (args[1] !== null && typeof args[1] === 'object') options = { ...args[1] }
  else if (args[2] !== null && typeof args[2] === 'object') options = { ...args[2] }
  if (typeof args[0] === 'number') options = { ...options, port: args[0] }
  if (typeof args[1] === 'string') options = { ...options, host: args[1] }
  if (typeof args[args.length - 1] === 'function') cb = args[args.length - 1]
  return { options, cb }
}

/**
 * @param {object} options
 * @param {(host: string, port: number) => Promise<{socket: import('node:net').Socket, rest: Buffer}>} options.tunnel
 * @param {(host: string, port: number) => boolean} options.bypass
 * @returns {() => void} unpatch function
 */
function patchHttpAgents(options) {
  const { tunnel, bypass } = options
  const origHttp = http.Agent.prototype.createConnection
  const origHttps = https.Agent.prototype.createConnection
  const state = { active: true }

  http.Agent.prototype.createConnection = function patchedHttpCreateConnection(...args) {
    if (!state.active) return origHttp.apply(this, args)
    const opts = args[0]
    const cb = args[1]
    if (!opts || typeof opts !== 'object' || typeof cb !== 'function' || opts.path || opts.socketPath || opts.socket) {
      return origHttp.apply(this, args)
    }
    const host = String(opts.host || opts.hostname || 'localhost')
    const port = Number(opts.port) || 80
    if (bypass(host, port)) return origHttp.apply(this, args)
    tunnel(host, port).then(({ socket, rest }) => {
      if (!state.active) {
        socket.destroy()
        cb(new Error('代理已停用'))
        return
      }
      if (rest && rest.length) socket.unshift(rest)
      cb(null, socket)
      setImmediate(() => {
        try { socket.resume() } catch {}
      })
    }, (err) => cb(err))
    return undefined
  }

  https.Agent.prototype.createConnection = function patchedHttpsCreateConnection(...args) {
    if (!state.active) return origHttps.apply(this, args)
    const parsed = parseTlsCreateArgs(args)
    if (!parsed || !parsed.cb || parsed.options.path || parsed.options.socket || parsed.options.socketPath) {
      return origHttps.apply(this, args)
    }
    const host = String(parsed.options.host || parsed.options.hostname || 'localhost')
    const port = Number(parsed.options.port) || 443
    if (bypass(host, port)) return origHttps.apply(this, args)
    tunnel(host, port).then(({ socket, rest }) => {
      if (!state.active) {
        socket.destroy()
        parsed.cb(new Error('代理已停用'))
        return
      }
      if (rest && rest.length) socket.unshift(rest)
      let tlsSocket
      const onError = (err) => {
        parsed.cb(err, tlsSocket)
      }
      try {
        tlsSocket = tls.connect({ ...parsed.options, socket }, () => {
          tlsSocket.removeListener('error', onError)
          parsed.cb(null, tlsSocket)
        })
        socket.resume()
      } catch (err) {
        socket.destroy()
        parsed.cb(err)
        return
      }
      tlsSocket.once('error', onError)
      tlsSocket.on('free', () => {
        try { socket.emit('free') } catch {}
      })
    }, (err) => parsed.cb(err))
    return undefined
  }

  return function unpatch() {
    if (!state.active) return
    state.active = false
    http.Agent.prototype.createConnection = origHttp
    https.Agent.prototype.createConnection = origHttps
  }
}

module.exports = { patchHttpAgents }
