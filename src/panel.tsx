import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  CodeView,
  Collapsible,
  EmptyState,
  Field,
  Heading,
  IconButton,
  Input,
  KeyValue,
  RelativeTime,
  Row,
  Select,
  Separator,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  atom,
  plugin,
  read,
  set,
  type PanelContext
} from 'orca'
import type {
  DryRunResult,
  PluginSnapshot,
  ProfileInspectResult
} from './contracts'

const INHERIT_VALUE = '__inherit__'
const UNSANDBOXED_VALUE = 'unsandboxed'

const snapshotAtom = atom<PluginSnapshot | null>(null)
const loadingAtom = atom<boolean>(true)
const errorAtom = atom<string | null>(null)
const noticeAtom = atom<string | null>(null)
const activeTabAtom = atom('activeTab', 'profiles', { persist: 'plugin' })
const setupOpenAtom = atom('setupOpen', false, { persist: 'plugin' })

const inspectTargetAtom = atom<string>('')
const inspectResultAtom = atom<ProfileInspectResult | null>(null)
const inspectLoadingAtom = atom<boolean>(false)

const optionsScopeAtom = atom<string>('global')
const optExecModeAtom = atom<string>('run')
const optGitAccessAtom = atom<string>('read')
const optReadPathsAtom = atom<string>('')
const optWritePathsAtom = atom<string>('')
const optExtraArgsAtom = atom<string>('')
const optExtraEnvAtom = atom<string>('')

const dryRunResultAtom = atom<DryRunResult | null>(null)
const dryRunLoadingAtom = atom<boolean>(false)

function linesToArray(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

function arrayToLines(items: readonly string[] | undefined): string {
  return (items || []).join('\n')
}

function envToLines(envMap: Record<string, string> | undefined): string {
  return Object.entries(envMap || {})
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')
}

function linesToEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1)
    if (key) out[key] = value
  }
  return out
}

function syncOptionDrafts(snap: PluginSnapshot, scope: string): void {
  const ws = scope === 'workspace' ? snap.effective.workspaceOverride : null
  if (scope === 'workspace' && ws) {
    set(optExecModeAtom, ws.executionMode ?? INHERIT_VALUE)
    set(optGitAccessAtom, ws.gitCommonDirAccess ?? INHERIT_VALUE)
    set(optReadPathsAtom, arrayToLines(ws.extraReadPaths))
    set(optWritePathsAtom, arrayToLines(ws.extraWritePaths))
    set(optExtraArgsAtom, (ws.extraArgs || []).join(' '))
    set(optExtraEnvAtom, envToLines(ws.extraEnv))
  } else if (scope === 'workspace') {
    set(optExecModeAtom, INHERIT_VALUE)
    set(optGitAccessAtom, INHERIT_VALUE)
    set(optReadPathsAtom, '')
    set(optWritePathsAtom, '')
    set(optExtraArgsAtom, '')
    set(optExtraEnvAtom, '')
  } else {
    set(optExecModeAtom, snap.state.global.executionMode)
    set(optGitAccessAtom, snap.state.global.gitCommonDirAccess)
    set(optReadPathsAtom, arrayToLines(snap.state.global.extraReadPaths))
    set(optWritePathsAtom, arrayToLines(snap.state.global.extraWritePaths))
    set(optExtraArgsAtom, (snap.state.global.extraArgs || []).join(' '))
    set(optExtraEnvAtom, envToLines(snap.state.global.extraEnv))
  }
}

function applySnapshot(raw: unknown): void {
  const snap = raw as PluginSnapshot
  set(snapshotAtom, snap)
  set(loadingAtom, false)
  set(errorAtom, null)
  if (!read(inspectTargetAtom)) {
    set(inspectTargetAtom, snap.effective.profile)
  }
  if (!snap.health.nono.found || !snap.symlinkInstalled) {
    set(setupOpenAtom, true)
  }
  syncOptionDrafts(snap, read(optionsScopeAtom))
}

async function refreshSnapshot(): Promise<void> {
  try {
    set(errorAtom, null)
    const snap = await plugin.request('getState')
    applySnapshot(snap)
  } catch (err) {
    set(loadingAtom, false)
    set(errorAtom, err instanceof Error ? err.message : String(err))
  }
}

async function runInspect(name: string): Promise<void> {
  if (!name) return
  set(inspectLoadingAtom, true)
  try {
    const res = (await plugin.request('inspectProfile', { name })) as unknown as ProfileInspectResult
    set(inspectResultAtom, res)
  } catch (err) {
    set(inspectResultAtom, {
      ok: false,
      profile: null,
      error: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(inspectLoadingAtom, false)
  }
}

async function triggerDryRun(): Promise<void> {
  set(dryRunLoadingAtom, true)
  try {
    const res = (await plugin.request('runDryRun', {})) as unknown as DryRunResult
    set(dryRunResultAtom, res)
  } catch (err) {
    set(dryRunResultAtom, {
      ok: false,
      exitCode: 1,
      landlockUnavailable: false,
      commandLine: '',
      command: [],
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
      mode: 'error',
      profile: '',
      executionMode: 'run'
    })
  } finally {
    set(dryRunLoadingAtom, false)
  }
}

function splitFlagsLine(input: string): string[] {
  const out: string[] = []
  let current = ''
  let quote: string | null = null
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current) {
        out.push(current)
        current = ''
      }
    } else {
      current += ch
    }
  }
  if (current) out.push(current)
  return out
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('stateChanged', (payload) => {
      applySnapshot(payload)
    })
  )
  void refreshSnapshot()
}

function profileBadgeTone(snap: PluginSnapshot): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  if (!snap.health.nono.found) return 'danger'
  if (snap.focusedWorkspace && !snap.focusedWorkspace.isLocal) return 'neutral'
  if (snap.effective.profile === UNSANDBOXED_VALUE) return 'warning'
  return snap.effective.profileSource === 'workspace' ? 'accent' : 'success'
}

function ProfileOptionsList(snap: PluginSnapshot, includeInherit: boolean) {
  const options: { value: string; label: string; disabled?: boolean }[] = []
  if (includeInherit) {
    options.push({
      value: INHERIT_VALUE,
      label: `Inherit global (${snap.state.global.profile})`
    })
  }
  for (const p of snap.profiles) {
    options.push({
      value: p.name,
      label: p.error ? `${p.name} [invalid]` : `${p.name} (${p.source})`,
      disabled: Boolean(p.error)
    })
  }
  options.push({ value: UNSANDBOXED_VALUE, label: 'Unsandboxed (no nono)' })
  return options
}

export default function Panel() {
  const loading = read(loadingAtom)
  const snap = read(snapshotAtom)
  const err = read(errorAtom)
  const notice = read(noticeAtom)

  if (loading && !snap) {
    return (
      <Box padding="md">
        <Row gap="sm" align="center">
          <Spinner label="Loading Nono Sandbox" />
          <Text muted>Loading Nono Sandbox state…</Text>
        </Row>
      </Box>
    )
  }

  if (!snap) {
    return (
      <Box padding="md">
        <EmptyState
          title="Unable to load Nono Sandbox"
          description={err || 'Worker did not return plugin state.'}
          icon="warning"
        >
          <Button onPress={() => void refreshSnapshot()}>Retry</Button>
        </EmptyState>
      </Box>
    )
  }

  const ws = snap.focusedWorkspace
  const effective = snap.effective
  const commandToConfigure = snap.symlinkInstalled ? snap.symlinkPath : snap.shimPath
  const workspaceOverrideValue = effective.workspaceOverride?.profile ?? INHERIT_VALUE
  const activePiCount = snap.activePiAgents.length

  const inspectResult = read(inspectResultAtom)
  const inspectLoading = read(inspectLoadingAtom)
  const inspectTarget = read(inspectTargetAtom) || effective.profile

  const optionsScope = read(optionsScopeAtom)
  const dryRunResult = read(dryRunResultAtom)
  const dryRunLoading = read(dryRunLoadingAtom)

  return (
    <Box padding="sm" gap="sm">
      <Row justify="between" align="center" gap="sm">
        <Row gap="xs" align="center">
          <Heading level={2}>Nono Sandbox</Heading>
          <Badge tone={profileBadgeTone(snap)}>
            {!snap.health.nono.found
              ? 'nono missing'
              : effective.profile === UNSANDBOXED_VALUE
                ? 'unsandboxed'
                : effective.profile}
          </Badge>
        </Row>
        <IconButton
          icon="refresh"
          label="Refresh state"
          variant="ghost"
          size="sm"
          onPress={() => void refreshSnapshot()}
        />
      </Row>

      {err ? (
        <Callout tone="danger" title="Error" icon="error">
          <Text size="sm">{err}</Text>
        </Callout>
      ) : null}

      {notice ? (
        <Callout tone="success" title="Updated" icon="check">
          <Row justify="between" align="center">
            <Text size="sm">{notice}</Text>
            <IconButton
              icon="close"
              label="Dismiss notice"
              variant="ghost"
              size="xs"
              onPress={() => set(noticeAtom, null)}
            />
          </Row>
        </Callout>
      ) : null}

      {snap.health.stateError ? (
        <Callout tone="danger" title="State file error" icon="error">
          <Text size="sm">{snap.health.stateError}</Text>
        </Callout>
      ) : null}

      <Collapsible
        title="Setup & health"
        description={
          snap.health.nono.found && snap.health.pi.found
            ? 'nono and pi detected'
            : 'Action required before sandboxing Pi'
        }
        open={read(setupOpenAtom)}
        onChange={(open) => set(setupOpenAtom, open)}
      >
        <Stack gap="sm">
          <KeyValue
            items={[
              {
                label: 'nono',
                value: snap.health.nono.found
                  ? snap.health.nono.version || snap.health.nono.resolvedPath || 'found'
                  : 'not found',
                tone: snap.health.nono.found ? 'success' : 'danger',
                code: true
              },
              {
                label: 'pi',
                value: snap.health.pi.found
                  ? snap.health.pi.version || snap.health.pi.resolvedPath || 'found'
                  : 'not found',
                tone: snap.health.pi.found ? 'success' : 'danger',
                code: true
              },
              {
                label: 'State file',
                value: snap.configPath,
                code: true
              }
            ]}
          />
          <Text size="xs" muted>
            Set Orca Settings → Agents → Pi → Command to:
          </Text>
          <Code block>{commandToConfigure}</Code>
          <Row gap="xs" wrap>
            {snap.symlinkInstalled ? (
              <Button
                variant="outline"
                size="xs"
                onPress={async () => {
                  const res = (await plugin.request('removeSymlink')) as unknown as { ok: boolean; error: string | null }
                  set(noticeAtom, res.ok ? 'Removed ~/.local/bin/orca-nono-pi symlink.' : res.error || 'Failed to remove symlink.')
                }}
              >
                Remove ~/.local/bin symlink
              </Button>
            ) : (
              <Button
                variant="solid"
                tone="accent"
                size="xs"
                onPress={async () => {
                  const res = (await plugin.request('installSymlink')) as unknown as { ok: boolean; error: string | null }
                  set(noticeAtom, res.ok ? 'Installed ~/.local/bin/orca-nono-pi symlink.' : res.error || 'Failed to install symlink.')
                }}
              >
                Install ~/.local/bin symlink
              </Button>
            )}
          </Row>
        </Stack>
      </Collapsible>

      <Tabs
        label="Nono Sandbox sections"
        value={read(activeTabAtom)}
        onChange={(v) => set(activeTabAtom, v)}
      >
        <Tab value="profiles" label="Profiles" icon="layers">
          <Stack gap="sm">
            {activePiCount > 0 ? (
              <Callout tone="warning" title="Pi is active in this workspace" icon="warning">
                <Text size="xs">
                  Profile and option changes apply to the next Pi Chat or Terminal session launch.
                </Text>
              </Callout>
            ) : null}

            <Card
              title="Focused workspace"
              description={ws ? ws.name : 'No workspace focused'}
            >
              {ws && !ws.isLocal ? (
                <Text size="xs" muted>
                  This workspace runs on a remote or WSL host ({ws.hostId ?? 'unknown'}). Sandbox hooks pass through unchanged.
                </Text>
              ) : ws && ws.path ? (
                <Stack gap="sm">
                  <Row gap="xs" wrap align="center">
                    <Badge tone={effective.profileSource === 'workspace' ? 'accent' : 'neutral'}>
                      {effective.profileSource}
                    </Badge>
                    <Text size="xs" muted truncate>
                      {ws.path}
                    </Text>
                  </Row>
                  <Select
                    label="Workspace profile override"
                    value={workspaceOverrideValue}
                    options={ProfileOptionsList(snap, true)}
                    onChange={async (val) => {
                      if (val === INHERIT_VALUE) {
                        await plugin.request('clearWorkspaceProfile', { workspacePath: ws.path })
                        set(noticeAtom, `Reset ${ws.name} to inherit global default.`)
                      } else {
                        await plugin.request('setWorkspaceProfile', {
                          workspacePath: ws.path,
                          profile: val
                        })
                        set(noticeAtom, `Set ${ws.name} profile to '${val}'.`)
                      }
                    }}
                  />
                  {effective.workspaceOverride?.profile ? (
                    <Button
                      variant="ghost"
                      size="xs"
                      onPress={async () => {
                        await plugin.request('clearWorkspaceProfile', { workspacePath: ws.path })
                        set(noticeAtom, `Cleared override for ${ws.name}.`)
                      }}
                    >
                      Clear workspace override
                    </Button>
                  ) : null}
                </Stack>
              ) : (
                <Text size="xs" muted>
                  Open a local workspace to set a per-workspace sandbox override.
                </Text>
              )}
            </Card>

            <Card title="Global default" description="Used when no workspace override is set">
              <Stack gap="sm">
                <Select
                  label="Default profile"
                  value={snap.state.global.profile}
                  options={ProfileOptionsList(snap, false)}
                  onChange={async (val) => {
                    await plugin.request('setGlobalProfile', { profile: val })
                    set(noticeAtom, `Global default profile set to '${val}'.`)
                  }}
                />
                <Row gap="xs" wrap>
                  <Badge tone="neutral">{snap.state.global.executionMode}</Badge>
                  <Badge tone="neutral">git common-dir: {snap.state.global.gitCommonDirAccess}</Badge>
                </Row>
                {snap.profilesError ? (
                  <Callout tone="warning" title="Profile discovery warning" icon="warning">
                    <Text size="xs">{snap.profilesError}</Text>
                  </Callout>
                ) : null}
              </Stack>
            </Card>
          </Stack>
        </Tab>

        <Tab value="inspect" label="Inspect" icon="search">
          <Stack gap="sm">
            <Row gap="xs" align="end">
              <Box grow>
                <Select
                  label="Profile to inspect"
                  value={inspectTarget}
                  options={ProfileOptionsList(snap, false)}
                  onChange={(val) => {
                    set(inspectTargetAtom, val)
                    void runInspect(val)
                  }}
                />
              </Box>
              <Button
                variant="outline"
                size="sm"
                disabled={inspectLoading}
                onPress={() => void runInspect(inspectTarget)}
              >
                {inspectLoading ? 'Loading…' : 'Inspect'}
              </Button>
            </Row>

            {inspectResult && !inspectResult.ok ? (
              <Callout tone="danger" title="Inspection failed" icon="error">
                <Text size="xs">{inspectResult.error || 'Unknown error'}</Text>
              </Callout>
            ) : inspectResult?.profile ? (
              <Stack gap="sm">
                <Card
                  title={inspectResult.profile.name}
                  description={inspectResult.profile.description || 'No description'}
                >
                  <KeyValue
                    items={[
                      {
                        label: 'Extends',
                        value: inspectResult.profile.extends.length > 0
                          ? inspectResult.profile.extends.join(', ')
                          : 'none'
                      },
                      { label: 'Workdir access', value: inspectResult.profile.workdirAccess },
                      {
                        label: 'Network',
                        value: inspectResult.profile.network.block
                          ? 'blocked'
                          : inspectResult.profile.network.networkProfile
                            ? `proxy (${inspectResult.profile.network.networkProfile})`
                            : 'allowed',
                        tone: inspectResult.profile.network.block ? 'warning' : 'success'
                      },
                      {
                        label: 'Included groups',
                        value: inspectResult.profile.groups.include.length
                      }
                    ]}
                  />
                </Card>

                <Collapsible title="Filesystem rules" defaultOpen>
                  <Stack gap="xs">
                    <Text size="xs" weight="medium">Allow (read+write):</Text>
                    <Code block>
                      {[
                        ...inspectResult.profile.filesystem.allow,
                        ...inspectResult.profile.filesystem.allowFile
                      ].join('\n') || '(none)'}
                    </Code>
                    <Text size="xs" weight="medium">Read-only:</Text>
                    <Code block>
                      {[
                        ...inspectResult.profile.filesystem.read,
                        ...inspectResult.profile.filesystem.readFile
                      ].join('\n') || '(none)'}
                    </Code>
                    <Text size="xs" weight="medium">Write-only:</Text>
                    <Code block>
                      {[
                        ...inspectResult.profile.filesystem.write,
                        ...inspectResult.profile.filesystem.writeFile
                      ].join('\n') || '(none)'}
                    </Code>
                    <Text size="xs" weight="medium">Deny:</Text>
                    <Code block>
                      {inspectResult.profile.filesystem.deny.join('\n') || '(none)'}
                    </Code>
                  </Stack>
                </Collapsible>

                <Collapsible title="Included policy groups">
                  <Code block>
                    {inspectResult.profile.groups.include.join('\n') || '(none)'}
                  </Code>
                </Collapsible>

                <Collapsible title="Raw JSON">
                  <CodeView
                    label="Resolved profile JSON"
                    language="json"
                    code={JSON.stringify(inspectResult.profile.raw, null, 2)}
                    maxHeight="md"
                  />
                </Collapsible>
              </Stack>
            ) : (
              <EmptyState
                title="No profile inspected yet"
                description="Choose a profile above and click Inspect to view groups, filesystem rules, and network policy."
                icon="search"
              />
            )}
          </Stack>
        </Tab>

        <Tab value="options" label="Options" icon="settings">
          <Stack gap="sm">
            <Select
              label="Edit scope"
              value={optionsScope}
              options={[
                { value: 'global', label: 'Global defaults' },
                {
                  value: 'workspace',
                  label: ws && ws.isLocal ? `Workspace: ${ws.name}` : 'Workspace (none focused)',
                  disabled: !(ws && ws.isLocal && ws.path)
                }
              ]}
              onChange={(val) => {
                set(optionsScopeAtom, val)
                syncOptionDrafts(snap, val)
              }}
            />

            <Select
              label="Execution mode"
              value={read(optExecModeAtom)}
              options={[
                ...(optionsScope === 'workspace'
                  ? [{ value: INHERIT_VALUE, label: `Inherit (${snap.state.global.executionMode})` }]
                  : []),
                { value: 'run', label: 'nono run (proxy, credentials, rollback)' },
                { value: 'wrap', label: 'nono wrap (direct exec, no parent)' }
              ]}
              onChange={(val) => set(optExecModeAtom, val)}
            />

            <Select
              label="Git common-dir access (worktrees)"
              value={read(optGitAccessAtom)}
              options={[
                ...(optionsScope === 'workspace'
                  ? [{ value: INHERIT_VALUE, label: `Inherit (${snap.state.global.gitCommonDirAccess})` }]
                  : []),
                { value: 'read', label: 'Read-only (safer default)' },
                { value: 'write', label: 'Read-write (allow commits in worktrees)' }
              ]}
              onChange={(val) => set(optGitAccessAtom, val)}
            />

            <Field label="Extra --read paths" description="One path per line">
              <Textarea
                label="Extra read paths"
                labelHidden
                rows={3}
                placeholder="/path/to/shared-docs"
                value={read(optReadPathsAtom)}
                onChange={(val) => set(optReadPathsAtom, val)}
              />
            </Field>

            <Field label="Extra --allow (read+write) paths" description="One path per line">
              <Textarea
                label="Extra write paths"
                labelHidden
                rows={3}
                placeholder="/path/to/cache"
                value={read(optWritePathsAtom)}
                onChange={(val) => set(optWritePathsAtom, val)}
              />
            </Field>

            <Field label="Extra nono flags" description="Space-separated flags passed before --">
              <Input
                label="Extra nono flags"
                labelHidden
                placeholder="--allow-domain api.openai.com"
                value={read(optExtraArgsAtom)}
                onChange={(val) => set(optExtraArgsAtom, val)}
              />
            </Field>

            <Field label="Custom environment variables" description="KEY=VALUE per line">
              <Textarea
                label="Custom environment variables"
                labelHidden
                rows={3}
                placeholder="MISE_YES=1"
                value={read(optExtraEnvAtom)}
                onChange={(val) => set(optExtraEnvAtom, val)}
              />
            </Field>

            <Row gap="xs">
              <Button
                variant="solid"
                tone="accent"
                onPress={async () => {
                  const execVal = read(optExecModeAtom)
                  const gitVal = read(optGitAccessAtom)
                  const payload = {
                    executionMode: execVal === INHERIT_VALUE ? null : execVal,
                    gitCommonDirAccess: gitVal === INHERIT_VALUE ? null : gitVal,
                    extraReadPaths: linesToArray(read(optReadPathsAtom)),
                    extraWritePaths: linesToArray(read(optWritePathsAtom)),
                    extraArgs: splitFlagsLine(read(optExtraArgsAtom)),
                    extraEnv: linesToEnv(read(optExtraEnvAtom))
                  }
                  if (optionsScope === 'workspace' && ws?.path) {
                    await plugin.request('updateWorkspaceOptions', {
                      workspacePath: ws.path,
                      ...payload
                    })
                    set(noticeAtom, `Saved workspace options for ${ws.name}.`)
                  } else {
                    await plugin.request('updateGlobalOptions', payload)
                    set(noticeAtom, 'Saved global sandbox options.')
                  }
                }}
              >
                Save options
              </Button>
              {optionsScope === 'workspace' && ws?.path ? (
                <Button
                  variant="ghost"
                  onPress={async () => {
                    await plugin.request('updateWorkspaceOptions', {
                      workspacePath: ws.path,
                      executionMode: null,
                      gitCommonDirAccess: null,
                      extraReadPaths: null,
                      extraWritePaths: null,
                      extraArgs: null,
                      extraEnv: null
                    })
                    set(noticeAtom, `Reset extra options for ${ws.name}.`)
                  }}
                >
                  Reset workspace options
                </Button>
              ) : null}
            </Row>
          </Stack>
        </Tab>

        <Tab value="diagnostics" label="Diagnostics" icon="terminal">
          <Stack gap="sm">
            <Row gap="xs" wrap>
              <Button
                variant="solid"
                tone="accent"
                size="sm"
                icon="play"
                disabled={dryRunLoading}
                onPress={() => void triggerDryRun()}
              >
                {dryRunLoading ? 'Running…' : 'Run Dry-Run Check'}
              </Button>
              <Button
                variant="outline"
                size="sm"
                icon="refresh"
                onPress={() => void refreshSnapshot()}
              >
                Refresh logs
              </Button>
              <Button
                variant="ghost"
                size="sm"
                icon="delete"
                onPress={async () => {
                  await plugin.request('clearLogs')
                  set(noticeAtom, 'Cleared launch logs.')
                }}
              >
                Clear logs
              </Button>
            </Row>

            {dryRunResult ? (
              <Card title="Dry-run result" description={`Profile: ${dryRunResult.profile} (${dryRunResult.executionMode})`}>
                <Stack gap="xs">
                  <Row gap="xs" align="center">
                    <Badge
                      tone={
                        dryRunResult.ok
                          ? 'success'
                          : dryRunResult.landlockUnavailable
                            ? 'warning'
                            : 'danger'
                      }
                    >
                      {dryRunResult.ok
                        ? 'OK'
                        : dryRunResult.landlockUnavailable
                          ? 'Landlock unavailable'
                          : `Exit ${dryRunResult.exitCode}`}
                    </Badge>
                    <Text size="xs" muted>{dryRunResult.mode}</Text>
                  </Row>
                  {dryRunResult.commandLine ? (
                    <CodeView
                      label="Resolved command"
                      code={dryRunResult.commandLine}
                      wrap
                      maxHeight="sm"
                    />
                  ) : null}
                  {dryRunResult.stdout.trim() ? (
                    <CodeView
                      label="stdout"
                      code={dryRunResult.stdout.trim()}
                      maxHeight="md"
                    />
                  ) : null}
                  {dryRunResult.stderr.trim() ? (
                    <CodeView
                      label="stderr"
                      code={dryRunResult.stderr.trim()}
                      maxHeight="sm"
                    />
                  ) : null}
                </Stack>
              </Card>
            ) : null}

            <Separator />
            <Heading level={3}>Recent shim launches ({snap.logs.length})</Heading>
            {snap.logs.length === 0 ? (
              <EmptyState
                title="No shim launches recorded yet"
                description="Once Orca launches Pi through bin/orca-nono-pi, recent commands and stderr snippets appear here."
                icon="terminal"
              />
            ) : (
              <Stack gap="xs">
                {snap.logs.map((entry, idx) => {
                  const tsMs = entry.ts ? Date.parse(entry.ts) : 0
                  const key = `${entry.ts || idx}-${idx}`
                  const exitOk = entry.exitCode === 0
                  return (
                    <Collapsible
                      key={key}
                      title={`${entry.mode || 'launch'} · ${entry.profile || 'unknown'}`}
                      description={entry.cwd || ''}
                    >
                      <Stack gap="xs">
                        <Row gap="xs" wrap align="center">
                          <Badge tone={exitOk ? 'success' : 'danger'}>
                            exit {entry.exitCode ?? '?'}
                          </Badge>
                          {entry.executionMode ? (
                            <Badge tone="neutral">{entry.executionMode}</Badge>
                          ) : null}
                          {entry.durationMs !== undefined ? (
                            <Text size="xs" muted>{entry.durationMs}ms</Text>
                          ) : null}
                          {Number.isFinite(tsMs) && tsMs > 0 ? (
                            <RelativeTime at={tsMs} format="short" muted />
                          ) : null}
                        </Row>
                        {entry.command ? (
                          <CodeView label="Command" code={entry.command} wrap maxHeight="sm" />
                        ) : null}
                        {entry.stderrSnippet ? (
                          <CodeView label="stderr" code={entry.stderrSnippet} wrap maxHeight="sm" />
                        ) : null}
                      </Stack>
                    </Collapsible>
                  )
                })}
              </Stack>
            )}
          </Stack>
        </Tab>
      </Tabs>
    </Box>
  )
}
