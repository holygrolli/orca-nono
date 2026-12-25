import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  buildLaunchPlan,
  extractOrcaPiRuntimePaths,
  isHomeOrRoot,
  isRpcMode,
  isSessionlessProbe,
  isVersionProbe
} from '../../lib/shim-core.mjs'
import { createDefaultState } from '../../lib/state.mjs'

function fakeResolve(binary) {
  if (binary === 'missing') return { found: false, resolvedPath: null }
  if (binary === 'nono') return { found: true, resolvedPath: '/usr/local/bin/nono' }
  if (binary === 'pi') return { found: true, resolvedPath: '/usr/local/bin/pi' }
  return { found: false, resolvedPath: null }
}

function makeSandboxFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-nono-shim-'))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const mainGit = path.join(root, 'main-repo', '.git')
  const wtGit = path.join(mainGit, 'worktrees', 'feat')
  const agentDir = path.join(root, 'pi-agent')
  const skillsDir = path.join(root, 'skills')
  const extDir = path.join(root, 'orca-data', 'pi-native-chat')
  const extFile = path.join(extDir, 'orca-background-work.ts')
  const promptFile = path.join(root, 'orca-data', 'instructions.md')
  const sessionDir = path.join(root, 'sessions')
  const sessionFile = path.join(sessionDir, 'sess.jsonl')
  const bgDir = path.join(extDir, 'probes', '1234-abc')
  const scratchDir = path.join(root, 'scratch')
  for (const d of [home, project, mainGit, wtGit, agentDir, skillsDir, extDir, sessionDir]) {
    fs.mkdirSync(d, { recursive: true })
  }
  fs.writeFileSync(extFile, 'export default () => {}', 'utf8')
  fs.writeFileSync(promptFile, '# instructions', 'utf8')
  return {
    root,
    home,
    project,
    mainGit,
    wtGit,
    agentDir,
    skillsDir,
    extDir,
    extFile,
    promptFile,
    sessionDir,
    sessionFile,
    bgDir,
    scratchDir
  }
}

test('probe helpers detect version, rpc, sessionless, and home/root correctly', () => {
  assert.equal(isVersionProbe(['--version']), true)
  assert.equal(isVersionProbe(['-v']), true)
  assert.equal(isVersionProbe(['--mode', 'rpc']), false)
  assert.equal(isRpcMode(['--mode', 'rpc']), true)
  assert.equal(isRpcMode(['--mode=rpc', '--no-session']), true)
  assert.equal(isRpcMode(['--print', 'hi']), false)
  assert.equal(isSessionlessProbe(['--mode', 'rpc', '--no-session']), true)
  assert.equal(isSessionlessProbe(['--mode', 'rpc']), false)
  assert.equal(isHomeOrRoot('/home/alice', '/home/alice'), true)
  assert.equal(isHomeOrRoot('/', '/home/alice'), true)
  assert.equal(isHomeOrRoot('/home/alice/repo', '/home/alice'), false)
})

test('--version bypasses nono directly for speed', () => {
  const f = makeSandboxFixture()
  const state = createDefaultState()
  const plan = buildLaunchPlan({
    piArgs: ['--version'],
    cwd: f.project,
    env: {},
    state,
    homeDir: f.home,
    resolveExec: fakeResolve
  })
  assert.equal(plan.kind, 'direct')
  assert.equal(plan.mode, 'version-probe')
  assert.equal(plan.binary, '/usr/local/bin/pi')
  assert.deepEqual(plan.args, ['--version'])
})

test('sessionless model catalog probe in $HOME redirects to isolated probe-cwd and never grants $HOME', () => {
  const f = makeSandboxFixture()
  const cfgDir = path.join(f.root, 'cfg')
  const state = createDefaultState()
  state.global.profile = 'pi-pa'
  const plan = buildLaunchPlan({
    piArgs: ['--mode', 'rpc', '--no-tools', '--no-mcp', '--no-session'],
    cwd: f.home,
    env: { PI_CODING_AGENT_DIR: f.agentDir, ORCA_NONO_CONFIG_DIR: cfgDir },
    state,
    homeDir: f.home,
    resolveExec: fakeResolve,
    gitDetector: () => ({ gitDir: null, gitCommonDir: null })
  })
  assert.equal(plan.kind, 'nono')
  assert.equal(plan.mode, 'rpc-model-probe')
  assert.equal(plan.spawnCwd, path.join(cfgDir, 'probe-cwd'))
  assert.notEqual(plan.spawnCwd, f.home)
  assert.ok(fs.existsSync(plan.spawnCwd))
  assert.equal(plan.allowCwd, true)
  assert.ok(plan.args.includes('--allow-cwd'))
  assert.ok(plan.args.includes('--silent'))
  assert.ok(plan.args.includes('run'))
  assert.ok(plan.args.includes('pi-pa'))
  assert.ok(!plan.grants.some((g) => g.path === f.home))
  const allowIdx = plan.args.indexOf('--allow')
  assert.ok(allowIdx !== -1)
  assert.equal(plan.args[allowIdx + 1], f.agentDir)
})

test('full Orca Chat RPC launch preserves args, grants runtime dirs, pre-creates bg work dir, and handles git worktree', () => {
  const f = makeSandboxFixture()
  const state = createDefaultState()
  state.global.profile = 'pi-pa'
  state.global.gitCommonDirAccess = 'read'
  state.global.extraEnv = { MISE_YES: '1' }

  const piArgs = [
    '--mode',
    'rpc',
    '--append-system-prompt',
    f.promptFile,
    '--skill',
    f.skillsDir,
    '--extension',
    f.extFile,
    '--session',
    f.sessionFile
  ]
  const plan = buildLaunchPlan({
    piArgs,
    cwd: f.project,
    env: {
      PI_CODING_AGENT_DIR: f.agentDir,
      ORCA_PI_BACKGROUND_WORK_DIR: f.bgDir,
      ORCA_CHAT_SCRATCH_DIR: f.scratchDir
    },
    state,
    homeDir: f.home,
    resolveExec: fakeResolve,
    gitDetector: () => ({ gitDir: f.wtGit, gitCommonDir: f.mainGit })
  })
  assert.equal(plan.kind, 'nono')
  assert.equal(plan.mode, 'rpc-chat')
  assert.equal(plan.allowCwd, true)
  assert.equal(plan.env.MISE_YES, '1')
  assert.ok(fs.existsSync(f.bgDir), 'background work dir must be pre-created before nono')
  assert.ok(fs.existsSync(f.scratchDir), 'scratch dir must be pre-created before nono')

  const sep = plan.args.indexOf('--')
  assert.ok(sep > 0)
  const nonoPart = plan.args.slice(0, sep)
  const piPart = plan.args.slice(sep + 1)

  assert.deepEqual(piPart, ['/usr/local/bin/pi', ...piArgs])
  assert.ok(nonoPart.includes('--allow-cwd'))
  // Linked git common-dir should be read-only by default.
  assert.ok(nonoPart.some((v, i) => v === '--read' && nonoPart[i + 1] === f.mainGit))
  // Linked worktree gitDir should be read+write (--allow).
  assert.ok(nonoPart.some((v, i) => v === '--allow' && nonoPart[i + 1] === f.wtGit))
  // Skills read-only, extensions in pi-native-chat read-only, prompt read-file.
  assert.ok(nonoPart.some((v, i) => v === '--read' && nonoPart[i + 1] === f.skillsDir))
  assert.ok(nonoPart.some((v, i) => v === '--read' && nonoPart[i + 1] === f.extDir))
  assert.ok(nonoPart.some((v, i) => v === '--read-file' && nonoPart[i + 1] === f.promptFile))
  // Session parent, PI_CODING_AGENT_DIR, bgDir, scratchDir should all be --allow.
  for (const rwDir of [f.sessionDir, f.agentDir, f.bgDir, f.scratchDir]) {
    assert.ok(nonoPart.some((v, i) => v === '--allow' && nonoPart[i + 1] === rwDir), `missing --allow ${rwDir}`)
  }
})

test('gitCommonDirAccess=write upgrades git common-dir to --allow and wrap mode selects wrap', () => {
  const f = makeSandboxFixture()
  const state = createDefaultState()
  state.global.executionMode = 'wrap'
  state.global.gitCommonDirAccess = 'write'
  const plan = buildLaunchPlan({
    piArgs: [],
    cwd: f.project,
    env: {},
    state,
    homeDir: f.home,
    resolveExec: fakeResolve,
    gitDetector: () => ({ gitDir: f.wtGit, gitCommonDir: f.mainGit })
  })
  assert.equal(plan.kind, 'nono')
  assert.equal(plan.mode, 'terminal')
  assert.equal(plan.executionMode, 'wrap')
  assert.equal(plan.args[1], 'wrap')
  assert.ok(plan.args.some((v, i) => v === '--allow' && plan.args[i + 1] === f.mainGit))
})

test('explicit unsandboxed profile launches pi directly without nono', () => {
  const f = makeSandboxFixture()
  const state = createDefaultState()
  state.global.profile = 'unsandboxed'
  const plan = buildLaunchPlan({
    piArgs: ['--mode', 'rpc'],
    cwd: f.project,
    env: {},
    state,
    homeDir: f.home,
    resolveExec: fakeResolve
  })
  assert.equal(plan.kind, 'direct')
  assert.equal(plan.mode, 'rpc-unsandboxed')
  assert.equal(plan.binary, '/usr/local/bin/pi')
})

test('fails closed when nono binary is missing or state.json is corrupt', () => {
  const f = makeSandboxFixture()
  const state = createDefaultState()
  state.global.nonoBinary = 'missing'
  const missingPlan = buildLaunchPlan({
    piArgs: ['--mode', 'rpc'],
    cwd: f.project,
    env: {},
    state,
    homeDir: f.home,
    resolveExec: fakeResolve
  })
  assert.equal(missingPlan.kind, 'fail')

  const corruptPlan = buildLaunchPlan({
    piArgs: ['--mode', 'rpc'],
    cwd: f.project,
    env: {},
    state: createDefaultState(),
    stateError: 'Failed to parse state.json',
    homeDir: f.home,
    resolveExec: fakeResolve
  })
  assert.equal(corruptPlan.kind, 'fail')
})

test('extractOrcaPiRuntimePaths never grants broad system or home directories', () => {
  const f = makeSandboxFixture()
  const grants = extractOrcaPiRuntimePaths(
    ['--skill', f.home, '--skill', '/tmp', '--extension', '/etc/hosts'],
    { PI_CODING_AGENT_DIR: f.home },
    { cwd: f.project, homeDir: f.home, ensureDirs: false }
  )
  assert.ok(!grants.some((g) => g.path === f.home && g.kind === 'dir'))
  assert.ok(!grants.some((g) => g.path === '/tmp' && g.kind === 'dir'))
})
