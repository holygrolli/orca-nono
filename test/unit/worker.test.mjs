import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { readState } from '../../lib/state.mjs'
import activate, { deactivate, isLocalWorkspaceRow } from '../../src/worker.ts'

function createMockOrca({
  workspaces = [],
  focused = null,
  agents = [],
  settings = {}
} = {}) {
  const commands = new Map()
  const events = new Map()
  const hooks = new Map()
  const handlers = new Map()
  const posted = []
  const statusUpdates = []
  const notifications = []
  const settingListeners = []
  const store = { ...settings }

  const orca = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ['workspace:read', 'agent:read', 'notifications:show', 'settings:own', 'storage:own'],
    log() {},
    commands: {
      register(id, fn) {
        commands.set(id, fn)
        return { dispose: () => commands.delete(id) }
      }
    },
    events: {
      on(name, fn) {
        events.set(name, fn)
        return { dispose: () => events.delete(name) }
      }
    },
    hooks: {
      on(name, fn) {
        hooks.set(name, fn)
        return { dispose: () => hooks.delete(name) }
      }
    },
    panels: {
      handle(name, fn) {
        handlers.set(name, fn)
        return { dispose: () => handlers.delete(name) }
      },
      post(event, payload) {
        posted.push({ event, payload })
      }
    },
    settings: {
      async get(key) {
        return key ? store[key] : { ...store }
      },
      async set(key, value) {
        store[key] = value
        for (const fn of settingListeners) await fn({ key })
      },
      onDidChange(fn) {
        settingListeners.push(fn)
        return { dispose: () => {} }
      }
    },
    storage: {
      async get() { return null },
      async set() {},
      async delete() {},
      async keys() { return [] },
      onDidChange() { return { dispose: () => {} } }
    },
    secrets: {
      async get() { return null },
      async set() {},
      async delete() {}
    },
    host: {
      has() { return true },
      async call(method, params) {
        if (method === 'workspace.list') return { workspaces, truncated: false }
        if (method === 'workspace.readContext') return focused
        if (method === 'agents.list') return { agents }
        if (method === 'statusBar.update') {
          statusUpdates.push(params)
          return { ok: true }
        }
        if (method === 'notifications.show') {
          notifications.push(params)
          return { delivered: true }
        }
        throw new Error(`Unexpected host call: ${method}`)
      }
    }
  }

  return { orca, commands, events, hooks, handlers, posted, statusUpdates, notifications, store }
}

function makeFakeBins(root) {
  const binDir = path.join(root, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  const nonoPath = path.join(binDir, 'nono')
  const piPath = path.join(binDir, 'pi')
  fs.writeFileSync(
    nonoPath,
    `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('nono 0.84.0'); process.exit(0) }
if (args[0] === 'profile' && args[1] === 'list') {
  console.log(JSON.stringify([
    { name: 'default', source: 'built-in', description: 'Default', extends: [] },
    { name: 'pi-pa', source: 'user', description: 'Pi sandbox', extends: ['default'] }
  ]))
  process.exit(0)
}
if (args[0] === 'profile' && args[1] === 'show') {
  console.log(JSON.stringify({ name: args[2], description: 'Mock profile', extends: ['default'], groups: { include: ['deny_credentials'] }, filesystem: { allow: [], read: [] }, network: { block: false }, workdir: { access: 'readwrite' } }))
  process.exit(0)
}
if (args.includes('--dry-run')) {
  console.log('Dry run OK: ' + args.join(' '))
  process.exit(0)
}
process.exit(0)
`,
    { mode: 0o755 }
  )
  fs.writeFileSync(piPath, '#!/usr/bin/env node\nconsole.log("1.5.1")\n', { mode: 0o755 })
  return { binDir, nonoPath, piPath }
}

test('isLocalWorkspaceRow excludes SSH, runtime, and WSL paths', () => {
  assert.equal(isLocalWorkspaceRow({ hostId: 'local', path: '/home/u/repo' }), true)
  assert.equal(isLocalWorkspaceRow({ hostId: null, path: '/home/u/repo' }), true)
  assert.equal(isLocalWorkspaceRow({ hostId: 'ssh:box', path: '/home/u/repo' }), false)
  assert.equal(isLocalWorkspaceRow({ hostId: 'runtime:wsl', path: '/home/u/repo' }), false)
  assert.equal(isLocalWorkspaceRow({ hostId: 'local', path: '\\\\wsl.localhost\\Ubuntu\\repo' }), false)
  assert.equal(isLocalWorkspaceRow({ hostId: 'local', path: '//wsl.localhost/Ubuntu/repo' }), false)
})

test('worker activates, hooks only local Pi launches, manages overrides, commands, and symlink', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-nono-worker-'))
  const wsPath = path.join(root, 'repo')
  const home = path.join(root, 'home')
  fs.mkdirSync(wsPath, { recursive: true })
  fs.mkdirSync(home, { recursive: true })
  const { nonoPath, piPath } = makeFakeBins(root)

  const prevEnv = {
    ORCA_NONO_CONFIG_DIR: process.env.ORCA_NONO_CONFIG_DIR,
    HOME: process.env.HOME
  }
  process.env.ORCA_NONO_CONFIG_DIR = path.join(root, 'cfg')
  process.env.HOME = home

  try {
    const workspaces = [
      { id: 'ws-local', kind: 'worktree', name: 'local-repo', path: wsPath, branch: 'main', hostId: 'local' },
      { id: 'ws-ssh', kind: 'worktree', name: 'ssh-repo', path: '/srv/repo', branch: 'main', hostId: 'ssh:prod' }
    ]
    const mock = createMockOrca({
      workspaces,
      focused: { workspaceId: 'ws-local', branch: 'main', displayName: 'local-repo', terminals: [] },
      agents: [{ terminalId: 't-1', title: 'Pi', agent: 'pi', state: 'working', stateStartedAt: Date.now() }],
      settings: { nonoBinary: nonoPath, piBinary: piPath, defaultProfile: 'default', executionMode: 'run', gitCommonDirAccess: 'read' }
    })

    await activate(mock.orca)

    // Initial statusBar update.
    assert.ok(mock.statusUpdates.length >= 1)
    assert.equal(mock.statusUpdates.at(-1).text, 'nono: default')

    // Hook behavior: local Pi gets workspace env without touching command.
    const hook = mock.hooks.get('agent.launch.before')
    let forwarded = null
    const next = (ev) => {
      forwarded = ev
      return { __continue: true }
    }
    await hook({ agent: 'pi', workspaceId: 'ws-local', workspaceKind: 'worktree', command: 'orca-nono-pi', env: { FOO: '1' } }, next)
    assert.equal(forwarded.command, 'orca-nono-pi')
    assert.equal(forwarded.env.ORCA_NONO_WORKSPACE_ID, 'ws-local')
    assert.equal(forwarded.env.ORCA_NONO_WORKSPACE_PATH, wsPath)
    assert.equal(forwarded.env.FOO, '1')

    // Hook behavior: non-Pi and SSH workspaces pass through untouched.
    forwarded = null
    await hook({ agent: 'claude', workspaceId: 'ws-local', workspaceKind: 'worktree', command: 'claude', env: {} }, next)
    assert.equal(forwarded, null)
    await hook({ agent: 'pi', workspaceId: 'ws-ssh', workspaceKind: 'worktree', command: 'pi', env: {} }, next)
    assert.equal(forwarded, null)

    // Panel RPC: getState & setWorkspaceProfile.
    const snap = await mock.handlers.get('getState')()
    assert.equal(snap.health.nono.found, true)
    assert.equal(snap.profiles.length, 2)
    assert.equal(snap.activePiAgents.length, 1)

    const updated = await mock.handlers.get('setWorkspaceProfile')({ profile: 'pi-pa' })
    assert.equal(updated.effective.profile, 'pi-pa')
    assert.equal(updated.effective.profileSource, 'workspace')
    assert.equal(mock.statusUpdates.at(-1).text, 'nono: pi-pa')
    assert.equal(mock.statusUpdates.at(-1).tone, 'accent')

    // Command: toggleUnsandboxed switches to unsandboxed and back.
    const toggleMsg = await mock.commands.get('nono.toggleUnsandboxed')()
    assert.match(toggleMsg, /UNSANDBOXED/)
    assert.match(toggleMsg, /next Pi session/)
    assert.equal(mock.statusUpdates.at(-1).text, 'nono: off')
    await mock.commands.get('nono.toggleUnsandboxed')()
    assert.equal(mock.statusUpdates.at(-1).text, 'nono: pi-pa')

    // Command: resetWorkspaceProfile clears override.
    await mock.commands.get('nono.resetWorkspaceProfile')()
    assert.equal(readState(process.env).workspaces[fs.realpathSync(wsPath)], undefined)

    // Panel RPC: inspectProfile & runDryRun.
    const inspected = await mock.handlers.get('inspectProfile')({ name: 'pi-pa' })
    assert.equal(inspected.ok, true)
    assert.equal(inspected.profile.name, 'pi-pa')
    const dry = await mock.handlers.get('runDryRun')({})
    assert.equal(dry.ok, true)
    assert.match(dry.stdout, /Dry run OK/)

    // Panel RPC: installSymlink & removeSymlink.
    const installed = await mock.handlers.get('installSymlink')()
    assert.equal(installed.ok, true)
    assert.equal(installed.symlinkInstalled, true)
    assert.ok(fs.lstatSync(installed.symlinkPath).isSymbolicLink())
    const removed = await mock.handlers.get('removeSymlink')()
    assert.equal(removed.ok, true)
    assert.equal(removed.symlinkInstalled, false)

    await deactivate()
  } finally {
    if (prevEnv.ORCA_NONO_CONFIG_DIR === undefined) delete process.env.ORCA_NONO_CONFIG_DIR
    else process.env.ORCA_NONO_CONFIG_DIR = prevEnv.ORCA_NONO_CONFIG_DIR
    if (prevEnv.HOME === undefined) delete process.env.HOME
    else process.env.HOME = prevEnv.HOME
  }
})
