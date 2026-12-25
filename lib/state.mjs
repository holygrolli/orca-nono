import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const STATE_VERSION = 1
export const DEFAULT_MAX_LOG_ENTRIES = 100
export const UNSANDBOXED_PROFILE = 'unsandboxed'

export function getConfigDir(env = process.env) {
  const override = env.ORCA_NONO_CONFIG_DIR?.trim()
  if (override) {
    return path.resolve(override)
  }
  const xdg = env.XDG_CONFIG_HOME?.trim()
  const base = xdg || path.join(env.HOME || os.homedir(), '.config')
  return path.join(base, 'orca-nono')
}

export function getStatePath(env = process.env) {
  return path.join(getConfigDir(env), 'state.json')
}

export function getLogsPath(env = process.env) {
  return path.join(getConfigDir(env), 'logs.jsonl')
}

export function normalizeWorkspacePath(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') {
    return ''
  }
  let resolved = path.resolve(inputPath)
  try {
    resolved = fs.realpathSync(resolved)
  } catch {
    // Keep resolved lexical path when the directory does not exist yet.
  }
  if (resolved.length > 1) {
    resolved = resolved.replace(/[\\/]+$/, '')
  }
  return resolved
}

export function createDefaultState() {
  return {
    version: STATE_VERSION,
    global: {
      profile: 'default',
      nonoBinary: 'nono',
      piBinary: 'pi',
      executionMode: 'run',
      gitCommonDirAccess: 'read',
      extraReadPaths: [],
      extraWritePaths: [],
      extraArgs: [],
      extraEnv: {}
    },
    workspaces: {}
  }
}

function sanitizeStringArray(value) {
  if (!Array.isArray(value)) {
    return []
  }
  const out = []
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function sanitizeEnvMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    const key = k.trim()
    if (!key || typeof v !== 'string') continue
    out[key] = v
  }
  return out
}

function sanitizeExecutionMode(value, fallback) {
  if (value === 'run' || value === 'wrap') {
    return value
  }
  return fallback
}

function sanitizeGitAccess(value, fallback) {
  if (value === 'read' || value === 'write') {
    return value
  }
  return fallback
}

function sanitizeWorkspaceOverride(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }
  const next = {}
  if (typeof raw.workspaceId === 'string' && raw.workspaceId.trim()) {
    next.workspaceId = raw.workspaceId.trim()
  }
  if (typeof raw.name === 'string' && raw.name.trim()) {
    next.name = raw.name.trim()
  }
  if (typeof raw.profile === 'string' && raw.profile.trim()) {
    next.profile = raw.profile.trim()
  }
  if (raw.executionMode === 'run' || raw.executionMode === 'wrap') {
    next.executionMode = raw.executionMode
  }
  if (raw.gitCommonDirAccess === 'read' || raw.gitCommonDirAccess === 'write') {
    next.gitCommonDirAccess = raw.gitCommonDirAccess
  }
  if (Array.isArray(raw.extraReadPaths)) {
    next.extraReadPaths = sanitizeStringArray(raw.extraReadPaths)
  }
  if (Array.isArray(raw.extraWritePaths)) {
    next.extraWritePaths = sanitizeStringArray(raw.extraWritePaths)
  }
  if (Array.isArray(raw.extraArgs)) {
    next.extraArgs = sanitizeStringArray(raw.extraArgs)
  }
  if (raw.extraEnv && typeof raw.extraEnv === 'object' && !Array.isArray(raw.extraEnv)) {
    next.extraEnv = sanitizeEnvMap(raw.extraEnv)
  }
  return next
}

export function normalizeState(raw) {
  const defaults = createDefaultState()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults
  }
  const g = raw.global && typeof raw.global === 'object' ? raw.global : {}
  const global = {
    profile:
      typeof g.profile === 'string' && g.profile.trim()
        ? g.profile.trim()
        : defaults.global.profile,
    nonoBinary:
      typeof g.nonoBinary === 'string' && g.nonoBinary.trim()
        ? g.nonoBinary.trim()
        : defaults.global.nonoBinary,
    piBinary:
      typeof g.piBinary === 'string' && g.piBinary.trim()
        ? g.piBinary.trim()
        : defaults.global.piBinary,
    executionMode: sanitizeExecutionMode(g.executionMode, defaults.global.executionMode),
    gitCommonDirAccess: sanitizeGitAccess(
      g.gitCommonDirAccess,
      defaults.global.gitCommonDirAccess
    ),
    extraReadPaths: sanitizeStringArray(g.extraReadPaths),
    extraWritePaths: sanitizeStringArray(g.extraWritePaths),
    extraArgs: sanitizeStringArray(g.extraArgs),
    extraEnv: sanitizeEnvMap(g.extraEnv)
  }

  const workspaces = {}
  if (raw.workspaces && typeof raw.workspaces === 'object' && !Array.isArray(raw.workspaces)) {
    for (const [key, val] of Object.entries(raw.workspaces)) {
      const normalizedKey = normalizeWorkspacePath(key)
      if (!normalizedKey) continue
      workspaces[normalizedKey] = sanitizeWorkspaceOverride(val)
    }
  }

  return {
    version: STATE_VERSION,
    global,
    workspaces
  }
}

export function readStateSafe(env = process.env) {
  const statePath = getStatePath(env)
  if (!fs.existsSync(statePath)) {
    return { state: createDefaultState(), error: null, exists: false, path: statePath }
  }
  try {
    const content = fs.readFileSync(statePath, 'utf8')
    const parsed = JSON.parse(content)
    return { state: normalizeState(parsed), error: null, exists: true, path: statePath }
  } catch (err) {
    return {
      state: createDefaultState(),
      error: `Failed to parse ${statePath}: ${err instanceof Error ? err.message : String(err)}`,
      exists: true,
      path: statePath
    }
  }
}

export function readState(env = process.env) {
  return readStateSafe(env).state
}

export function writeState(state, env = process.env) {
  const configDir = getConfigDir(env)
  const statePath = getStatePath(env)
  const normalized = normalizeState(state)
  fs.mkdirSync(configDir, { recursive: true })
  const tmpPath = path.join(
    configDir,
    `.state.json.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  )
  const payload = `${JSON.stringify(normalized, null, 2)}\n`
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmpPath, statePath)
  return normalized
}

export function findWorkspaceOverride(state, { cwd, workspaceId } = {}) {
  const workspaces = state?.workspaces ?? {}
  if (workspaceId && typeof workspaceId === 'string') {
    for (const [wsPath, override] of Object.entries(workspaces)) {
      if (override && override.workspaceId === workspaceId) {
        return { key: wsPath, override }
      }
    }
  }
  if (cwd && typeof cwd === 'string') {
    const normalizedCwd = normalizeWorkspacePath(cwd)
    if (normalizedCwd && workspaces[normalizedCwd]) {
      return { key: normalizedCwd, override: workspaces[normalizedCwd] }
    }
    let bestKey = null
    for (const wsPath of Object.keys(workspaces)) {
      const normalizedKey = normalizeWorkspacePath(wsPath)
      if (!normalizedKey) continue
      const isPrefix =
        normalizedKey === '/'
          ? normalizedCwd.startsWith('/')
          : normalizedCwd === normalizedKey ||
            normalizedCwd.startsWith(`${normalizedKey}${path.sep}`)
      if (isPrefix && (!bestKey || normalizedKey.length > bestKey.length)) {
        bestKey = wsPath
      }
    }
    if (bestKey) {
      return { key: bestKey, override: workspaces[bestKey] }
    }
  }
  return { key: null, override: null }
}

function mergeUnique(a, b) {
  const out = []
  const seen = new Set()
  for (const item of [...(a || []), ...(b || [])]) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export function resolveEffectiveConfig(state, { cwd, workspaceId, env = process.env } = {}) {
  const normalized = normalizeState(state)
  const resolvedWorkspaceId = workspaceId || env.ORCA_NONO_WORKSPACE_ID?.trim() || null
  const lookupCwd = cwd || env.ORCA_NONO_WORKSPACE_PATH?.trim() || null
  const match = findWorkspaceOverride(normalized, {
    cwd: lookupCwd,
    workspaceId: resolvedWorkspaceId
  })
  const ws = match.override || {}

  const envProfile = env.ORCA_NONO_PROFILE?.trim()
  let profile = 'default'
  let profileSource = 'fallback'
  if (envProfile) {
    profile = envProfile
    profileSource = 'env'
  } else if (ws.profile) {
    profile = ws.profile
    profileSource = 'workspace'
  } else if (normalized.global.profile) {
    profile = normalized.global.profile
    profileSource = 'global'
  }

  return {
    profile,
    profileSource,
    workspaceKey: match.key,
    workspaceOverride: match.override,
    nonoBinary: normalized.global.nonoBinary,
    piBinary: normalized.global.piBinary,
    executionMode: ws.executionMode ?? normalized.global.executionMode ?? 'run',
    gitCommonDirAccess: ws.gitCommonDirAccess ?? normalized.global.gitCommonDirAccess ?? 'read',
    extraReadPaths: mergeUnique(normalized.global.extraReadPaths, ws.extraReadPaths),
    extraWritePaths: mergeUnique(normalized.global.extraWritePaths, ws.extraWritePaths),
    extraArgs: [...(normalized.global.extraArgs || []), ...(ws.extraArgs || [])],
    extraEnv: { ...(normalized.global.extraEnv || {}), ...(ws.extraEnv || {}) }
  }
}

export function appendLog(entry, env = process.env, maxEntries = DEFAULT_MAX_LOG_ENTRIES) {
  try {
    const configDir = getConfigDir(env)
    const logsPath = getLogsPath(env)
    fs.mkdirSync(configDir, { recursive: true })
    const line = `${JSON.stringify({
      ts: new Date().toISOString(),
      ...entry
    })}\n`
    fs.appendFileSync(logsPath, line, { encoding: 'utf8', mode: 0o600 })

    // Bound log file size when it grows past maxEntries.
    const raw = fs.readFileSync(logsPath, 'utf8')
    const lines = raw.split('\n').filter((l) => l.length > 0)
    if (lines.length > maxEntries) {
      const trimmed = `${lines.slice(lines.length - maxEntries).join('\n')}\n`
      const tmpPath = path.join(configDir, `.logs.jsonl.${process.pid}.${Date.now()}.tmp`)
      fs.writeFileSync(tmpPath, trimmed, { encoding: 'utf8', mode: 0o600 })
      fs.renameSync(tmpPath, logsPath)
    }
  } catch {
    // Logging must never break agent launches.
  }
}

export function readLogs(env = process.env, limit = 50) {
  const logsPath = getLogsPath(env)
  if (!fs.existsSync(logsPath)) {
    return []
  }
  try {
    const raw = fs.readFileSync(logsPath, 'utf8')
    const lines = raw.split('\n').filter((l) => l.trim().length > 0)
    const selected = lines.slice(Math.max(0, lines.length - limit)).reverse()
    const entries = []
    for (const line of selected) {
      try {
        entries.push(JSON.parse(line))
      } catch {
        // Skip malformed lines.
      }
    }
    return entries
  } catch {
    return []
  }
}

export function clearLogs(env = process.env) {
  const logsPath = getLogsPath(env)
  try {
    if (fs.existsSync(logsPath)) {
      fs.unlinkSync(logsPath)
    }
    return true
  } catch {
    return false
  }
}
