# Nono Sandbox for Orca (`holygrolli/orca-nono`)

Run Orca's **Pi** agent (both **Chat RPC** and **Terminal** modes) inside [nono](https://github.com/nolabs-ai/nono) OS-level sandboxes, with per-workspace profiles, permissions inspection, and launch diagnostics.

> **Why a plugin + wrapper shim?**
> Orca's manifest v2 `contributes.agentHarnesses` is still reserved, and `agent.launch.before` currently hooks Terminal (PTY) launches only—not Structured Chat (RPC) launches. This repository pairs an Orca plugin (`nono-sandbox`) with a smart zero-dependency Node.js wrapper shim (`bin/orca-nono-pi`) configured once as Pi's startup command.

## What it fixes vs. a raw wrapper script

1. **Forwards all arguments intact** (`--version`, `--mode rpc`, `--no-session`, `--append-system-prompt`, `--skill`, `--extension`, `--session`, `--fork`).
2. **Keeps stdout clean** by passing `--silent` to `nono` so banners never corrupt `--version` parsing or JSONL-RPC framing.
3. **Handles `$HOME` model probes**: Orca probes Pi models with `cwd = $HOME`. Because `nono` refuses `--allow-cwd` on `$HOME` (Landlock deny-overlap) and requires `--allow-cwd` for `workdir.access: "readwrite"` profiles in non-interactive mode, the shim redirects sessionless `$HOME` probes (`--mode rpc --no-session`) into an isolated empty `probe-cwd` directory and never grants `$HOME`.
4. **Grants minimal Orca Chat runtime paths**: read-only for `--skill`, `--extension`, and `--append-system-prompt`; read+write (`--allow`) for `PI_CODING_AGENT_DIR`, `--session`/`--fork` parent directories, `ORCA_PI_BACKGROUND_WORK_DIR` (pre-created if absent), and `ORCA_CHAT_SCRATCH_DIR`.
5. **Handles linked git worktrees**: grants `--allow` to the worktree's own `git-dir` and `--read` (configurable to `--allow`) to `git-common-dir`.
6. **Fails closed**: never silently falls back to unsandboxed `pi` when `nono`, a profile, or `state.json` is missing/invalid. Includes an explicit **Unsandboxed** option when you intentionally want to bypass `nono`.

## Setup

### 1. Load the plugin in Orca
- Open **Settings → Plugins → ⋯ → Development folders…** and add this repository folder (or install from **From a folder…**).
- Approve the plugin (`workspace:read`, `agent:read`, `notifications:show`, `settings:own`, `storage:own`).

### 2. Wire the smart wrapper shim into Pi
1. Open the **Nono Sandbox** sidebar panel in Orca.
2. Expand **Setup & health** and optionally click **Install `~/.local/bin` symlink**.
3. Open **Orca Settings → Agents → Pi → Command** and set it to:
   ```text
   ~/.local/bin/orca-nono-pi
   ```
   (or the full path to `<repo>/bin/orca-nono-pi`).

### 3. Pick your profile
- Click the status bar item (`nono: default`) to cycle profiles, use the **Profiles** tab to set a **global default** or **per-workspace override**, or use the command palette:
  - `Nono: Cycle Pi Sandbox Profile`
  - `Nono: Toggle Unsandboxed Mode for Workspace`
  - `Nono: Reset Workspace Profile to Global Default`
  - `Nono: Run Sandbox Dry-Run Check`
- Switching profiles while Pi is already running displays an *"applies to next session"* notice.

## Profile & Config Precedence

The shim resolves configuration from `${ORCA_NONO_CONFIG_DIR:-${XDG_CONFIG_HOME:-~/.config}/orca-nono}/state.json`:

1. `ORCA_NONO_PROFILE` environment variable (highest priority)
2. Per-workspace override (matched by `ORCA_NONO_WORKSPACE_ID` or longest normalized `cwd` prefix)
3. Global default profile
4. Built-in `default` profile

Recent launches (bounded to 100 entries) are recorded in `logs.jsonl` beside `state.json`.

## Execution Modes & Platforms

- **macOS & Linux** local desktop workspaces. SSH and WSL workspaces pass through untouched in the `agent.launch.before` hook.
- **`nono run`** (default): retains network proxy, credential injection, rollback, and audit support.
- **`nono wrap`** (optional toggle): direct `exec` with no parent process (no network proxy/rollback).

## Development & Verification

```bash
npm run validate    # Validate orca-plugin.json against Orca manifest v2 rules & schema
npm test            # Unit tests (state, shim-core, worker)
npm run test:e2e    # Linux E2E tests (requires nono binary; set NONO_E2E_BIN if not on PATH)
npm run typecheck   # TypeScript check (requires tsc)
```

## Publishing Checklist (Orca Community Catalog)

- `orca-plugin.json` uses `manifestVersion: 2`, omits deprecated `publisher`, and uses `id: "nono-sandbox"` (no reserved `orca-` prefix).
- MIT `LICENSE` file at repository root.
- Add GitHub topic `orca-plugin` and push a version tag (e.g. `git tag v0.1.0 && git push origin v0.1.0`).
