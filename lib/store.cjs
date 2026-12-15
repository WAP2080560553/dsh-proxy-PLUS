'use strict'

// Persistent state for the DSH LAN proxy plugin: <DSH_HOME>/lan-proxy/state.json
// The file may contain proxy credentials, so it is written with mode 0600.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { defaultState, normalizeState } = require('./config.cjs')

function stateDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'lan-proxy')
}

function statePath() {
  return path.join(stateDir(), 'state.json')
}

function loadState() {
  try {
    const raw = fs.readFileSync(statePath(), 'utf8')
    return normalizeState(JSON.parse(raw))
  } catch {
    return defaultState()
  }
}

function saveState(state) {
  const normalized = normalizeState(state)
  const dir = stateDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = statePath()
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, file)
  try { fs.chmodSync(file, 0o600) } catch {}
  return normalized
}

module.exports = { loadState, saveState, stateDir, statePath }
