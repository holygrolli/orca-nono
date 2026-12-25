import type { EffectiveConfig, LogEntry, OrcaNonoState, WorkspaceOverride } from './types'

export const STATE_VERSION: number
export const DEFAULT_MAX_LOG_ENTRIES: number
export const UNSANDBOXED_PROFILE: 'unsandboxed'

export function getConfigDir(env?: NodeJS.ProcessEnv): string
export function getStatePath(env?: NodeJS.ProcessEnv): string
export function getLogsPath(env?: NodeJS.ProcessEnv): string
export function normalizeWorkspacePath(inputPath: string): string
export function createDefaultState(): OrcaNonoState
export function normalizeState(raw: unknown): OrcaNonoState
export function readStateSafe(env?: NodeJS.ProcessEnv): {
  state: OrcaNonoState
  error: string | null
  exists: boolean
  path: string
}
export function readState(env?: NodeJS.ProcessEnv): OrcaNonoState
export function writeState(state: OrcaNonoState, env?: NodeJS.ProcessEnv): OrcaNonoState
export function findWorkspaceOverride(
  state: OrcaNonoState,
  opts?: { cwd?: string | null; workspaceId?: string | null }
): { key: string | null; override: WorkspaceOverride | null }
export function resolveEffectiveConfig(
  state: OrcaNonoState,
  opts?: { cwd?: string | null; workspaceId?: string | null; env?: NodeJS.ProcessEnv }
): EffectiveConfig
export function appendLog(
  entry: LogEntry,
  env?: NodeJS.ProcessEnv,
  maxEntries?: number
): void
export function readLogs(env?: NodeJS.ProcessEnv, limit?: number): LogEntry[]
export function clearLogs(env?: NodeJS.ProcessEnv): boolean
