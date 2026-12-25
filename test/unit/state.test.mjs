import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  appendLog,
  clearLogs,
  createDefaultState,
  getConfigDir,
  getStatePath,
  normalizeWorkspacePath,
  readLogs,
  readState,
  readStateSafe,
  resolveEffectiveConfig,
  writeState
} from '../../lib/state.mjs'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'orca-nono-state-'))
}

test('getConfigDir respects ORCA_NONO_CONFIG_DIR and XDG_CONFIG_HOME', () => {
  assert.equal(
    getConfigDir({ ORCA_NONO_CONFIG_DIR: '/tmp/custom-cfg' }),
    path.resolve('/tmp/custom-cfg')
  )
  assert.equal(
    getConfigDir({ XDG_CONFIG_HOME: '/tmp/xdg', HOME: '/home/u' }),
    path.join('/tmp/xdg', 'orca-nono')
  )
  assert.equal(
    getConfigDir({ HOME: '/home/u' }),
    path.join('/home/u', '.config', 'orca-nono')
  )
})

test('writeState and readState round-trip atomically', () => {
  const dir = makeTmpDir()
  const env = { ORCA_NONO_CONFIG_DIR: dir }
  const initial = createDefaultState()
  initial.global.profile = 'pi-pa'
  initial.global.executionMode = 'wrap'
  initial.global.gitCommonDirAccess = 'write'
  initial.global.extraReadPaths = ['/opt/docs', '/opt/docs']
  initial.global.extraEnv = { MISE_YES: '1' }

  const wsPath = path.join(dir, 'repo')
  fs.mkdirSync(wsPath, { recursive: true })
  initial.workspaces[`${wsPath}/`] = {
    workspaceId: 'wt-1',
    name: 'Repo',
    profile: 'strict',
    extraWritePaths: ['/tmp/cache'],
    extraEnv: { FOO: 'bar' }
  }

  writeState(initial, env)
  assert.ok(fs.existsSync(getStatePath(env)))
  const loaded = readState(env)
  assert.equal(loaded.global.profile, 'pi-pa')
  assert.equal(loaded.global.executionMode, 'wrap')
  assert.equal(loaded.global.gitCommonDirAccess, 'write')
  assert.deepEqual(loaded.global.extraReadPaths, ['/opt/docs'])
  assert.equal(loaded.workspaces[normalizeWorkspacePath(wsPath)].profile, 'strict')
})

test('readStateSafe surfaces corrupt JSON cleanly', () => {
  const dir = makeTmpDir()
  const env = { ORCA_NONO_CONFIG_DIR: dir }
  fs.writeFileSync(getStatePath(env), '{not valid json', 'utf8')
  const res = readStateSafe(env)
  assert.ok(res.error)
  assert.equal(res.exists, true)
  assert.equal(res.state.global.profile, 'default')
})

test('resolveEffectiveConfig follows env -> workspace (id/prefix) -> global precedence', () => {
  const dir = makeTmpDir()
  const repoDir = path.join(dir, 'repo')
  const subDir = path.join(repoDir, 'packages', 'app')
  fs.mkdirSync(subDir, { recursive: true })

  const state = createDefaultState()
  state.global.profile = 'global-prof'
  state.global.extraReadPaths = ['/global/read']
  state.global.extraEnv = { A: '1', B: 'global' }
  state.workspaces[normalizeWorkspacePath(repoDir)] = {
    workspaceId: 'ws-repo',
    profile: 'ws-prof',
    executionMode: 'wrap',
    extraReadPaths: ['/ws/read', '/global/read'],
    extraEnv: { B: 'ws', C: '3' }
  }

  // Env override wins.
  const viaEnv = resolveEffectiveConfig(state, {
    cwd: subDir,
    env: { ORCA_NONO_PROFILE: 'env-prof' }
  })
  assert.equal(viaEnv.profile, 'env-prof')
  assert.equal(viaEnv.profileSource, 'env')
  assert.equal(viaEnv.executionMode, 'wrap')

  // Subdirectory prefix matches workspace override.
  const viaSubdir = resolveEffectiveConfig(state, { cwd: subDir, env: {} })
  assert.equal(viaSubdir.profile, 'ws-prof')
  assert.equal(viaSubdir.profileSource, 'workspace')
  assert.deepEqual(viaSubdir.extraReadPaths, ['/global/read', '/ws/read'])
  assert.deepEqual(viaSubdir.extraEnv, { A: '1', B: 'ws', C: '3' })

  // Workspace ID match works even from a different cwd.
  const viaId = resolveEffectiveConfig(state, {
    cwd: dir,
    workspaceId: 'ws-repo',
    env: {}
  })
  assert.equal(viaId.profile, 'ws-prof')
  assert.equal(viaId.profileSource, 'workspace')

  // Unmatched directory falls back to global.
  const other = path.join(dir, 'other')
  fs.mkdirSync(other, { recursive: true })
  const viaGlobal = resolveEffectiveConfig(state, { cwd: other, env: {} })
  assert.equal(viaGlobal.profile, 'global-prof')
  assert.equal(viaGlobal.profileSource, 'global')
  assert.equal(viaGlobal.executionMode, 'run')
})

test('appendLog bounds entries and readLogs returns newest first', () => {
  const dir = makeTmpDir()
  const env = { ORCA_NONO_CONFIG_DIR: dir }
  for (let i = 1; i <= 15; i++) {
    appendLog({ seq: i }, env, 10)
  }
  const entries = readLogs(env, 20)
  assert.equal(entries.length, 10)
  assert.equal(entries[0].seq, 15)
  assert.equal(entries[9].seq, 6)
  assert.equal(clearLogs(env), true)
  assert.deepEqual(readLogs(env), [])
})
