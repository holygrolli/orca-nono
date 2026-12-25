export type ExecutionMode = 'run' | 'wrap'
export type GitCommonDirAccess = 'read' | 'write'

export interface WorkspaceOverride {
  workspaceId?: string
  name?: string
  profile?: string
  executionMode?: ExecutionMode
  gitCommonDirAccess?: GitCommonDirAccess
  extraReadPaths?: string[]
  extraWritePaths?: string[]
  extraArgs?: string[]
  extraEnv?: Record<string, string>
}

export interface GlobalConfig {
  profile: string
  nonoBinary: string
  piBinary: string
  executionMode: ExecutionMode
  gitCommonDirAccess: GitCommonDirAccess
  extraReadPaths: string[]
  extraWritePaths: string[]
  extraArgs: string[]
  extraEnv: Record<string, string>
}

export interface OrcaNonoState {
  version: number
  global: GlobalConfig
  workspaces: Record<string, WorkspaceOverride>
}

export interface EffectiveConfig {
  profile: string
  profileSource: 'env' | 'workspace' | 'global' | 'fallback'
  workspaceKey: string | null
  workspaceOverride: WorkspaceOverride | null
  nonoBinary: string
  piBinary: string
  executionMode: ExecutionMode
  gitCommonDirAccess: GitCommonDirAccess
  extraReadPaths: string[]
  extraWritePaths: string[]
  extraArgs: string[]
  extraEnv: Record<string, string>
}

export interface LogEntry {
  ts?: string
  mode?: string
  profile?: string
  profileSource?: string
  executionMode?: ExecutionMode
  cwd?: string
  workspaceId?: string | null
  command?: string
  exitCode?: number | null
  signal?: string | null
  durationMs?: number
  error?: string | null
  stderrSnippet?: string | null
}

export interface ProfileSummary {
  name: string
  source: string
  description: string
  extends: string[]
  error: string | null
}

export interface ProfileDetail {
  name: string
  description: string
  extends: string[]
  groups: { include: string[]; exclude: string[] }
  filesystem: {
    allow: string[]
    read: string[]
    write: string[]
    allowFile: string[]
    readFile: string[]
    writeFile: string[]
    deny: string[]
    unixSocketDir: string[]
    bypassProtection: string[]
  }
  network: {
    block: boolean
    networkProfile: string | null
    allowDomain: string[]
    credentials: string[]
    openPort: unknown[]
    listenPort: unknown[]
  }
  workdirAccess: string
  raw: Record<string, unknown>
}

export interface GrantSpec {
  path: string
  kind: 'dir' | 'file'
  level: 'read' | 'allow'
}

export type LaunchPlan =
  | {
      kind: 'fail'
      mode: string
      profile: string
      profileSource: string
      executionMode: ExecutionMode
      reason: string
    }
  | {
      kind: 'direct'
      mode: string
      binary: string
      args: string[]
      env: Record<string, string | undefined>
      spawnCwd?: string
      profile: string
      profileSource: string
      executionMode: ExecutionMode
      grants: GrantSpec[]
    }
  | {
      kind: 'nono'
      mode: string
      binary: string
      args: string[]
      env: Record<string, string | undefined>
      spawnCwd: string
      profile: string
      profileSource: string
      executionMode: ExecutionMode
      allowCwd: boolean
      grants: GrantSpec[]
      workspaceKey: string | null
    }
