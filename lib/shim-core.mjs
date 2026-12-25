import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expandTilde, resolveExecutable } from './nono-cli.mjs'
import {
  UNSANDBOXED_PROFILE,
  getConfigDir,
  normalizeWorkspacePath,
  resolveEffectiveConfig
} from './state.mjs'

const FORBIDDEN_GRANT_DIRS = new Set(['/', '/home', '/Users', '/tmp', '/var', '/var/tmp', '/private', '/private/tmp', '/private/var', '/etc', '/usr', '/opt'])

export function isVersionProbe(piArgs) {
  return (
    Array.isArray(piArgs) &&
    piArgs.length === 1 &&
    (piArgs[0] === '--version' || piArgs[0] === '-v')
  )
}

export function isRpcMode(piArgs) {
  if (!Array.isArray(piArgs)) return false
  for (let i = 0; i < piArgs.length; i++) {
    const arg = piArgs[i]
    if (arg === '--mode=rpc') return true
    if (arg === '--mode' && piArgs[i + 1] === 'rpc') return true
  }
  return false
}

export function isSessionlessProbe(piArgs) {
  return isRpcMode(piArgs) && Array.isArray(piArgs) && piArgs.includes('--no-session')
}

export function isHomeOrRoot(cwd, homeDir = os.homedir()) {
  const normCwd = normalizeWorkspacePath(cwd)
  if (!normCwd || normCwd === '/') return true
  const normHome = homeDir ? normalizeWorkspacePath(homeDir) : ''
  return Boolean(normHome && normCwd === normHome)
}

function isTooBroadDir(dirPath, homeDir = os.homedir()) {
  const norm = normalizeWorkspacePath(dirPath)
  if (!norm) return true
  if (FORBIDDEN_GRANT_DIRS.has(norm)) return true
  const normHome = homeDir ? normalizeWorkspacePath(homeDir) : ''
  if (normHome && norm === normHome) return true
  return false
}

function isInsideDir(targetPath, dirPath) {
  const normTarget = normalizeWorkspacePath(targetPath)
  const normDir = normalizeWorkspacePath(dirPath)
  if (!normTarget || !normDir) return false
  if (normDir === '/') return normTarget.startsWith('/')
  return normTarget === normDir || normTarget.startsWith(`${normDir}${path.sep}`)
}

export function detectGitDirs(cwd) {
  if (!cwd) return { gitDir: null, gitCommonDir: null }
  const runGit = (args) => {
    try {
      const out = execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000
      }).trim()
      if (!out) return null
      return normalizeWorkspacePath(path.resolve(cwd, out))
    } catch {
      return null
    }
  }
  const gitCommonDir = runGit(['rev-parse', '--git-common-dir'])
  const gitDir = runGit(['rev-parse', '--git-dir'])
  return { gitDir, gitCommonDir }
}

function collectFlagValues(args, flagName) {
  const values = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === flagName) {
      const next = args[i + 1]
      if (next && !next.startsWith('-')) {
        values.push(next)
        i += 1
      }
    } else if (arg.startsWith(`${flagName}=`)) {
      const val = arg.slice(flagName.length + 1)
      if (val) values.push(val)
    }
  }
  return values
}

function resolveGrantForFileOrDir(rawPath, level, { cwd, homeDir, ensureParentDir = false, assumeDir = false }) {
  if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) {
    return null
  }
  const expanded = expandTilde(rawPath.trim(), homeDir)
  const absolute = path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded)

  if (assumeDir) {
    if (isTooBroadDir(absolute, homeDir)) {
      return null
    }
    if (ensureParentDir && !fs.existsSync(absolute)) {
      try {
        fs.mkdirSync(absolute, { recursive: true })
      } catch {
        // Leave grant out if we cannot create the directory.
        return null
      }
    }
    if (!fs.existsSync(absolute)) {
      return null
    }
    return { path: normalizeWorkspacePath(absolute), kind: 'dir', level }
  }

  let stat = null
  try {
    stat = fs.statSync(absolute)
  } catch {
    stat = null
  }

  if (stat?.isDirectory()) {
    if (isTooBroadDir(absolute, homeDir)) return null
    return { path: normalizeWorkspacePath(absolute), kind: 'dir', level }
  }

  const parent = path.dirname(absolute)
  if (ensureParentDir && !fs.existsSync(parent) && !isTooBroadDir(parent, homeDir)) {
    try {
      fs.mkdirSync(parent, { recursive: true })
    } catch {
      return null
    }
  }

  if (stat?.isFile()) {
    // Prefer parent dir grant only for dedicated subdirectories (avoids stale-inode failures on atomic writes).
    if (!isTooBroadDir(parent, homeDir) && (level === 'allow' || parent.includes('pi-native-chat'))) {
      return { path: normalizeWorkspacePath(parent), kind: 'dir', level }
    }
    return { path: normalizeWorkspacePath(absolute), kind: 'file', level }
  }

  if (fs.existsSync(parent) && !isTooBroadDir(parent, homeDir)) {
    return { path: normalizeWorkspacePath(parent), kind: 'dir', level }
  }
  return null
}

function addGrant(map, grant) {
  if (!grant || !grant.path) return
  const key = `${grant.kind}:${grant.path}`
  const existing = map.get(key)
  if (!existing) {
    map.set(key, grant)
    return
  }
  // Upgrade read -> allow when both are requested.
  if (existing.level === 'read' && grant.level === 'allow') {
    map.set(key, { ...existing, level: 'allow' })
  }
}

export function extractOrcaPiRuntimePaths(piArgs, env, { cwd = process.cwd(), homeDir = os.homedir(), ensureDirs = true } = {}) {
  const grants = []

  // Read-only inputs passed by Orca for Pi RPC mode.
  for (const skillDir of collectFlagValues(piArgs, '--skill')) {
    const g = resolveGrantForFileOrDir(skillDir, 'read', { cwd, homeDir, assumeDir: true })
    if (g) grants.push(g)
  }
  for (const extPath of collectFlagValues(piArgs, '--extension')) {
    const g = resolveGrantForFileOrDir(extPath, 'read', { cwd, homeDir })
    if (g) grants.push(g)
  }
  for (const promptFile of collectFlagValues(piArgs, '--append-system-prompt')) {
    const g = resolveGrantForFileOrDir(promptFile, 'read', { cwd, homeDir })
    if (g) grants.push(g)
  }

  // Read+write session files and Orca runtime directories.
  for (const sessionFile of collectFlagValues(piArgs, '--session')) {
    const g = resolveGrantForFileOrDir(sessionFile, 'allow', {
      cwd,
      homeDir,
      ensureParentDir: ensureDirs
    })
    if (g) grants.push(g)
  }
  for (const forkFile of collectFlagValues(piArgs, '--fork')) {
    const g = resolveGrantForFileOrDir(forkFile, 'allow', {
      cwd,
      homeDir,
      ensureParentDir: ensureDirs
    })
    if (g) grants.push(g)
  }

  const rwEnvDirs = [
    env?.PI_CODING_AGENT_DIR,
    env?.ORCA_PI_BACKGROUND_WORK_DIR,
    env?.ORCA_CHAT_SCRATCH_DIR,
    env?.ORCA_CHAT_VISUALS_DIR
  ]
  for (const dir of rwEnvDirs) {
    if (!dir || typeof dir !== 'string' || !dir.trim()) continue
    const g = resolveGrantForFileOrDir(dir, 'allow', {
      cwd,
      homeDir,
      ensureParentDir: ensureDirs,
      assumeDir: true
    })
    if (g) grants.push(g)
  }

  return grants
}

function grantToNonoFlag(grant) {
  if (grant.kind === 'file') {
    return [grant.level === 'allow' ? '--allow-file' : '--read-file', grant.path]
  }
  return [grant.level === 'allow' ? '--allow' : '--read', grant.path]
}

export function formatCommandLine(binary, args) {
  const quote = (s) => (/^[A-Za-z0-9_./:=+-]+$/.test(s) ? s : JSON.stringify(s))
  return [quote(binary), ...args.map(quote)].join(' ')
}

export function buildLaunchPlan({
  piArgs = [],
  cwd = process.cwd(),
  env = process.env,
  state,
  stateError = null,
  homeDir = env.HOME || os.homedir(),
  shimPath = null,
  ensureDirs = true,
  resolveExec = resolveExecutable,
  gitDetector = detectGitDirs
} = {}) {
  const rpc = isRpcMode(piArgs)
  const versionProbe = isVersionProbe(piArgs)
  const sessionlessProbe = isSessionlessProbe(piArgs)
  const effective = resolveEffectiveConfig(state, { cwd, env })
  const mergedEnv = { ...env, ...effective.extraEnv }

  // Fail closed when state.json exists but is corrupt (except for --version or explicit env override).
  if (stateError && !versionProbe && env.ORCA_NONO_PROFILE?.trim() !== UNSANDBOXED_PROFILE) {
    return {
      kind: 'fail',
      mode: rpc ? 'rpc-error' : 'terminal-error',
      profile: effective.profile,
      profileSource: effective.profileSource,
      executionMode: effective.executionMode,
      reason: `${stateError}. Refusing to launch Pi unsandboxed (fix state.json or set ORCA_NONO_PROFILE=unsandboxed).`
    }
  }

  const piResolved = resolveExec(effective.piBinary, {
    pathEnv: mergedEnv.PATH,
    cwd,
    homeDir
  })
  if (!piResolved.found || !piResolved.resolvedPath) {
    return {
      kind: 'fail',
      mode: versionProbe ? 'version-probe' : rpc ? 'rpc-error' : 'terminal-error',
      profile: effective.profile,
      profileSource: effective.profileSource,
      executionMode: effective.executionMode,
      reason: `Pi binary '${effective.piBinary}' not found on PATH.`
    }
  }

  // Guard against recursive shim invocation if piBinary resolves to this shim.
  if (shimPath) {
    try {
      if (fs.realpathSync(piResolved.resolvedPath) === fs.realpathSync(shimPath)) {
        return {
          kind: 'fail',
          mode: 'config-error',
          profile: effective.profile,
          profileSource: effective.profileSource,
          executionMode: effective.executionMode,
          reason: `Pi binary '${piResolved.resolvedPath}' resolves to the orca-nono-pi shim itself. Set 'piBinary' to the real Pi executable path.`
        }
      }
    } catch {
      // Ignore realpath errors on synthetic paths in tests.
    }
  }

  if (versionProbe) {
    return {
      kind: 'direct',
      mode: 'version-probe',
      binary: piResolved.resolvedPath,
      args: [...piArgs],
      env: mergedEnv,
      profile: effective.profile,
      profileSource: effective.profileSource,
      executionMode: effective.executionMode,
      grants: []
    }
  }

  if (effective.profile === UNSANDBOXED_PROFILE) {
    return {
      kind: 'direct',
      mode: rpc ? 'rpc-unsandboxed' : 'terminal-unsandboxed',
      binary: piResolved.resolvedPath,
      args: [...piArgs],
      env: mergedEnv,
      profile: UNSANDBOXED_PROFILE,
      profileSource: effective.profileSource,
      executionMode: effective.executionMode,
      grants: []
    }
  }

  if (!effective.profile || !effective.profile.trim()) {
    return {
      kind: 'fail',
      mode: rpc ? 'rpc-error' : 'terminal-error',
      profile: '',
      profileSource: effective.profileSource,
      executionMode: effective.executionMode,
      reason: 'Resolved nono profile is empty. Refusing to launch Pi unsandboxed.'
    }
  }

  const nonoResolved = resolveExec(effective.nonoBinary, {
    pathEnv: mergedEnv.PATH,
    cwd,
    homeDir
  })
  if (!nonoResolved.found || !nonoResolved.resolvedPath) {
    return {
      kind: 'fail',
      mode: rpc ? 'rpc-error' : 'terminal-error',
      profile: effective.profile,
      profileSource: effective.profileSource,
      executionMode: effective.executionMode,
      reason: `nono binary '${effective.nonoBinary}' not found on PATH. Refusing to launch Pi unsandboxed.`
    }
  }

  const executionMode = effective.executionMode === 'wrap' ? 'wrap' : 'run'
  const homeOrRoot = isHomeOrRoot(cwd, homeDir)
  let spawnCwd = cwd
  if (sessionlessProbe && homeOrRoot) {
    // nono refuses --allow-cwd on $HOME (Landlock deny-overlap) and also refuses
    // profiles with workdir.access=readwrite without --allow-cwd in non-interactive mode.
    // Run the model-catalog probe from an isolated empty directory instead of $HOME.
    spawnCwd = path.join(getConfigDir(mergedEnv), 'probe-cwd')
    if (ensureDirs) {
      try {
        fs.mkdirSync(spawnCwd, { recursive: true })
      } catch {
        // Keep spawnCwd as computed; dry-run/spawn will surface any permission error.
      }
    }
  }
  const allowCwd = !isHomeOrRoot(spawnCwd, homeDir)
  const isProbeRedirect = spawnCwd !== cwd

  const nonoArgs = ['--silent', executionMode, '--profile', effective.profile]
  if (allowCwd) {
    nonoArgs.push('--allow-cwd')
  }

  const grantMap = new Map()

  // Grant linked git worktree dirs outside cwd (skip for redirected model probes).
  if (allowCwd && !isProbeRedirect) {
    const { gitDir, gitCommonDir } = gitDetector(spawnCwd) || { gitDir: null, gitCommonDir: null }
    if (gitCommonDir && !isInsideDir(gitCommonDir, spawnCwd) && !isTooBroadDir(gitCommonDir, homeDir)) {
      addGrant(grantMap, {
        path: gitCommonDir,
        kind: 'dir',
        level: effective.gitCommonDirAccess === 'write' ? 'allow' : 'read'
      })
    }
    if (
      gitDir &&
      gitDir !== gitCommonDir &&
      !isInsideDir(gitDir, spawnCwd) &&
      !isTooBroadDir(gitDir, homeDir)
    ) {
      addGrant(grantMap, {
        path: gitDir,
        kind: 'dir',
        level: 'allow'
      })
    }
  }

  // Grant minimal Orca Chat runtime paths.
  const runtimeGrants = extractOrcaPiRuntimePaths(piArgs, mergedEnv, {
    cwd,
    homeDir,
    ensureDirs
  })
  for (const grant of runtimeGrants) {
    addGrant(grantMap, grant)
  }

  // User-configured extra read/write paths.
  for (const readPath of effective.extraReadPaths || []) {
    const g = resolveGrantForFileOrDir(readPath, 'read', { cwd, homeDir })
    if (g) addGrant(grantMap, g)
  }
  for (const writePath of effective.extraWritePaths || []) {
    const g = resolveGrantForFileOrDir(writePath, 'allow', {
      cwd,
      homeDir,
      ensureParentDir: ensureDirs
    })
    if (g) addGrant(grantMap, g)
  }

  const grants = [...grantMap.values()]
  for (const grant of grants) {
    nonoArgs.push(...grantToNonoFlag(grant))
  }

  if (Array.isArray(effective.extraArgs) && effective.extraArgs.length > 0) {
    nonoArgs.push(...effective.extraArgs)
  }

  nonoArgs.push('--', piResolved.resolvedPath, ...piArgs)

  const mode = sessionlessProbe
    ? 'rpc-model-probe'
    : rpc
      ? 'rpc-chat'
      : 'terminal'

  return {
    kind: 'nono',
    mode,
    binary: nonoResolved.resolvedPath,
    args: nonoArgs,
    env: mergedEnv,
    spawnCwd,
    profile: effective.profile,
    profileSource: effective.profileSource,
    executionMode,
    allowCwd,
    grants,
    workspaceKey: effective.workspaceKey
  }
}
