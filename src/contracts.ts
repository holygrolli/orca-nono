import type {
  EffectiveConfig,
  ExecutionMode,
  GitCommonDirAccess,
  LogEntry,
  OrcaNonoState,
  ProfileDetail,
  ProfileSummary
} from '../lib/types'

export type BinaryHealth = {
  found: boolean
  resolvedPath: string | null
  version: string | null
  error: string | null
}

export type FocusedWorkspaceInfo = {
  id: string | null
  name: string
  path: string | null
  branch: string | null
  hostId: string | null
  isLocal: boolean
}

export type ActivePiAgentInfo = {
  terminalId: string | null
  title: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  sessionId: string | null
}

export type PluginSnapshot = {
  health: {
    nono: BinaryHealth
    pi: BinaryHealth
    platform: string
    stateError: string | null
  }
  profiles: ProfileSummary[]
  profilesError: string | null
  state: OrcaNonoState
  focusedWorkspace: FocusedWorkspaceInfo | null
  effective: EffectiveConfig
  activePiAgents: ActivePiAgentInfo[]
  shimPath: string
  symlinkPath: string
  symlinkInstalled: boolean
  symlinkTarget: string | null
  logs: LogEntry[]
  configPath: string
}

export type DryRunResult = {
  ok: boolean
  exitCode: number
  landlockUnavailable: boolean
  commandLine: string
  command: string[]
  stdout: string
  stderr: string
  mode: string
  profile: string
  executionMode: ExecutionMode
}

export type ProfileInspectResult = {
  ok: boolean
  profile: ProfileDetail | null
  error: string | null
}

export type SymlinkResult = {
  ok: boolean
  symlinkPath: string
  symlinkInstalled: boolean
  symlinkTarget: string | null
  error: string | null
}

export type OptionsPatch = {
  executionMode?: ExecutionMode | null
  gitCommonDirAccess?: GitCommonDirAccess | null
  extraReadPaths?: string[] | null
  extraWritePaths?: string[] | null
  extraArgs?: string[] | null
  extraEnv?: Record<string, string> | null
}

export const UNSANDBOXED_PROFILE_ID = 'unsandboxed'
