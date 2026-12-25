import type { ProfileDetail, ProfileSummary } from './types'

export function expandTilde(inputPath: string, homeDir?: string): string
export function resolveExecutable(
  binary: string,
  opts?: { pathEnv?: string | null; cwd?: string; homeDir?: string }
): { found: boolean; resolvedPath: string | null }
export function getBinaryVersion(
  binary: string,
  env?: NodeJS.ProcessEnv
): Promise<{
  found: boolean
  resolvedPath: string | null
  version: string | null
  error: string | null
}>
export function listProfiles(
  nonoBinary: string,
  env?: NodeJS.ProcessEnv
): Promise<{ ok: boolean; profiles: ProfileSummary[]; error: string | null }>
export function showProfile(
  nonoBinary: string,
  profileName: string,
  env?: NodeJS.ProcessEnv
): Promise<{ ok: boolean; profile: ProfileDetail | null; error: string | null }>
export function prepareDryRunArgs(nonoArgs: readonly string[]): string[]
export function runDryRun(
  nonoBinary: string,
  nonoArgs: readonly string[],
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }
): Promise<{
  ok: boolean
  exitCode: number
  landlockUnavailable: boolean
  command: string[]
  stdout: string
  stderr: string
}>
