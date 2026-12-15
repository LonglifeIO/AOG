# AOG — Switchboard MCP Server

## Status

Package version 3.1.0 (npm has 2.0.1 until it is published). AOG is a
switchboard: the MCP client (Claude Code) does the work itself, and AOG
gives it three hand-offs (no daily caps; a model step-down near each plan's
limits, see ADR-018):
- `aog_consult`: one read-only second opinion from codex;
- `aog_research`: one web-grounded run from gemini via `agy`;
- `aog_image`: one image from codex's built-in tool (or agy's, with
  `agent: "gemini"`).

Solo is the default mode. Council runs only when a call passes
`mode: "council"`. See `docs/decisions/015-switchboard.md`.

## Architecture

```
MCP Client (Claude Code)
  └── AOG MCP Server (TypeScript, stdio)
       ├── Tools: consult / research / image / usage (+ build, synthesize, pipeline, status, cancel)
       ├── Agent Manager: spawners + model step-down + UsageLedger (optional caps, spacing, ~/.aog/usage.jsonl machine-wide)
       │     claude.ts · codex.ts · agy.ts (gemini seat) · gemini.ts (legacy)
       ├── utils/cli.ts: cross-platform launch, --version detection, billing env
       ├── Council (opt-in): fan-out → cross-review → chairman synthesis
       ├── Worktree Manager (git isolation, council only)
       ├── Pipeline Engine (YAML templates)
       └── Router: solo → claude unless the tool or `agent` says otherwise
```

## Key Design Decisions

- **One model call per hand-off.** Seats, step-down, caps and spacing are
  enforced in `AgentManager.spawn`, the single chokepoint for every agent
  call, council included.
- **No daily caps; step-down instead (ADR-018).** Presets set no caps (still
  parsed); `budget.max_calls_per_day.<agent>` is an opt-in guard. After the
  seat checks, the cap check and the spacing wait (a `prepare` hook in
  `UsageLedger.run`), `spawn` reads the seat's plan windows and, at
  `five_hour_percent` (90) of the 5-hour window, runs `five_hour_model`; at
  `weekly_percent` (90) of the weekly window, `weekly_model` (weekly wins).
  `threshold_percent` sets both. Defaults: codex
  `gpt-6.2-sol` / `gpt-6-luna`; gemini `gemini-4-carbon-high` /
  `gemini-4-hydrogen-high` (agy's default is Neon High).
  - Windows: codex from the newest rollout with `rate_limits` (8 days back,
    tail read; `latestCodexRateLimits`); gemini from `agy usage --json`
    (`agyQuotaLimits`; a check under a minute old is reused).
  - A window past its `resets_at` counts as 0%, which is how calls revert.
    No reading: the requested model runs. Images keep their model (assumed
    not to change the image tool's cost). A call is
    never moved up (`tierModel`; gemini families ranked).
  - The caller's model stays in `requested`; the reason goes in `warnings`
    and `stepDown`. Each tier change logs one `model_switch` ledger event
    (compared against the last one for that agent, so machine-wide).
- **CLI binary spawning only.** No SDK auth, no API-key paths, and never
  read, copy or store a CLI's credentials.
- **`billing: subscription` (default)** strips provider API keys from child
  processes. Every spawn uses `spawnOptions()` / `runCli()` / `runShell()`
  from `src/utils/cli.ts`, which set `extendEnv: false` and
  `stdin: "ignore"`.
  - Exception: simple-git (worktrees, diffs) inherits the environment,
    because simple-git rejects an explicit env containing `EDITOR`,
    `PAGER`, `GIT_ASKPASS` and similar.
- **Config `agents.<id>.model` is not passed to spawns** (pre-existing).
  A model is chosen per call through the tool's `model` argument
  (`aog_consult` has one too).
- **Config is re-read without a restart.** `AgentManager.refreshConfig()`
  runs at every tool entry and in `spawn()`. It stats the config file and
  re-reads it when the file appears, changes or goes away. An invalid file
  keeps the last good config; `configInfo()` reports the error. CLI
  detection (`--version`) is still startup-only.
- **Codex effort is always explicit.** `AgentManager.spawn` fills it in:
  `agents.codex.effort` (default high) or `image_effort` (default medium)
  for `purpose: "image"`. A config value of xhigh is clamped to high; only a
  call's `effort` can ask for xhigh. Claude gets `--effort` only when asked;
  agy has none.
- **Record what ran, never guess.** Results carry `requested` (set by the
  manager) and `ran` (from the CLI's own report: the codex rollout's
  `turn_context`, claude's `modelUsage`; agy reports nothing). The codex
  rollout read is best-effort, limited to AOG's own thread, and never fails
  a call.
- **Seats (ADR-017).** Before caps, `AgentManager.spawn` checks the seat:
  - **Disabled by hand:** `agents.<id>.enabled: false` in the project config
    or `$AOG_HOME/config.yaml` (machine-wide; only that key is read). AOG
    reads these files and never writes them. No code path may re-enable a
    seat.
  - **Suspended:** a failed call whose error is a provider limit
    (`utils/limits.ts`; codex adds the reset from its own rollout's
    `rate_limits`) suspends the seat in `$AOG_HOME/seats.json`
    (`utils/seats.ts`, own lock file, atomic writes). The reset is the
    provider's, else `seats.cooldown_minutes` (60), doubled per failed probe
    up to `max_cooldown_minutes` (1440).
  - **Recovery:** after the reset, gemini checks `agy usage` first; otherwise
    one real call probes, under a machine-wide lease. Success clears it.
  - `seats.json` holds automatic state only and fails open when unreadable.
    Refusals log one non-counting ledger event; provider-limit failures
    count and carry `error_kind`.
- **Read-only tool annotations** (`TOOL_ANNOTATIONS` in `server.ts`):
  `aog_consult`, `aog_usage` and `aog_status` carry `readOnlyHint: true`.
  Claude Code runs marked calls side by side and queues unmarked ones, so a
  three-seat review's three consults overlap only because of this mark. Mark
  nothing that writes the user's files (research, image, build, pipeline).
  Each call already sends MCP progress (a start line, then "<agent> working…
  Ns" every 8 s), which Claude Code's terminal draws under the tool call.
- **Parallel jobs (notes/2026-12-15-parallel-jobs.md).**
  - `background: true` on `aog_image` and solo `aog_research`
    (`tools/background.ts`): the call returns a `bg-` task id at once and the
    job runs in this server through the same handler. Its record
    (`.aog/sessions/<id>.json`, mode `background`) is written before the
    call returns, heartbeats every 30 s, and ends holding the foreground
    result. `aog_status { task_id, wait_seconds }` collects it; `lost` = the
    record says running but its server is gone (stale heartbeat, or not in
    this server's memory). A job never rejects; `index.ts` logs any stray
    rejection instead of exiting. Background jobs get no progress reporter.
    Claude Code's MCP task augmentation was probed (2.1.348) and is not
    used by it, so this is AOG's own mechanism.
  - Output claims: one job per resolved output path per server, foreground
    and background (`withOutputClaim`, `startJob`).
  - `budget.max_concurrent.<agent>` (1–4, default 1): `UsageLedger.run`
    takes a slot first, then passes the per-seat admission gate (cap,
    spacing re-read until no wait is left, seat `recheck`, step-down
    `prepare`, start event), then runs the call outside the gate. With 1 it
    is the old per-seat lock. `spawn` settles a provider limit inside the
    call, before the slot frees, so a waiting call sees the suspension.
- **Hand-off timeouts** come from `defaults.timeouts` (consult 20 min, 30 at
  xhigh; research 30 min; image 10 min). No retries. Council-internal
  timeouts are unchanged.
- **Cross-platform.**
  - Detect a CLI with `<bin> --version`, never `which`.
  - Run shell commands with execa `shell: true`, never `sh -c`.
  - On Windows, launch `.exe` files directly. For npm `.cmd` shims, run the
    JS target with node; cmd.exe truncates multi-line arguments.
- **The gemini seat is `agy`.** Rules:
  - always pass `--print-timeout`;
  - Gemini models only (the slug starts with `gemini`, no Orchestrator);
  - read-only calls run in an empty temp folder with no `--mode` flag,
    because `--mode plan` writes a plan instead of answering.
- **Codex.**
  - Writes use `--sandbox workspace-write`, read-only calls use
    `--sandbox read-only`; the old auto-approve flag is gone.
  - Turn off the user's MCP servers per call with
    `-c mcp_servers.<name>.enabled=false`.
  - Generated images land in `$CODEX_HOME/generated_images/<thread_id>/`.
- **Git worktrees** isolate council agents. **File-based state** lives in
  the project's `.aog/` (sessions). The usage ledger is machine-wide:
  `~/.aog/usage.jsonl`, or `$AOG_HOME`. Tests must set `AOG_HOME` to a
  temp dir before constructing an `AgentManager` (or pass `{ home, clock }`
  and stub `geminiQuota`, so no live `agy usage` runs). `vitest.config.ts`
  points `CODEX_HOME` at an empty folder so no test reads the real
  `~/.codex`; pass `codexLimits` to `AgentManager` to inject windows.

## Project Structure

- `src/server.ts`: MCP server and tool registration (`aog_council` is a
  deprecated alias).
- `src/agents/`: spawners (`claude.ts`, `codex.ts`, `agy.ts`, legacy
  `gemini.ts`), `generic.ts`, and `manager.ts` (config wiring + ledger).
- `src/tools/`:
  - `consult.ts`, `research.ts`, `image.ts`, `usage.ts`, plus `handoff.ts`
    (summary and URL helpers) and `background.ts` (background jobs, output
    claims);
  - `build.ts`, `synthesize.ts`, `pipeline.ts`, `status.ts`, `cancel.ts`,
    and `delegate.ts` (solo helper).
- `src/utils/budget.ts`: `UsageLedger`, optional caps and their sources,
  over-budget results, `model_switch` events.
- `src/utils/stepdown.ts`: step-down config, tiers from plan windows,
  `tierModel`, gemini family rank.
- `src/utils/seats.ts` (`SeatStore`, `seats.json`) and `src/utils/limits.ts`
  (provider-limit text classifier).
- `src/utils/cli.ts`: `resolveCli`, `detectCli`, `runCli`, `runShell`,
  `childEnv`, billing mode.
- `src/utils/config.ts`: `aog.config.yaml` loader (`loadConfigDetailed`
  reports the file and parse errors), `DEFAULT_TIMEOUTS`. Defaults: solo,
  subscription, agy, codex effort high / image medium, no caps. Claude's
  config `model: sonnet` is kept but not wired into spawns.
- `src/council/`, `src/pipeline/`, `src/worktree/`, `src/router/`,
  `src/interaction/`, `src/conflict/`, `src/dispatch/`: as in v2.0.
- `skills/aog-switchboard/SKILL.md`: tells Claude Code when to hand off.
- `src/__tests__/fixtures/`: scrubbed live CLI output plus labelled
  synthetic error envelopes.

## Development

```bash
npm install
npm run lint       # tsc --noEmit
npm run build      # node one-liner clean + tsc (works on Windows)
npm run test:run   # vitest; fixtures only, no live CLI calls
```

## MCP Tools

| Tool | Description |
|------|-------------|
| `aog_consult` | Read-only second opinion (codex default, effort high). `model` / `effort` per call. Answer + 3-line summary + model/effort that ran. |
| `aog_research` | Solo: agy web research; AOG writes `research/{slug}.md`. Path + 5-line summary. `mode: "council"` for council. |
| `aog_image` | Codex built-in image tool → `out_path`. `agent: "gemini"`: agy's image generator (`--sandbox`), copied from `~/.gemini/antigravity-cli/brain/<conversation_id>/`. |
| `aog_usage` | Today's calls per agent (caps only if a config sets one), config file in force, seat states, codex limit windows, each seat's step-down tier and last switch. No model call. |
| `aog_build` | Solo: one claude call. `mode: "council"` for the council. |
| `aog_synthesize` | Research → plan (claude). `then_build: true` chains into `aog_build`. |
| `aog_pipeline` | Named multi-stage YAML pipeline. |
| `aog_status` / `aog_cancel` | Inspect / stop a session. `aog_status { task_id, wait_seconds }` collects a background job (`aog_cancel` does not stop one yet). |
| `aog_council` | **Deprecated alias** → `aog_build` mode=council. Removed in v4.0.0 (removing a tool breaks callers). |

## Conventions

- TypeScript strict mode, ES2022 target.
- Spawn through `src/utils/cli.ts` helpers (execa, `stdin: "ignore"`,
  filtered env).
- Use `simple-git` for git operations and `zod` for all schemas.
- Inter-agent context is structured JSON, and agent output is sanitized
  before it is passed to other agents.
- State persists to `.aog/` with atomic writes for sessions and append-only
  writes for `usage.jsonl`.
- Live CLI calls never run in unit tests; use the fixtures.

## Not Yet Built

- `aog init` setup wizard
- Container isolation mode
- Pipeline resume after approval pause
- Codex native MCP server backend
