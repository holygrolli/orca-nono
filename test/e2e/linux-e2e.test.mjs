import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { listProfiles, runDryRun, showProfile } from '../../lib/nono-cli.mjs'
import { buildLaunchPlan } from '../../lib/shim-core.mjs'
import { createDefaultState, readLogs, writeState } from '../../lib/state.mjs'
import activate, { deactivate } from '../../src/worker.ts'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const shimPath = path.join(repoRoot, 'bin', 'orca-nono-pi')
const REAL_NONO_BIN = process.env.NONO_E2E_BIN || '/tmp/orca-nono-e2e/bin/nono'

function makeEnvDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-nono-e2e-'))
  const xdg = path.join(root, 'xdg')
  const configDir = path.join(xdg, 'orca-nono')
  const profileDir = path.join(xdg, 'nono', 'profiles')
  const home = path.join(root, 'home')
  const mainRepo = path.join(root, 'main-repo')
  const wtRepo = path.join(root, 'wt-repo')
  const agentDir = path.join(root, 'pi-agent')
  const skillsDir = path.join(root, 'skills')
  const extDir = path.join(root, 'userData', 'pi-native-chat')
  const extFile = path.join(extDir, 'orca-background-work.ts')
  const promptFile = path.join(root, 'userData', 'instructions.md')
  const sessionsDir = path.join(root, 'sessions')
  const bgDir = path.join(extDir, 'probes', '999-xyz')
  const scratchDir = path.join(root, 'scratch')
  const symlinkBinDir = path.join(root, 'symlink-bin')

  for (const d of [configDir, profileDir, home, mainRepo, agentDir, skillsDir, extDir, sessionsDir, symlinkBinDir]) {
    fs.mkdirSync(d, { recursive: true })
  }
  fs.writeFileSync(extFile, 'export default function () {}\n', 'utf8')
  fs.writeFileSync(promptFile, '# System instructions\n', 'utf8')

  // Create custom user profile pi-pa.json extending default.
  fs.writeFileSync(
    path.join(profileDir, 'pi-pa.json'),
    JSON.stringify(
      {
        meta: {
          name: 'pi-pa',
          version: '1.0.0',
          description: 'Pi E2E sandbox profile'
        },
        extends: 'default',
        workdir: {
          access: 'readwrite'
        }
      },
      null,
      2
    ),
    'utf8'
  )

  // Initialize a real git repo + linked git worktree.
  execFileSync('git', ['init', '-b', 'main'], { cwd: mainRepo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: mainRepo })
  fs.writeFileSync(path.join(mainRepo, 'README.md'), '# hello\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: mainRepo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo, stdio: 'ignore' })
  execFileSync('git', ['worktree', 'add', '-b', 'feat', wtRepo], { cwd: mainRepo, stdio: 'ignore' })

  // Create a realistic mock Pi CLI implementing --version and JSONL-RPC mode.
  const mockPi = path.join(root, 'mock-pi')
  fs.writeFileSync(
    mockPi,
    `#!/usr/bin/env node
const fs = require('node:fs')
const readline = require('node:readline')
const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--version') {
  console.log('1.5.1')
  process.exit(0)
}
if (args.includes('--mode') && args.includes('rpc')) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', (line) => {
    if (!line.trim()) return
    const req = JSON.parse(line)
    if (req.type === 'get_state') {
      console.log(JSON.stringify({
        type: 'response',
        id: req.id,
        command: 'get_state',
        success: true,
        data: {
          model: { provider: 'anthropic', id: 'claude-sonnet-4-5' },
          thinkingLevel: 'medium',
          envMiseYes: process.env.MISE_YES || null,
          bgDirExists: process.env.ORCA_PI_BACKGROUND_WORK_DIR ? fs.existsSync(process.env.ORCA_PI_BACKGROUND_WORK_DIR) : null,
          args
        }
      }))
    } else if (req.type === 'get_available_models') {
      console.log(JSON.stringify({
        type: 'response',
        id: req.id,
        command: 'get_available_models',
        success: true,
        data: {
          models: [
            { provider: 'anthropic', id: 'claude-sonnet-4-5', reasoning: true },
            { provider: 'openai', id: 'gpt-5', reasoning: true }
          ]
        }
      }))
    } else if (req.type === 'set_model' || req.type === 'set_thinking_level') {
      console.log(JSON.stringify({ type: 'response', id: req.id, command: req.type, success: true, data: req }))
    } else if (req.type === 'prompt') {
      console.log(JSON.stringify({ type: 'response', id: req.id, command: 'prompt', success: true }))
      console.log(JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', text: 'echo:' + req.message }
      }))
      console.log(JSON.stringify({ type: 'agent_settled' }))
    }
  })
  return
}
console.log(JSON.stringify({ mode: 'terminal', args, envMiseYes: process.env.MISE_YES || null }))
`,
    { mode: 0o755 }
  )

  // Recording passthrough nono harness that validates exact CLI flags before exec'ing after '--'.
  const recordingNono = path.join(root, 'recording-nono')
  fs.writeFileSync(
    recordingNono,
    `#!/usr/bin/env node
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const args = process.argv.slice(2)
const sep = args.indexOf('--')
if (sep === -1) {
  console.error('missing -- separator')
  process.exit(2)
}
const nonoFlags = args.slice(0, sep)
const targetCmd = args[sep + 1]
const targetArgs = args.slice(sep + 2)
if (process.env.RECORD_NONO_FILE) {
  fs.writeFileSync(process.env.RECORD_NONO_FILE, JSON.stringify({ nonoFlags, targetCmd, targetArgs }, null, 2))
}
if (!nonoFlags.includes('--silent')) {
  console.log('BANNER_CORRUPTION_IF_NO_SILENT')
}
const child = spawn(targetCmd, targetArgs, { stdio: 'inherit', env: process.env })
child.on('close', (code, sig) => {
  if (sig) process.kill(process.pid, sig)
  process.exit(code ?? 1)
})
`,
    { mode: 0o755 }
  )

  const symlinkShim = path.join(symlinkBinDir, 'orca-nono-pi')
  fs.symlinkSync(shimPath, symlinkShim)

  return {
    root,
    xdg,
    configDir,
    profileDir,
    home,
    mainRepo,
    wtRepo,
    agentDir,
    skillsDir,
    extDir,
    extFile,
    promptFile,
    sessionsDir,
    sessionFile: path.join(sessionsDir, 'chat.jsonl'),
    bgDir,
    scratchDir,
    mockPi,
    recordingNono,
    symlinkShim
  }
}

function sendRpcRoundTrip(binary, args, { cwd, env }, requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
    const frames = []
    let stderr = ''
    let settled = false
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8')
    })
    rl.on('line', (line) => {
      if (!line.trim()) return
      try {
        frames.push(JSON.parse(line))
      } catch (err) {
        settled = true
        child.kill('SIGTERM')
        reject(new Error(`Non-JSON line on stdout: ${JSON.stringify(line)} (${err.message}); stderr=${stderr}`))
        return
      }
      const hasAllResponses = requests.every((r) => frames.some((f) => f.id === r.id))
      const expectsSettled = requests.some((r) => r.type === 'prompt')
      const hasSettled = !expectsSettled || frames.some((f) => f.type === 'agent_settled')
      if (!settled && hasAllResponses && hasSettled) {
        settled = true
        child.stdin.end()
      }
    })
    child.on('close', (code) => {
      resolve({ code, frames, stderr })
    })
    child.on('error', reject)
    for (const r of requests) {
      child.stdin.write(`${JSON.stringify(r)}\n`)
    }
  })
}

test('real nono v0.84.0: listProfiles, showProfile, and dry-run capability resolution for git worktree, RPC chat, and HOME probe', async (t) => {
  if (!fs.existsSync(REAL_NONO_BIN)) {
    t.skip(`Real nono binary not found at ${REAL_NONO_BIN}`)
    return
  }

  const f = makeEnvDirs()
  const env = { ...process.env, XDG_CONFIG_HOME: f.xdg, HOME: f.home, ORCA_NONO_CONFIG_DIR: f.configDir }

  // 1. listProfiles & showProfile against real nono v0.84.0.
  const listed = await listProfiles(REAL_NONO_BIN, env)
  assert.equal(listed.ok, true, listed.error || '')
  assert.ok(listed.profiles.some((p) => p.name === 'default' && p.source === 'built-in'))
  assert.ok(listed.profiles.some((p) => p.name === 'pi-pa' && p.source === 'user'))

  const shown = await showProfile(REAL_NONO_BIN, 'pi-pa', env)
  assert.equal(shown.ok, true, shown.error || '')
  assert.equal(shown.profile.name, 'pi-pa')
  assert.equal(shown.profile.workdirAccess, 'readwrite')

  // 2. Real git worktree + full Orca Chat RPC launch dry-run in both run (ro git) and wrap (rw git) modes.
  const state = createDefaultState()
  state.global.nonoBinary = REAL_NONO_BIN
  state.global.piBinary = f.mockPi
  state.global.profile = 'pi-pa'
  state.global.gitCommonDirAccess = 'read'
  writeState(state, env)

  const rpcArgs = [
    '--mode', 'rpc',
    '--append-system-prompt', f.promptFile,
    '--skill', f.skillsDir,
    '--extension', f.extFile,
    '--session', f.sessionFile
  ]
  const rpcPlan = buildLaunchPlan({
    piArgs: rpcArgs,
    cwd: f.wtRepo,
    env: {
      ...env,
      PI_CODING_AGENT_DIR: f.agentDir,
      ORCA_PI_BACKGROUND_WORK_DIR: f.bgDir,
      ORCA_CHAT_SCRATCH_DIR: f.scratchDir
    },
    state,
    homeDir: f.home,
    shimPath,
    ensureDirs: true
  })
  assert.equal(rpcPlan.kind, 'nono')

  const dryRunChat = await runDryRun(REAL_NONO_BIN, rpcPlan.args, { cwd: f.wtRepo, env })
  const combinedChat = `${dryRunChat.stdout}\n${dryRunChat.stderr}`
  // On kernels without Landlock, nono prints the full Capabilities plan and fails at Landlock ABI detection.
  assert.ok(dryRunChat.ok || dryRunChat.landlockUnavailable, `unexpected dry-run failure: ${combinedChat}`)
  assert.match(combinedChat, /Capabilities:/)
  assert.ok(combinedChat.includes(fs.realpathSync(f.wtRepo)), 'missing worktree cwd capability')
  assert.ok(combinedChat.includes(fs.realpathSync(path.join(f.mainRepo, '.git'))), 'missing git common-dir capability')
  assert.ok(combinedChat.includes(fs.realpathSync(f.agentDir)), 'missing PI_CODING_AGENT_DIR capability')
  assert.ok(combinedChat.includes(fs.realpathSync(f.skillsDir)), 'missing --skill capability')
  assert.ok(combinedChat.includes(fs.realpathSync(f.extDir)), 'missing --extension dir capability')
  assert.ok(combinedChat.includes(fs.realpathSync(f.bgDir)), 'missing background-work dir capability')

  // Wrap mode + rw git common-dir.
  state.global.executionMode = 'wrap'
  state.global.gitCommonDirAccess = 'write'
  const wrapPlan = buildLaunchPlan({
    piArgs: rpcArgs,
    cwd: f.wtRepo,
    env: { ...env, PI_CODING_AGENT_DIR: f.agentDir },
    state,
    homeDir: f.home,
    shimPath,
    ensureDirs: true
  })
  const dryRunWrap = await runDryRun(REAL_NONO_BIN, wrapPlan.args, { cwd: f.wtRepo, env })
  const combinedWrap = `${dryRunWrap.stdout}\n${dryRunWrap.stderr}`
  assert.ok(dryRunWrap.ok || dryRunWrap.landlockUnavailable, `unexpected wrap dry-run failure: ${combinedWrap}`)
  assert.match(combinedWrap, /Capabilities:/)

  // 3. $HOME model catalog probe redirects to isolated probe-cwd (never grants $HOME).
  state.global.executionMode = 'run'
  const probePlan = buildLaunchPlan({
    piArgs: ['--mode', 'rpc', '--no-tools', '--no-mcp', '--no-session'],
    cwd: f.home,
    env: { ...env, PI_CODING_AGENT_DIR: f.agentDir },
    state,
    homeDir: f.home,
    shimPath,
    ensureDirs: true
  })
  assert.notEqual(probePlan.spawnCwd, f.home)
  assert.equal(probePlan.allowCwd, true)
  const dryRunProbe = await runDryRun(REAL_NONO_BIN, probePlan.args, { cwd: probePlan.spawnCwd, env })
  const combinedProbe = `${dryRunProbe.stdout}\n${dryRunProbe.stderr}`
  assert.ok(dryRunProbe.ok || dryRunProbe.landlockUnavailable, `unexpected probe dry-run failure: ${combinedProbe}`)
  assert.match(combinedProbe, /Capabilities:/)
  assert.ok(combinedProbe.includes(fs.realpathSync(probePlan.spawnCwd)), 'missing isolated probe-cwd capability')
  assert.ok(combinedProbe.includes(fs.realpathSync(f.agentDir)))

  // 4. Fail-closed verification: launching via real nono on a Landlock-less host MUST exit non-zero and NEVER run mockPi!
  const failRes = await sendRpcRoundTrip(
    shimPath,
    ['--mode', 'rpc', '--no-session'],
    { cwd: f.wtRepo, env },
    [{ id: 1, type: 'get_state' }]
  )
  assert.notEqual(failRes.code, 0)
  assert.equal(failRes.frames.length, 0)
  assert.match(failRes.stderr, /Landlock not available/i)
})

test('E2E via symlinked shim: --version, JSONL-RPC model probe, chat turn, custom slash command, unsandboxed, and fail-closed', async () => {
  const f = makeEnvDirs()
  const recordFile = path.join(f.root, 'recorded.json')
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: f.xdg,
    HOME: f.home,
    ORCA_NONO_CONFIG_DIR: f.configDir,
    RECORD_NONO_FILE: recordFile
  }

  const state = createDefaultState()
  state.global.nonoBinary = f.recordingNono
  state.global.piBinary = f.mockPi
  state.global.profile = 'pi-pa'
  state.global.extraEnv = { MISE_YES: '1' }
  writeState(state, env)

  // 1. --version probe via symlinked shim.
  const ver = execFileSync(f.symlinkShim, ['--version'], { cwd: f.wtRepo, env, encoding: 'utf8' }).trim()
  assert.equal(ver, '1.5.1')

  // 2. Sessionless model catalog probe in $HOME.
  const probeRes = await sendRpcRoundTrip(
    f.symlinkShim,
    ['--mode', 'rpc', '--no-tools', '--no-mcp', '--no-session'],
    { cwd: f.home, env: { ...env, PI_CODING_AGENT_DIR: f.agentDir } },
    [
      { id: 'state-1', type: 'get_state' },
      { id: 'models-1', type: 'get_available_models' }
    ]
  )
  assert.equal(probeRes.code, 0, probeRes.stderr)
  const recordedProbe = JSON.parse(fs.readFileSync(recordFile, 'utf8'))
  assert.ok(recordedProbe.nonoFlags.includes('--allow-cwd'))
  assert.ok(recordedProbe.nonoFlags.includes('--silent'))
  assert.equal(probeRes.frames.find((x) => x.id === 'models-1')?.data?.models?.length, 2)

  // 3. Full Chat RPC round-trip (model selector, thinking level, custom slash command /review).
  const chatRes = await sendRpcRoundTrip(
    f.symlinkShim,
    [
      '--mode', 'rpc',
      '--append-system-prompt', f.promptFile,
      '--skill', f.skillsDir,
      '--extension', f.extFile,
      '--session', f.sessionFile
    ],
    {
      cwd: f.wtRepo,
      env: {
        ...env,
        PI_CODING_AGENT_DIR: f.agentDir,
        ORCA_PI_BACKGROUND_WORK_DIR: f.bgDir,
        ORCA_CHAT_SCRATCH_DIR: f.scratchDir
      }
    },
    [
      { id: 's1', type: 'get_state' },
      { id: 'm1', type: 'set_model', provider: 'anthropic', modelId: 'claude-sonnet-4-5' },
      { id: 't1', type: 'set_thinking_level', level: 'high' },
      { id: 'p1', type: 'prompt', message: '/review' }
    ]
  )
  assert.equal(chatRes.code, 0, chatRes.stderr)
  const stateFrame = chatRes.frames.find((x) => x.id === 's1')
  assert.equal(stateFrame.data.envMiseYes, '1')
  assert.equal(stateFrame.data.bgDirExists, true)
  assert.ok(chatRes.frames.some((x) => x.id === 'm1' && x.success))
  assert.ok(chatRes.frames.some((x) => x.id === 't1' && x.success))
  assert.ok(chatRes.frames.some((x) => x.type === 'message_end' && x.message?.text === 'echo:/review'))
  assert.ok(chatRes.frames.some((x) => x.type === 'agent_settled'))

  // Check bounded JSONL logs recorded the launches (without logging noisy --version).
  const logs = readLogs(env, 10)
  assert.equal(logs.length, 2)
  assert.equal(logs[0].mode, 'rpc-chat')
  assert.equal(logs[0].profile, 'pi-pa')
  assert.equal(logs[0].exitCode, 0)

  // 4. Explicit unsandboxed mode bypasses nono cleanly.
  fs.unlinkSync(recordFile)
  const unsandboxedRes = await sendRpcRoundTrip(
    f.symlinkShim,
    ['--mode', 'rpc'],
    { cwd: f.wtRepo, env: { ...env, ORCA_NONO_PROFILE: 'unsandboxed' } },
    [{ id: 'u1', type: 'get_state' }]
  )
  assert.equal(unsandboxedRes.code, 0)
  assert.equal(fs.existsSync(recordFile), false, 'nono must not be invoked in unsandboxed mode')

  // 5. Fail-closed when nono binary does not exist.
  state.global.nonoBinary = '/nonexistent/nono-bin'
  writeState(state, env)
  const failMissing = await sendRpcRoundTrip(
    f.symlinkShim,
    ['--mode', 'rpc'],
    { cwd: f.wtRepo, env },
    [{ id: 'f1', type: 'get_state' }]
  )
  assert.equal(failMissing.code, 1)
  assert.equal(failMissing.frames.length, 0)
  assert.match(failMissing.stderr, /Refusing to launch Pi unsandboxed/)
})

test('E2E worker integration with real nono v0.84.0', async (t) => {
  if (!fs.existsSync(REAL_NONO_BIN)) {
    t.skip(`Real nono binary not found at ${REAL_NONO_BIN}`)
    return
  }
  const f = makeEnvDirs()
  const prev = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    ORCA_NONO_CONFIG_DIR: process.env.ORCA_NONO_CONFIG_DIR
  }
  process.env.HOME = f.home
  process.env.XDG_CONFIG_HOME = f.xdg
  process.env.ORCA_NONO_CONFIG_DIR = f.configDir

  const handlers = new Map()
  const statusUpdates = []
  const orca = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ['workspace:read', 'agent:read', 'notifications:show', 'settings:own', 'storage:own'],
    log() {},
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    hooks: { on: () => ({ dispose() {} }) },
    panels: {
      handle(name, fn) {
        handlers.set(name, fn)
        return { dispose() {} }
      },
      post() {}
    },
    settings: {
      async get() {
        return {
          nonoBinary: REAL_NONO_BIN,
          piBinary: f.mockPi,
          defaultProfile: 'pi-pa',
          executionMode: 'run',
          gitCommonDirAccess: 'read'
        }
      },
      async set() {},
      onDidChange: () => ({ dispose() {} })
    },
    storage: {
      async get() { return null },
      async set() {},
      async delete() {},
      async keys() { return [] },
      onDidChange: () => ({ dispose() {} })
    },
    secrets: { async get() { return null }, async set() {}, async delete() {} },
    host: {
      has: () => true,
      async call(method, params) {
        if (method === 'workspace.list') {
          return {
            workspaces: [
              { id: 'wt-1', kind: 'worktree', name: 'wt-repo', path: f.wtRepo, branch: 'feat', hostId: 'local' }
            ],
            truncated: false
          }
        }
        if (method === 'workspace.readContext') {
          return { workspaceId: 'wt-1', branch: 'feat', displayName: 'wt-repo', terminals: [] }
        }
        if (method === 'agents.list') return { agents: [] }
        if (method === 'statusBar.update') {
          statusUpdates.push(params)
          return { ok: true }
        }
        if (method === 'notifications.show') return { delivered: true }
        return { ok: true }
      }
    }
  }

  try {
    await activate(orca)
    const snap = await handlers.get('getState')()
    assert.equal(snap.health.nono.found, true)
    assert.match(snap.health.nono.version, /0\.84\.0/)
    assert.ok(snap.profiles.some((p) => p.name === 'pi-pa' && p.source === 'user'))
    assert.equal(snap.effective.profile, 'pi-pa')

    const inspect = await handlers.get('inspectProfile')({ name: 'pi-pa' })
    assert.equal(inspect.ok, true)
    assert.equal(inspect.profile.workdirAccess, 'readwrite')

    const dry = await handlers.get('runDryRun')({})
    assert.ok(dry.ok || dry.landlockUnavailable)
    assert.match(`${dry.stdout}\n${dry.stderr}`, /Capabilities:/)

    const installed = await handlers.get('installSymlink')()
    assert.equal(installed.ok, true)
    assert.equal(installed.symlinkInstalled, true)

    await deactivate()
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})
