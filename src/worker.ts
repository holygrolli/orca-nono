import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  getBinaryVersion,
  listProfiles,
  runDryRun,
  showProfile
} from '../lib/nono-cli.mjs'
import { buildLaunchPlan, formatCommandLine } from '../lib/shim-core.mjs'
import {
  UNSANDBOXED_PROFILE,
  clearLogs,
  getStatePath,
  normalizeWorkspacePath,
  readLogs,
  readStateSafe,
  resolveEffectiveConfig,
  writeState
} from '../lib/state.mjs'
import type {
  ExecutionMode,
  GitCommonDirAccess,
  OrcaNonoState,
  ProfileSummary,
  WorkspaceOverride
} from '../lib/types'
import type {
  ActivePiAgentInfo,
  BinaryHealth,
  DryRunResult,
  FocusedWorkspaceInfo,
  OptionsPatch,
  PluginSnapshot,
  ProfileInspectResult,
  SymlinkResult
} from './contracts'

type WorkspaceRow = {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  projectId?: string | null
  path: string
  branch: string | null
  hostId: string | null
}

const STATUS_BAR_ID = 'active-profile'
const WSL_PREFIX_RE = /^(?:\\\\wsl\.localhost\\|\\\\wsl\$\\|\/\/wsl\.localhost\/)/i

const defaultShimPath = fileURLToPath(new URL('../bin/orca-nono-pi', import.meta.url))
const defaultSymlinkPath = path.join(os.homedir(), '.local', 'bin', 'orca-nono-pi')

let activeDisposables: Disposable[] = []

export function isLocalWorkspaceRow(ws: { hostId: string | null; path: string } | null | undefined): boolean {
  if (!ws || !ws.path) return false
  if (ws.hostId !== 'local' && ws.hostId !== null) return false
  if (WSL_PREFIX_RE.test(ws.path)) return false
  return true
}

function truncateText(text: string, maxLen = 64): string {
  if (text.length <= maxLen) return text
  return `${text.slice(0, maxLen - 1)}…`
}

function readSymlinkStatus(symlinkPath: string, shimPath: string): {
  installed: boolean
  target: string | null
} {
  try {
    const stat = fs.lstatSync(symlinkPath)
    if (!stat.isSymbolicLink()) {
      return { installed: false, target: null }
    }
    const rawTarget = fs.readlinkSync(symlinkPath)
    const resolvedTarget = path.resolve(path.dirname(symlinkPath), rawTarget)
    let matches = resolvedTarget === path.resolve(shimPath)
    if (!matches) {
      try {
        matches = fs.realpathSync(resolvedTarget) === fs.realpathSync(shimPath)
      } catch {
        matches = false
      }
    }
    return { installed: matches, target: resolvedTarget }
  } catch {
    return { installed: false, target: null }
  }
}

function isPiAgent(agent: { agent?: string | null; title?: string | null }): boolean {
  if (agent.agent && agent.agent.toLowerCase() === 'pi') return true
  return false
}

function sanitizeStringArrayInput(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function sanitizeEnvInput(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = k.trim()
    if (!key || typeof v !== 'string') continue
    out[key] = v
  }
  return out
}

function cleanEmptyWorkspaceOverride(ws: WorkspaceOverride): boolean {
  const hasProfile = Boolean(ws.profile)
  const hasMode = Boolean(ws.executionMode)
  const hasGit = Boolean(ws.gitCommonDirAccess)
  const hasRead = Array.isArray(ws.extraReadPaths) && ws.extraReadPaths.length > 0
  const hasWrite = Array.isArray(ws.extraWritePaths) && ws.extraWritePaths.length > 0
  const hasArgs = Array.isArray(ws.extraArgs) && ws.extraArgs.length > 0
  const hasEnv = Boolean(ws.extraEnv && Object.keys(ws.extraEnv).length > 0)
  return !(hasProfile || hasMode || hasGit || hasRead || hasWrite || hasArgs || hasEnv)
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const env = process.env
  const shimPath = defaultShimPath
  const symlinkPath = path.join(env.HOME || os.homedir(), '.local', 'bin', 'orca-nono-pi') || defaultSymlinkPath
  const disposables: Disposable[] = []
  activeDisposables = disposables

  let workspacesCache: WorkspaceRow[] = []
  let focusedWorkspace: FocusedWorkspaceInfo | null = null
  let activePiAgents: ActivePiAgentInfo[] = []
  let profilesCache: ProfileSummary[] = []
  let profilesError: string | null = null
  let lastNonUnsandboxedProfile = new Map<string, string>()

  const safeCall = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn()
    } catch (err) {
      orca.log(`host call failed: ${err instanceof Error ? err.message : String(err)}`)
      return fallback
    }
  }

  const syncSettingsToState = async (): Promise<OrcaNonoState> => {
    const { state } = readStateSafe(env)
    let changed = false
    if (orca.grantedCapabilities.includes('settings:own')) {
      const settings = await safeCall(() => orca.settings.get(), {} as Record<string, unknown>)
      if (typeof settings.nonoBinary === 'string' && settings.nonoBinary.trim() && settings.nonoBinary.trim() !== state.global.nonoBinary) {
        state.global.nonoBinary = settings.nonoBinary.trim()
        changed = true
      }
      if (typeof settings.piBinary === 'string' && settings.piBinary.trim() && settings.piBinary.trim() !== state.global.piBinary) {
        state.global.piBinary = settings.piBinary.trim()
        changed = true
      }
      if (typeof settings.defaultProfile === 'string' && settings.defaultProfile.trim() && settings.defaultProfile.trim() !== state.global.profile) {
        state.global.profile = settings.defaultProfile.trim()
        changed = true
      }
      if ((settings.executionMode === 'run' || settings.executionMode === 'wrap') && settings.executionMode !== state.global.executionMode) {
        state.global.executionMode = settings.executionMode
        changed = true
      }
      if ((settings.gitCommonDirAccess === 'read' || settings.gitCommonDirAccess === 'write') && settings.gitCommonDirAccess !== state.global.gitCommonDirAccess) {
        state.global.gitCommonDirAccess = settings.gitCommonDirAccess
        changed = true
      }
    }
    return changed ? writeState(state, env) : state
  }

  const refreshWorkspaces = async (): Promise<void> => {
    if (!orca.grantedCapabilities.includes('workspace:read')) return
    const listRes = await safeCall(
      () => orca.host.call('workspace.list', { includeStatus: false }),
      { workspaces: [] as WorkspaceRow[], truncated: false }
    )
    workspacesCache = listRes.workspaces || []

    const ctx = await safeCall(() => orca.host.call('workspace.readContext'), null)
    if (!ctx) {
      focusedWorkspace = null
      return
    }
    const matched =
      (ctx.workspaceId
        ? workspacesCache.find((ws) => ws.id === ctx.workspaceId)
        : undefined) ?? null
    focusedWorkspace = {
      id: matched?.id ?? ctx.workspaceId ?? null,
      name: matched?.name ?? ctx.displayName,
      path: matched?.path ?? null,
      branch: matched?.branch ?? ctx.branch ?? null,
      hostId: matched?.hostId ?? null,
      isLocal: matched ? isLocalWorkspaceRow(matched) : false
    }
  }

  const refreshAgents = async (): Promise<void> => {
    if (!orca.grantedCapabilities.includes('agent:read')) return
    const res = await safeCall(
      () =>
        focusedWorkspace?.id
          ? orca.host.call('agents.list', { workspaceId: focusedWorkspace.id })
          : orca.host.call('agents.list'),
      { agents: [] }
    )
    activePiAgents = (res.agents || [])
      .filter((a) => isPiAgent(a))
      .map((a) => ({
        terminalId: a.terminalId ?? null,
        title: a.title ?? null,
        state: a.state,
        sessionId: a.sessionId ?? null
      }))
  }

  const refreshHealthAndProfiles = async (): Promise<{ nono: BinaryHealth; pi: BinaryHealth }> => {
    const { state } = readStateSafe(env)
    const [nono, pi] = await Promise.all([
      getBinaryVersion(state.global.nonoBinary, env),
      getBinaryVersion(state.global.piBinary, env)
    ])
    if (nono.found) {
      const listed = await listProfiles(state.global.nonoBinary, env)
      profilesCache = listed.profiles
      profilesError = listed.error
    } else {
      profilesCache = []
      profilesError = nono.error
    }
    return { nono, pi }
  }

  const updateStatusBar = async (health?: { nono: BinaryHealth; pi: BinaryHealth }): Promise<void> => {
    const { state } = readStateSafe(env)
    const nonoHealth = health?.nono ?? (await getBinaryVersion(state.global.nonoBinary, env))
    const effective = resolveEffectiveConfig(state, {
      cwd: focusedWorkspace?.path ?? undefined,
      workspaceId: focusedWorkspace?.id ?? undefined,
      env
    })

    let text = 'nono: default'
    let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'
    let tooltip = 'Nono Sandbox for Pi'

    if (focusedWorkspace && !focusedWorkspace.isLocal) {
      text = 'nono: remote'
      tone = 'neutral'
      tooltip = `Workspace '${focusedWorkspace.name}' is remote/WSL; nono sandbox passes through unchanged.`
    } else if (!nonoHealth.found) {
      text = 'nono: missing'
      tone = 'danger'
      tooltip = `nono binary '${state.global.nonoBinary}' not found. Open Nono Sandbox panel to configure.`
    } else if (effective.profile === UNSANDBOXED_PROFILE) {
      text = 'nono: off'
      tone = 'warning'
      tooltip = `Pi is UNSANDBOXED (${effective.profileSource})${focusedWorkspace ? ` in ${focusedWorkspace.name}` : ''}. Click to cycle profile.`
    } else {
      const isOverride = effective.profileSource === 'workspace'
      text = truncateText(`nono: ${effective.profile}`, 64)
      tone = isOverride ? 'accent' : 'success'
      const srcLabel = isOverride
        ? 'workspace override'
        : effective.profileSource === 'env'
          ? 'ORCA_NONO_PROFILE'
          : 'global default'
      tooltip = truncateText(
        `${focusedWorkspace ? `${focusedWorkspace.name}: ` : ''}${effective.profile} (${srcLabel}, ${effective.executionMode})`,
        256
      )
    }

    await safeCall(
      () =>
        orca.host.call('statusBar.update', {
          id: STATUS_BAR_ID,
          text,
          tone,
          tooltip,
          icon: effective.profile === UNSANDBOXED_PROFILE || !nonoHealth.found ? 'warning' : 'layers'
        }),
      { ok: true as const }
    )
  }

  const buildSnapshot = async (): Promise<PluginSnapshot> => {
    await refreshWorkspaces()
    await refreshAgents()
    const { state, error: stateError } = readStateSafe(env)
    const health = await refreshHealthAndProfiles()
    const effective = resolveEffectiveConfig(state, {
      cwd: focusedWorkspace?.path ?? undefined,
      workspaceId: focusedWorkspace?.id ?? undefined,
      env
    })
    const symlink = readSymlinkStatus(symlinkPath, shimPath)
    await updateStatusBar(health)
    return {
      health: {
        nono: health.nono,
        pi: health.pi,
        platform: process.platform,
        stateError
      },
      profiles: profilesCache,
      profilesError,
      state,
      focusedWorkspace,
      effective,
      activePiAgents,
      shimPath,
      symlinkPath,
      symlinkInstalled: symlink.installed,
      symlinkTarget: symlink.target,
      logs: readLogs(env, 40),
      configPath: getStatePath(env)
    }
  }

  const broadcastState = async (): Promise<PluginSnapshot> => {
    const snapshot = await buildSnapshot()
    try {
      orca.panels.post('stateChanged', snapshot as unknown as JsonValue)
    } catch {
      // No open panel or payload issue.
    }
    return snapshot
  }

  const notify = async (title: string, body: string): Promise<void> => {
    if (!orca.grantedCapabilities.includes('notifications:show')) return
    await safeCall(
      () => orca.host.call('notifications.show', { title, body }),
      { delivered: false }
    )
  }

  const requireLocalFocusedWorkspacePath = (): string => {
    if (!focusedWorkspace?.path || !focusedWorkspace.isLocal) {
      const err = new Error('Focus a local macOS/Linux workspace to apply a workspace override.') as Error & { code: string }
      err.code = 'invalid_params'
      throw err
    }
    return normalizeWorkspacePath(focusedWorkspace.path)
  }

  const applyWorkspacePatch = (wsPath: string, updater: (ws: WorkspaceOverride) => void): OrcaNonoState => {
    const { state } = readStateSafe(env)
    const key = normalizeWorkspacePath(wsPath)
    const current: WorkspaceOverride = { ...(state.workspaces[key] || {}) }
    if (focusedWorkspace?.path && normalizeWorkspacePath(focusedWorkspace.path) === key) {
      if (focusedWorkspace.id) current.workspaceId = focusedWorkspace.id
      if (focusedWorkspace.name) current.name = focusedWorkspace.name
    }
    updater(current)
    if (cleanEmptyWorkspaceOverride(current)) {
      delete state.workspaces[key]
    } else {
      state.workspaces[key] = current
    }
    return writeState(state, env)
  }

  const executeDryRun = async (customCwd?: string, customProfile?: string): Promise<DryRunResult> => {
    const { state } = readStateSafe(env)
    const cwd = customCwd?.trim() || focusedWorkspace?.path || env.HOME || os.homedir()
    const planEnv: Record<string, string | undefined> = { ...env }
    if (customProfile?.trim()) {
      planEnv.ORCA_NONO_PROFILE = customProfile.trim()
    } else if (focusedWorkspace?.id) {
      planEnv.ORCA_NONO_WORKSPACE_ID = focusedWorkspace.id
    }
    const plan = buildLaunchPlan({
      piArgs: ['--mode', 'rpc'],
      cwd,
      env: planEnv,
      state,
      shimPath,
      ensureDirs: false
    })
    if (plan.kind === 'fail') {
      return {
        ok: false,
        exitCode: 1,
        landlockUnavailable: false,
        commandLine: '',
        command: [],
        stdout: '',
        stderr: plan.reason,
        mode: plan.mode,
        profile: plan.profile,
        executionMode: plan.executionMode
      }
    }
    if (plan.kind === 'direct') {
      return {
        ok: true,
        exitCode: 0,
        landlockUnavailable: false,
        commandLine: formatCommandLine(plan.binary, plan.args),
        command: [plan.binary, ...plan.args],
        stdout: `Profile '${plan.profile}' runs Pi directly (unsandboxed).`,
        stderr: '',
        mode: plan.mode,
        profile: plan.profile,
        executionMode: plan.executionMode
      }
    }
    const res = await runDryRun(plan.binary, plan.args, { cwd: plan.spawnCwd || cwd, env: plan.env as NodeJS.ProcessEnv })
    return {
      ok: res.ok,
      exitCode: res.exitCode,
      landlockUnavailable: res.landlockUnavailable,
      commandLine: formatCommandLine(res.command[0], res.command.slice(1)),
      command: res.command,
      stdout: res.stdout,
      stderr: res.stderr,
      mode: plan.mode,
      profile: plan.profile,
      executionMode: plan.executionMode
    }
  }

  // Register agent.launch.before hook: inject workspace identity env ONLY (never double-wrap).
  disposables.push(
    orca.hooks.on('agent.launch.before', async (event, next) => {
      if (event.agent !== 'pi') {
        return
      }
      if (!event.workspaceId) {
        return
      }
      let ws = workspacesCache.find((row) => row.id === event.workspaceId)
      if (!ws && orca.grantedCapabilities.includes('workspace:read')) {
        const listed = await safeCall(
          () => orca.host.call('workspace.list'),
          { workspaces: [] as WorkspaceRow[], truncated: false }
        )
        workspacesCache = listed.workspaces || []
        ws = workspacesCache.find((row) => row.id === event.workspaceId)
      }
      if (!ws || !isLocalWorkspaceRow(ws)) {
        return
      }
      return next({
        ...event,
        env: {
          ...event.env,
          ORCA_NONO_WORKSPACE_ID: ws.id,
          ORCA_NONO_WORKSPACE_PATH: ws.path
        }
      })
    })
  )

  // Track workspace and agent status changes.
  disposables.push(
    orca.events.on('workspace.changed', async () => {
      await broadcastState()
    })
  )
  disposables.push(
    orca.events.on('agent.status.changed', async () => {
      await refreshAgents()
      try {
        orca.panels.post('stateChanged', (await buildSnapshot()) as unknown as JsonValue)
      } catch {
        // Ignore when panel is closed.
      }
    })
  )

  // Keep state.json in sync with Orca plugin Settings.
  if (orca.grantedCapabilities.includes('settings:own')) {
    disposables.push(
      orca.settings.onDidChange(async () => {
        await syncSettingsToState()
        await broadcastState()
      })
    )
  }

  // Commands.
  disposables.push(
    orca.commands.register('nono.cycleProfile', async () => {
      await refreshWorkspaces()
      await refreshAgents()
      await refreshHealthAndProfiles()
      const validNames = profilesCache.filter((p) => !p.error).map((p) => p.name)
      const options = [...validNames, UNSANDBOXED_PROFILE]
      if (options.length === 0) {
        return 'No nono profiles found.'
      }
      const { state } = readStateSafe(env)
      const effective = resolveEffectiveConfig(state, {
        cwd: focusedWorkspace?.path ?? undefined,
        workspaceId: focusedWorkspace?.id ?? undefined,
        env
      })
      const idx = options.indexOf(effective.profile)
      const nextProfile = options[(idx + 1) % options.length]
      if (focusedWorkspace?.path && focusedWorkspace.isLocal) {
        applyWorkspacePatch(focusedWorkspace.path, (ws) => {
          ws.profile = nextProfile
        })
      } else {
        state.global.profile = nextProfile
        writeState(state, env)
        if (orca.grantedCapabilities.includes('settings:own')) {
          await safeCall(() => orca.settings.set('defaultProfile', nextProfile), undefined)
        }
      }
      await broadcastState()
      const suffix = activePiAgents.length > 0 ? ' (applies on next Pi session)' : ''
      const scope = focusedWorkspace?.isLocal ? focusedWorkspace.name : 'Global default'
      const msg = `${scope}: switched to ${nextProfile}${suffix}`
      await notify('Nono Sandbox', msg)
      return msg
    })
  )

  disposables.push(
    orca.commands.register('nono.toggleUnsandboxed', async () => {
      await refreshWorkspaces()
      await refreshAgents()
      const wsPath = requireLocalFocusedWorkspacePath()
      const { state } = readStateSafe(env)
      const effective = resolveEffectiveConfig(state, {
        cwd: wsPath,
        workspaceId: focusedWorkspace?.id ?? undefined,
        env
      })
      let nextProfile: string
      if (effective.profile === UNSANDBOXED_PROFILE) {
        nextProfile = lastNonUnsandboxedProfile.get(wsPath) || state.global.profile || 'default'
        if (nextProfile === UNSANDBOXED_PROFILE) nextProfile = 'default'
      } else {
        lastNonUnsandboxedProfile.set(wsPath, effective.profile)
        nextProfile = UNSANDBOXED_PROFILE
      }
      applyWorkspacePatch(wsPath, (ws) => {
        ws.profile = nextProfile
      })
      await broadcastState()
      const suffix = activePiAgents.length > 0 ? ' (applies on next Pi session)' : ''
      const msg = `${focusedWorkspace?.name ?? wsPath}: ${nextProfile === UNSANDBOXED_PROFILE ? 'UNSANDBOXED' : nextProfile}${suffix}`
      await notify('Nono Sandbox', msg)
      return msg
    })
  )

  disposables.push(
    orca.commands.register('nono.resetWorkspaceProfile', async () => {
      await refreshWorkspaces()
      const wsPath = requireLocalFocusedWorkspacePath()
      applyWorkspacePatch(wsPath, (ws) => {
        delete ws.profile
      })
      await broadcastState()
      const msg = `${focusedWorkspace?.name ?? wsPath}: reset to global default`
      await notify('Nono Sandbox', msg)
      return msg
    })
  )

  disposables.push(
    orca.commands.register('nono.runDryRun', async () => {
      await refreshWorkspaces()
      const res = await executeDryRun()
      const summary = [
        `Profile: ${res.profile} (${res.executionMode})`,
        `Command: ${res.commandLine}`,
        res.ok
          ? 'Result: OK'
          : res.landlockUnavailable
            ? 'Result: Capability plan generated (kernel lacks Landlock)'
            : `Result: Exit ${res.exitCode}`,
        res.stdout.trim(),
        res.stderr.trim()
      ]
        .filter(Boolean)
        .join('\n')
      return summary
    })
  )

  // Panel RPC handlers.
  disposables.push(orca.panels.handle('getState', async () => buildSnapshot()))

  disposables.push(
    orca.panels.handle('setGlobalProfile', async (input) => {
      const profile = (input as { profile?: unknown } | undefined)?.profile
      if (typeof profile !== 'string' || !profile.trim()) {
        const err = new Error('profile must be a non-empty string') as Error & { code: string }
        err.code = 'invalid_params'
        throw err
      }
      const next = profile.trim()
      const { state } = readStateSafe(env)
      state.global.profile = next
      writeState(state, env)
      if (orca.grantedCapabilities.includes('settings:own')) {
        await safeCall(() => orca.settings.set('defaultProfile', next), undefined)
      }
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('setWorkspaceProfile', async (input) => {
      await refreshWorkspaces()
      const payload = (input || {}) as { profile?: unknown; workspacePath?: unknown }
      const profile = typeof payload.profile === 'string' ? payload.profile.trim() : ''
      if (!profile) {
        const err = new Error('profile must be a non-empty string') as Error & { code: string }
        err.code = 'invalid_params'
        throw err
      }
      const wsPath =
        typeof payload.workspacePath === 'string' && payload.workspacePath.trim()
          ? normalizeWorkspacePath(payload.workspacePath)
          : requireLocalFocusedWorkspacePath()
      if (profile !== UNSANDBOXED_PROFILE) {
        lastNonUnsandboxedProfile.set(wsPath, profile)
      }
      applyWorkspacePatch(wsPath, (ws) => {
        ws.profile = profile
      })
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('clearWorkspaceProfile', async (input) => {
      await refreshWorkspaces()
      const payload = (input || {}) as { workspacePath?: unknown }
      const wsPath =
        typeof payload.workspacePath === 'string' && payload.workspacePath.trim()
          ? normalizeWorkspacePath(payload.workspacePath)
          : requireLocalFocusedWorkspacePath()
      applyWorkspacePatch(wsPath, (ws) => {
        delete ws.profile
      })
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('updateGlobalOptions', async (input) => {
      const patch = (input || {}) as OptionsPatch & { nonoBinary?: string; piBinary?: string }
      const { state } = readStateSafe(env)
      if (typeof patch.nonoBinary === 'string' && patch.nonoBinary.trim()) {
        state.global.nonoBinary = patch.nonoBinary.trim()
      }
      if (typeof patch.piBinary === 'string' && patch.piBinary.trim()) {
        state.global.piBinary = patch.piBinary.trim()
      }
      if (patch.executionMode === 'run' || patch.executionMode === 'wrap') {
        state.global.executionMode = patch.executionMode
      }
      if (patch.gitCommonDirAccess === 'read' || patch.gitCommonDirAccess === 'write') {
        state.global.gitCommonDirAccess = patch.gitCommonDirAccess
      }
      if (Array.isArray(patch.extraReadPaths)) {
        state.global.extraReadPaths = sanitizeStringArrayInput(patch.extraReadPaths)
      }
      if (Array.isArray(patch.extraWritePaths)) {
        state.global.extraWritePaths = sanitizeStringArrayInput(patch.extraWritePaths)
      }
      if (Array.isArray(patch.extraArgs)) {
        state.global.extraArgs = sanitizeStringArrayInput(patch.extraArgs)
      }
      if (patch.extraEnv && typeof patch.extraEnv === 'object') {
        state.global.extraEnv = sanitizeEnvInput(patch.extraEnv)
      }
      writeState(state, env)
      if (orca.grantedCapabilities.includes('settings:own')) {
        if (patch.executionMode === 'run' || patch.executionMode === 'wrap') {
          await safeCall(() => orca.settings.set('executionMode', patch.executionMode as ExecutionMode), undefined)
        }
        if (patch.gitCommonDirAccess === 'read' || patch.gitCommonDirAccess === 'write') {
          await safeCall(
            () => orca.settings.set('gitCommonDirAccess', patch.gitCommonDirAccess as GitCommonDirAccess),
            undefined
          )
        }
        if (typeof patch.nonoBinary === 'string' && patch.nonoBinary.trim()) {
          await safeCall(() => orca.settings.set('nonoBinary', patch.nonoBinary!.trim()), undefined)
        }
        if (typeof patch.piBinary === 'string' && patch.piBinary.trim()) {
          await safeCall(() => orca.settings.set('piBinary', patch.piBinary!.trim()), undefined)
        }
      }
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('updateWorkspaceOptions', async (input) => {
      await refreshWorkspaces()
      const payload = (input || {}) as OptionsPatch & { workspacePath?: string }
      const wsPath =
        typeof payload.workspacePath === 'string' && payload.workspacePath.trim()
          ? normalizeWorkspacePath(payload.workspacePath)
          : requireLocalFocusedWorkspacePath()
      applyWorkspacePatch(wsPath, (ws) => {
        if (payload.executionMode === null) delete ws.executionMode
        else if (payload.executionMode === 'run' || payload.executionMode === 'wrap') {
          ws.executionMode = payload.executionMode
        }
        if (payload.gitCommonDirAccess === null) delete ws.gitCommonDirAccess
        else if (payload.gitCommonDirAccess === 'read' || payload.gitCommonDirAccess === 'write') {
          ws.gitCommonDirAccess = payload.gitCommonDirAccess
        }
        if (payload.extraReadPaths === null) delete ws.extraReadPaths
        else if (Array.isArray(payload.extraReadPaths)) {
          ws.extraReadPaths = sanitizeStringArrayInput(payload.extraReadPaths)
        }
        if (payload.extraWritePaths === null) delete ws.extraWritePaths
        else if (Array.isArray(payload.extraWritePaths)) {
          ws.extraWritePaths = sanitizeStringArrayInput(payload.extraWritePaths)
        }
        if (payload.extraArgs === null) delete ws.extraArgs
        else if (Array.isArray(payload.extraArgs)) {
          ws.extraArgs = sanitizeStringArrayInput(payload.extraArgs)
        }
        if (payload.extraEnv === null) delete ws.extraEnv
        else if (payload.extraEnv && typeof payload.extraEnv === 'object') {
          ws.extraEnv = sanitizeEnvInput(payload.extraEnv)
        }
      })
      return broadcastState()
    })
  )

  disposables.push(
    orca.panels.handle('inspectProfile', async (input): Promise<ProfileInspectResult> => {
      const name = (input as { name?: unknown } | undefined)?.name
      if (typeof name !== 'string' || !name.trim()) {
        return { ok: false, profile: null, error: 'Profile name is required' }
      }
      if (name.trim() === UNSANDBOXED_PROFILE) {
        return {
          ok: true,
          profile: {
            name: UNSANDBOXED_PROFILE,
            description: 'Explicit bypass: runs Pi directly without nono sandboxing.',
            extends: [],
            groups: { include: [], exclude: [] },
            filesystem: {
              allow: [],
              read: [],
              write: [],
              allowFile: [],
              readFile: [],
              writeFile: [],
              deny: [],
              unixSocketDir: [],
              bypassProtection: []
            },
            network: {
              block: false,
              networkProfile: null,
              allowDomain: [],
              credentials: [],
              openPort: [],
              listenPort: []
            },
            workdirAccess: 'full (unsandboxed)',
            raw: { unsandboxed: true }
          },
          error: null
        }
      }
      const { state } = readStateSafe(env)
      return showProfile(state.global.nonoBinary, name.trim(), env)
    })
  )

  disposables.push(
    orca.panels.handle('runDryRun', async (input): Promise<DryRunResult> => {
      await refreshWorkspaces()
      const payload = (input || {}) as { cwd?: string; profile?: string }
      return executeDryRun(payload.cwd, payload.profile)
    })
  )

  disposables.push(
    orca.panels.handle('installSymlink', async (): Promise<SymlinkResult> => {
      const targetDir = path.dirname(symlinkPath)
      try {
        fs.mkdirSync(targetDir, { recursive: true })
        try {
          const stat = fs.lstatSync(symlinkPath)
          if (!stat.isSymbolicLink()) {
            return {
              ok: false,
              symlinkPath,
              symlinkInstalled: false,
              symlinkTarget: null,
              error: `Refusing to overwrite existing non-symlink file at ${symlinkPath}`
            }
          }
          fs.unlinkSync(symlinkPath)
        } catch {
          // Path does not exist yet.
        }
        fs.symlinkSync(shimPath, symlinkPath)
        const status = readSymlinkStatus(symlinkPath, shimPath)
        await broadcastState()
        return {
          ok: status.installed,
          symlinkPath,
          symlinkInstalled: status.installed,
          symlinkTarget: status.target,
          error: null
        }
      } catch (err) {
        return {
          ok: false,
          symlinkPath,
          symlinkInstalled: false,
          symlinkTarget: null,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    })
  )

  disposables.push(
    orca.panels.handle('removeSymlink', async (): Promise<SymlinkResult> => {
      try {
        const status = readSymlinkStatus(symlinkPath, shimPath)
        if (!status.installed) {
          return {
            ok: true,
            symlinkPath,
            symlinkInstalled: false,
            symlinkTarget: status.target,
            error: null
          }
        }
        fs.unlinkSync(symlinkPath)
        await broadcastState()
        return {
          ok: true,
          symlinkPath,
          symlinkInstalled: false,
          symlinkTarget: null,
          error: null
        }
      } catch (err) {
        return {
          ok: false,
          symlinkPath,
          symlinkInstalled: false,
          symlinkTarget: null,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    })
  )

  disposables.push(
    orca.panels.handle('clearLogs', async () => {
      clearLogs(env)
      return broadcastState()
    })
  )

  // Initial sync & status bar update.
  await syncSettingsToState()
  await refreshWorkspaces()
  await refreshAgents()
  const initialHealth = await refreshHealthAndProfiles()
  await updateStatusBar(initialHealth)
}

export async function deactivate(): Promise<void> {
  for (const d of activeDisposables) {
    try {
      d.dispose()
    } catch {
      // Ignore disposal errors during shutdown.
    }
  }
  activeDisposables = []
}
