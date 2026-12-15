// ESM facade over the shared CommonJS configuration model.
import config from './config.cjs'

export const PROXY_PROTOCOLS = config.PROXY_PROTOCOLS
export const LOOPBACK_NO_PROXY = config.LOOPBACK_NO_PROXY
export const defaultState = config.defaultState
export const normalizeProxyProtocol = config.normalizeProxyProtocol
export const defaultPortForProtocol = config.defaultPortForProtocol
export const normalizeProxy = config.normalizeProxy
export const normalizeNoProxy = config.normalizeNoProxy
export const normalizeState = config.normalizeState
export const validateProxyConfig = config.validateProxyConfig
export const buildProxyUrl = config.buildProxyUrl
export const parseProxyUrl = config.parseProxyUrl
export const isLoopbackHost = config.isLoopbackHost
export const effectiveNoProxy = config.effectiveNoProxy
export const shouldBypass = config.shouldBypass
