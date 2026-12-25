import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
    fs.accessSync(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function expandTilde(inputPath, homeDir = os.homedir()) {
  if (typeof inputPath !== 'string') return inputPath
  if (inputPath === '~') return homeDir
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(homeDir, inputPath.slice(2))
  }
  return inputPath
}

export function resolveExecutable(binary, { pathEnv = process.env.PATH, cwd = process.cwd(), homeDir = os.homedir() } = {}) {
  if (!binary || typeof binary !== 'string' || !binary.trim()) {
    return { found: false, resolvedPath: null }
  }
  const expanded = expandTilde(binary.trim(), homeDir)
  if (expanded.includes('/') || expanded.includes('\\')) {
    const candidate = path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded)
    if (isExecutableFile(candidate)) {
      return { found: true, resolvedPath: candidate }
    }
    return { found: false, resolvedPath: null }
  }
  const dirs = (pathEnv || '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    const candidate = path.resolve(cwd, dir, expanded)
    if (isExecutableFile(candidate)) {
      return { found: true, resolvedPath: candidate }
    }
  }
  return { found: false, resolvedPath: null }
}

function runExecFile(binary, args, { env = process.env, cwd, timeoutMs = 10000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      binary,
      args,
      {
        env,
        cwd,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            ok: true,
            exitCode: 0,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            error: null
          })
          return
        }
        const code = typeof error.code === 'number' ? error.code : 1
        resolve({
          ok: false,
          exitCode: code,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error: error.message
        })
      }
    )
  })
}

export async function getBinaryVersion(binary, env = process.env) {
  const resolved = resolveExecutable(binary, { pathEnv: env.PATH, homeDir: env.HOME || os.homedir() })
  if (!resolved.found || !resolved.resolvedPath) {
    return { found: false, resolvedPath: null, version: null, error: `'${binary}' not found on PATH` }
  }
  const res = await runExecFile(resolved.resolvedPath, ['--version'], { env, timeoutMs: 5000 })
  const firstLine = (res.stdout || res.stderr || '').trim().split('\n')[0]?.trim() || null
  return {
    found: true,
    resolvedPath: resolved.resolvedPath,
    version: res.ok ? firstLine : null,
    error: res.ok ? null : res.stderr.trim() || res.error
  }
}

export async function listProfiles(nonoBinary, env = process.env) {
  const resolved = resolveExecutable(nonoBinary, { pathEnv: env.PATH, homeDir: env.HOME || os.homedir() })
  if (!resolved.found || !resolved.resolvedPath) {
    return {
      ok: false,
      profiles: [],
      error: `nono binary '${nonoBinary}' not found`
    }
  }
  const res = await runExecFile(resolved.resolvedPath, ['profile', 'list', '--json'], { env })
  if (!res.ok) {
    return {
      ok: false,
      profiles: [],
      error: res.stderr.trim() || res.stdout.trim() || res.error || 'nono profile list failed'
    }
  }
  try {
    const parsed = JSON.parse(res.stdout)
    const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.profiles) ? parsed.profiles : []
    const profiles = items
      .filter((item) => item && typeof item === 'object' && typeof item.name === 'string')
      .map((item) => ({
        name: item.name,
        source: typeof item.source === 'string' ? item.source : 'unknown',
        description: typeof item.description === 'string' ? item.description : '',
        extends: Array.isArray(item.extends)
          ? item.extends.filter((x) => typeof x === 'string')
          : typeof item.extends === 'string'
            ? [item.extends]
            : [],
        error: typeof item.error === 'string' ? item.error : null
      }))
    return { ok: true, profiles, error: null }
  } catch (err) {
    return {
      ok: false,
      profiles: [],
      error: `Invalid JSON from nono profile list: ${err instanceof Error ? err.message : String(err)}`
    }
  }
}

export async function showProfile(nonoBinary, profileName, env = process.env) {
  if (!profileName || typeof profileName !== 'string' || !profileName.trim()) {
    return { ok: false, profile: null, error: 'Profile name is required' }
  }
  const resolved = resolveExecutable(nonoBinary, { pathEnv: env.PATH, homeDir: env.HOME || os.homedir() })
  if (!resolved.found || !resolved.resolvedPath) {
    return { ok: false, profile: null, error: `nono binary '${nonoBinary}' not found` }
  }
  const res = await runExecFile(
    resolved.resolvedPath,
    ['profile', 'show', profileName.trim(), '--json'],
    { env }
  )
  if (!res.ok) {
    return {
      ok: false,
      profile: null,
      error: res.stderr.trim() || res.stdout.trim() || res.error || `Failed to inspect '${profileName}'`
    }
  }
  try {
    const raw = JSON.parse(res.stdout)
    const fsSection = raw?.filesystem && typeof raw.filesystem === 'object' ? raw.filesystem : {}
    const groupsSection = raw?.groups && typeof raw.groups === 'object' ? raw.groups : {}
    const networkSection = raw?.network && typeof raw.network === 'object' ? raw.network : {}
    const listOf = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [])
    const profile = {
      name: typeof raw?.name === 'string' ? raw.name : profileName.trim(),
      description: typeof raw?.description === 'string' ? raw.description : '',
      extends: Array.isArray(raw?.extends)
        ? listOf(raw.extends)
        : typeof raw?.extends === 'string'
          ? [raw.extends]
          : [],
      groups: {
        include: listOf(groupsSection.include),
        exclude: listOf(groupsSection.exclude)
      },
      filesystem: {
        allow: listOf(fsSection.allow),
        read: listOf(fsSection.read),
        write: listOf(fsSection.write),
        allowFile: listOf(fsSection.allow_file),
        readFile: listOf(fsSection.read_file),
        writeFile: listOf(fsSection.write_file),
        deny: listOf(fsSection.deny),
        unixSocketDir: listOf(fsSection.unix_socket_dir),
        bypassProtection: listOf(fsSection.bypass_protection)
      },
      network: {
        block: Boolean(networkSection.block),
        networkProfile:
          typeof networkSection.network_profile === 'string'
            ? networkSection.network_profile
            : null,
        allowDomain: listOf(networkSection.allow_domain),
        credentials: listOf(networkSection.credentials),
        openPort: Array.isArray(networkSection.open_port) ? networkSection.open_port : [],
        listenPort: Array.isArray(networkSection.listen_port) ? networkSection.listen_port : []
      },
      workdirAccess:
        typeof raw?.workdir?.access === 'string' ? raw.workdir.access : 'read-only (default)',
      raw
    }
    return { ok: true, profile, error: null }
  } catch (err) {
    return {
      ok: false,
      profile: null,
      error: `Invalid JSON from nono profile show: ${err instanceof Error ? err.message : String(err)}`
    }
  }
}

export function prepareDryRunArgs(nonoArgs) {
  const args = []
  let inserted = false
  for (let i = 0; i < nonoArgs.length; i++) {
    const arg = nonoArgs[i]
    // Strip --silent/-s so nono prints the full Capabilities dry-run summary.
    if (arg === '--silent' || arg === '-s') {
      continue
    }
    if (arg === '--dry-run') {
      inserted = true
      args.push(arg)
      continue
    }
    if (!inserted && arg === '--') {
      args.push('--dry-run')
      inserted = true
    }
    args.push(arg)
  }
  if (!inserted) {
    args.push('--dry-run')
  }
  return args
}

export async function runDryRun(nonoBinary, nonoArgs, { cwd, env = process.env, timeoutMs = 15000 } = {}) {
  const resolved = resolveExecutable(nonoBinary, {
    pathEnv: env.PATH,
    cwd: cwd || process.cwd(),
    homeDir: env.HOME || os.homedir()
  })
  if (!resolved.found || !resolved.resolvedPath) {
    return {
      ok: false,
      exitCode: 127,
      landlockUnavailable: false,
      command: [nonoBinary, ...prepareDryRunArgs(nonoArgs)],
      stdout: '',
      stderr: `nono binary '${nonoBinary}' not found`
    }
  }
  const dryRunArgs = prepareDryRunArgs(nonoArgs)
  const res = await runExecFile(resolved.resolvedPath, dryRunArgs, {
    env,
    cwd,
    timeoutMs
  })
  const combined = `${res.stdout}\n${res.stderr}`
  const landlockUnavailable = /Landlock not available|No supported Landlock ABI/i.test(combined)
  return {
    ok: res.ok,
    exitCode: res.exitCode,
    landlockUnavailable,
    command: [resolved.resolvedPath, ...dryRunArgs],
    stdout: res.stdout,
    stderr: res.stderr
  }
}
