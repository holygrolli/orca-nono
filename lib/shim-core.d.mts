import type { GrantSpec, LaunchPlan, OrcaNonoState } from './types'

export function isVersionProbe(piArgs: readonly string[]): boolean
export function isRpcMode(piArgs: readonly string[]): boolean
export function isSessionlessProbe(piArgs: readonly string[]): boolean
export function isHomeOrRoot(cwd: string, homeDir?: string): boolean
export function detectGitDirs(cwd: string): { gitDir: string | null; gitCommonDir: string | null }
export function extractOrcaPiRuntimePaths(
  piArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  opts?: { cwd?: string; homeDir?: string; ensureDirs?: boolean }
): GrantSpec[]
export function formatCommandLine(binary: string, args: readonly string[]): string
export function buildLaunchPlan(opts: {
  piArgs?: readonly string[]
  cwd?: string
  env?: Record<string, string | undefined>
  state: OrcaNonoState
  stateError?: string | null
  homeDir?: string
  shimPath?: string | null
  ensureDirs?: boolean
  resolveExec?: (
    binary: string,
    opts?: { pathEnv?: string | null; cwd?: string; homeDir?: string }
  ) => { found: boolean; resolvedPath: string | null }
  gitDetector?: (cwd: string) => { gitDir: string | null; gitCommonDir: string | null }
}): LaunchPlan
