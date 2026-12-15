[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue.svg)](https://www.typescriptlang.org)

# AOG — a switchboard for Claude Code, Codex and Gemini

> Version 3.1.0: no daily caps; a lower-usage model near each plan's limits. See [CHANGELOG.md](CHANGELOG.md).
> AOG is not on npm for now; install it from source (below). npm publishing will come later.

**AOG** (Anthropic, OpenAI, Google) is an MCP server for Claude Code. Claude
does the work itself; AOG gives it three hand-offs to other models and keeps
an eye on each plan's usage limits:

| Hand-off | Model | What you get |
|----------|-------|--------------|
| `aog_consult` | Codex (GPT) by default; Claude or Gemini with `agent` | One read-only second opinion, plus a 3-line summary |
| `aog_research` | Gemini, via the Antigravity CLI (`agy`) | One web-grounded research run, saved to `research/{slug}.md` with sources, plus a 5-line summary |
| `aog_image` | Codex's built-in image tool (or Gemini via `agy`, with `agent: "gemini"`) | One image, saved where you ask |

Each hand-off is **one** model call. There is no daily call cap: near a
plan's 5-hour or weekly limit, AOG runs a lower-usage Codex or Gemini model
instead and goes back once the window resets (see [Limits](#limits)). Calls
to one agent are spaced apart. `aog_consult` is marked read-only, so Claude
Code runs consults to different seats side by side, each showing its own
progress line ("codex working… 16s") while it waits. The multi-agent **council** (every CLI works the task in
parallel, cross-reviews, a chairman merges) is still here, but only when a
call asks for it with `mode: "council"`.

Priorities: fewer model calls, less back-and-forth, short answers.

## Prerequisites

- **Node.js** >= 20 and **Git**
- Signed in to the CLIs you want to use (each with its own subscription):
  - [Claude Code](https://claude.ai/code): the client; AOG's default solo agent
  - [Codex CLI](https://openai.com/codex) (ChatGPT plan): consult and image
  - Antigravity CLI `agy` (Google AI plan): research; consults and images
    with `agent: "gemini"`

AOG works with any subset. A hand-off whose CLI is missing fails fast with a
one-line reason.

Windows, macOS and Linux are supported. On Windows AOG runs natively; WSL is
not needed.

## Setup

### 1. Check the CLIs

```bash
claude --version
codex --version     # 0.16x+; `codex login status` should say ChatGPT
agy --version       # `agy usage` shows your quota
```

### 2. Install and register AOG

AOG is not published on npm at the moment (that will come later), so build
it from source and point Claude Code at the build:

```bash
git clone https://github.com/LonglifeIO/AOG.git
cd AOG
npm install
npm run build
claude mcp add --transport stdio aog -- node /path/to/AOG/dist/index.js
```

### 3. Add the skill

Copy `skills/aog-switchboard/` into your Claude Code skills folder
(`~/.claude/skills/` or your project's `.claude/skills/`). The skill tells
Claude when a hand-off is worth a call:
- small decisions stay in the session (with its advisor, if it has one);
- **consult** for big or longer plans, decisions and reviews (Claude, Codex
  and Gemini in parallel), for high-stakes or irreversible changes, or when
  you ask;
- **research** only when the answer needs current sources;
- **image**: pictures and scenes from Codex (Astra). Dashboards and diagrams
  are built as code in the session; only when you ask does Gemini make a
  style mock-up first, or Astra add photo-style imagery;
- never chain hand-offs without asking.

### 4. Try it

> "Get a second opinion from Codex on this migration plan before I run it."

> "Research the current Node.js LTS schedule."

> "Make a 1024×1024 app icon of a paper plane, save it to assets/icon.png."

> "How close are Codex and Gemini to their usage limits?"

## Tools

| Tool | Job | Default |
|------|-----|---------|
| **`aog_consult`** | Read-only second opinion | codex, one call, `--sandbox read-only` |
| **`aog_research`** | Web research → `research/{slug}.md` | gemini via agy, solo, read-only; AOG writes the file |
| **`aog_image`** | One image → `out_path` | codex built-in image tool; `agent: "gemini"` for agy's |
| **`aog_usage`** | Today's calls, each plan's limit windows, the model step-down in force | no model call |
| `aog_build` | Implement / fix / refactor | solo: one call to claude. `mode: "council"` for the council |
| `aog_synthesize` | Research → implementation plan | solo: claude. `then_build: true` chains into `aog_build` |
| `aog_pipeline` | Multi-stage YAML workflow | per template |
| `aog_status` / `aog_cancel` | Inspect / stop a session | — |
| `aog_council` | **Deprecated alias** → `aog_build` with `mode: "council"` | removed in v4.0.0 |

With Claude Code as the client you rarely need `aog_build`; Claude does the
work itself. It is there for other MCP clients and for council runs.

### Hand-off details

- **`aog_consult {question, context_file?, agent?, model?, effort?, timeout?}`**
  - `model` picks the model for this call: codex `-m`, claude `--model`, agy
    `--model` (Gemini models only). Without it each CLI uses its own default.
  - `effort` is `low | medium | high | xhigh`. Codex runs at `high` unless the
    call asks otherwise. `xhigh` is used only when a call passes it. Claude
    gets `--effort` only when asked. agy has no effort setting and ignores it
    with a warning; choose a Gemini model slug instead.
  - The whole prompt is passed as one command-line argument, so its size is
    capped by the OS: 120,000 bytes on macOS and Linux, 24,000 characters on
    Windows.
  - A context file that fits is inlined. One that doesn't is passed by path to
    codex and claude, which read it from the project. Gemini gets a cut copy,
    because agy runs in an empty folder. Either way the reply's `warnings`
    says what happened and how much gemini saw.
  - Returns `{ answer, summary: [3 lines], model, effort }`: the model and
    effort that actually ran (see [What ran](#what-ran)).
- **`aog_research {question, agent?, output_path?}`**
  - agy runs in a fresh empty temp folder with no `--mode` flag, because plan
    mode writes a plan instead of answering. AOG checks the folder is still
    empty afterwards.
  - The answer is written to `research/{slug}.md` with a Summary and a
    Sources section.
  - Returns `{ output_path, summary: [5 lines], sources }`.
  - There is no fallback: if agy is missing or signed out, you get a one-line
    reason.
  - Default timeout 30 minutes.
- **`aog_image {prompt, out_path}`**
  - Codex runs in an empty scratch folder and is told to use only its
    built-in image tool, never an API-key fallback.
  - AOG copies the newest file from `~/.codex/generated_images/<thread_id>/`
    (or `$CODEX_HOME`) to `out_path`.
  - Runs at `medium` effort unless the call passes `effort`. Default timeout
    10 minutes.
  - With `agent: "gemini"`, agy runs instead, with `--sandbox`, and its
    built-in image generator makes the image (a `.jpg`). AOG copies the
    newest image from `~/.gemini/antigravity-cli/brain/<conversation_id>/`.
    agy rewrites the prompt for its image model, and a successful call does
    not report which image model ran. `effort` is ignored. A disabled or suspended gemini seat is
    refused as usual.
  - Returns `{ path, bytes, agent }`.

### Defaults and how to override them

A per-call argument wins over `aog.config.yaml`, and the config file wins over
the built-in default. AOG re-reads the config file on the next tool call
after you create or edit it, so no restart is needed.

| What | Default | Per call | In `aog.config.yaml` |
|------|---------|----------|----------------------|
| Codex effort (every codex call except images) | `high` | `effort` on `aog_consult` | `agents.codex.effort` (`low`, `medium` or `high`) |
| Codex effort (images) | `medium` | `effort` on `aog_image` | `agents.codex.image_effort` |
| Codex `xhigh` | never by default | `effort: "xhigh"` | not allowed: a config value of `xhigh` is used as `high`, with a note in `aog_usage` |
| Claude effort | the CLI's own | `effort` on `aog_consult` | — |
| Model | each CLI's own | `model` on `aog_consult`, `aog_research`, `aog_build`, `aog_synthesize` | — (see [Models](#models)) |
| `aog_consult` timeout | 20 min (30 min at `xhigh`) | `timeout` (ms, up to 60 min) | `defaults.timeouts.consult` / `consult_xhigh` |
| `aog_research` timeout | 30 min | `timeout` | `defaults.timeouts.research` |
| `aog_image` timeout | 10 min | `timeout` | `defaults.timeouts.image` |
| Retries | none: one attempt per call | — | — |
| Daily caps | none | — | `budget.max_calls_per_day.<agent>` (optional runaway guard) |
| Model step-down | at 90% of the 5-hour window (`five_hour_percent`): codex `gpt-6.2-sol`, gemini `gemini-4-carbon-high`; at 90% of the weekly window (`weekly_percent`): codex `gpt-6-luna`, gemini `gemini-4-hydrogen-high` | — | `agents.codex.step_down`, `agents.gemini.step_down` |
| Spacing between calls | codex 10 s, gemini 30 s | — | `budget.min_interval_seconds.<agent>` |
| Inline limit for `context_file` | 120,000 bytes (macOS/Linux), 24,000 characters (Windows) | — | — (set by the OS limit on one argument) |

**Effort overrides a project's Codex config.** AOG always passes
`-c model_reasoning_effort=<level>` to codex. That replaces any
`model_reasoning_effort` in `~/.codex/config.toml` or a project's
`.codex/config.toml`, including an `xhigh` set there. To run at `xhigh`, pass `effort: "xhigh"` on the call. AOG passes
`-m` only when a call passes `model`, so a `model` set in a Codex config file
still applies.

### What ran

AOG records the model and effort each call actually ran, as its CLI reports
them:
- **codex:** `codex exec --json` doesn't report them, so AOG reads the
  `turn_context` line of the rollout codex writes for that call's thread
  (`$CODEX_HOME/sessions/<yyyy>/<mm>/<dd>/rollout-*-<thread_id>.jsonl`). It
  reads only the model and effort fields, and only for AOG's own threads.
- **claude:** from `modelUsage` in `--output-format json`, which gives the model
  but not the effort.
- **agy:** reports neither. AOG records what was asked for, marked
  `(requested; not reported by agy)`, or `default (not reported by agy)`.

They appear in the `aog_consult` reply (`model`, `effort`; `aog_research` gives
`model`), in each hand-off's session record `.aog/sessions/<taskId>.json`
(`model` and `effort`, with the detail under `fullResult.requested` and
`fullResult.ran`), and in each finish event of the usage ledger (`model`,
`model_reported`, `effort`, `effort_reported`).

## Limits

Set in `aog.config.yaml`. Every agent call goes through these checks, council
included.

### Model step-down (no daily caps)

Before each codex or gemini call, AOG reads that plan's own 5-hour and weekly
usage windows. Near a limit it runs a lower-usage model instead of the one
asked for:

| Seat | Normal | 5-hour window ≥ 90% | Weekly window ≥ 90% |
|------|--------|---------------------|---------------------|
| codex | the requested model, or codex's default | `gpt-6.2-sol` | `gpt-6-luna` |
| gemini | the requested model, or agy's default (Gemini 4 Neon High) | `gemini-4-carbon-high` | `gemini-4-hydrogen-high` |

- **Weekly wins** when both windows are over the threshold.
- **Reverting:** once a window's reset time has passed, it counts as 0%, so
  the next call runs the requested model again. Nothing has to be cleared.
- **Never moved up:** a caller who asked for a step-down model already keeps
  it. For gemini, a model at or below the tier's family (Hydrogen < Carbon <
  Neon) is kept too.
- **Images** keep their model, on the assumption that the image tool's cost
  doesn't depend on it.
- **Where the windows come from:**
  - codex: the `rate_limits` fields codex writes into its rollout files, from
    the newest one on this machine that has them (only the end of the file
    is read). They are as fresh as the last codex turn on this machine; use
    on another machine shows up after AOG's next call.
  - gemini: `agy usage --json` (no model call). A check from the last minute
    is reused, so `aog_research`'s own preflight doesn't run twice.
  - No reading at all: the requested model runs.
- **What you see:** the reply's `warnings` says which model ran instead of
  which, why, and until when. `aog_usage` shows each seat's tier, windows and
  last switch.
- **Log:** each tier change writes one `model_switch` event to the usage
  ledger, machine-wide. Calls run on a stepped-down model carry
  `model_requested` and `step_down` on their start event.
- **Config:** per seat, under `agents.<codex|gemini>.step_down`:

  | Key | Default | Meaning |
  |-----|---------|---------|
  | `five_hour_percent` | `90` | Step down when the 5-hour window is this full (1–100) |
  | `weekly_percent` | `90` | Step down further when the weekly window is this full (1–100) |
  | `threshold_percent` | — | Shorthand that sets both; the two keys above win over it |
  | `five_hour_model` | codex `gpt-6.2-sol`, gemini `gemini-4-carbon-high` | Model at the 5-hour tier |
  | `weekly_model` | codex `gpt-6-luna`, gemini `gemini-4-hydrogen-high` | Model at the weekly tier |
  | `enabled` | `true` | `false` (or `step_down: false`) turns it off |

  Changes apply on the next call, no restart. A bad value keeps the default
  and shows a note in `aog_usage`. Which models use least of each plan is
  not published; the default models are a reasoned guess.

### Optional daily caps

AOG sets no daily caps. Presets (`lean`, `balanced`, `deep`) are still
accepted so older files parse, but set no caps. A project can set
`budget.max_calls_per_day.<agent>` as a runaway guard:

- **Over a cap:** the call is **not made**. You get
  `status: "over_budget"`. The `error` text and an `over_budget` object say
  which cap was hit, where it came from (`budget.max_calls_per_day.<agent>`
  in which file), that the pool is shared by every project on this machine
  and how much of it this project used, and when it resets (local midnight,
  with the minutes left).
- **Caps in force:** `aog_usage` lists each agent's cap (or "uncapped") and
  where it came from, and which config file is in force and when AOG read it.
  If the file can't be parsed, AOG keeps the last good config and `aog_usage`
  shows the error.

### Spacing and the ledger

- **Spacing:** calls to one agent never overlap. Each starts at least
  `min_interval_seconds` after the previous one ended: gemini 30 s, codex
  10 s by default.
- **Log:** one ledger for the whole machine, `~/.aog/usage.jsonl` (or
  `$AOG_HOME/usage.jsonl`), shared by every project.
  - Each call logs a start and a finish event: timestamp, project, agent,
    tool, model, duration, status and tokens. Refusals log one event.
  - Caps, when set, are counted machine-wide from this file, so they survive
    restarts.
- **Real Gemini quota:** `aog_usage` also shows what `agy usage --json`
  reports: the Antigravity account quota for agy's "Gemini Models" group,
  which is what the gemini seat uses up. It is not the Gemini app's usage
  meter, which has its own windows and reset times. `aog_research` runs the same check first (no model call), so a
  signed-out agy or an empty quota is caught before any call. If that output
  can't be read, AOG prints a one-time notice and makes the call anyway.

## Seats: turned off by hand, or suspended by a provider limit

Each agent (claude, codex, gemini) is a seat. Besides the daily caps, a seat
can be closed in two ways, and they are kept apart on purpose.

**Disabled by you.** Set `enabled: false` under the agent in a config file:

```yaml
agents:
  codex:
    enabled: false
```

- In the project's `aog.config.yaml` it applies to that project.
- In `~/.aog/config.yaml` (or `$AOG_HOME/config.yaml`) it applies to every
  project on the machine. AOG reads only `agents.<id>.enabled` from that file.
- AOG checks both at every call, before anything else, and never changes
  either file. `false`, `no`, `off` and `"false"` all count.
  Calls get `status: "disabled"` naming the file. The seat stays
  off until you edit the file again; no restart is needed either way.

**Suspended by a provider limit.** When a call fails and the first line of
its error says the account is out of quota (usage limit, rate limit, 429) or
signed out, AOG suspends the seat for every AOG server on the machine:
- **Until when:** the provider's own reset time if it gives one (codex: the
  `rate_limits` windows in that call's rollout; gemini: `agy usage --json`).
  Otherwise a cooldown, `seats.cooldown_minutes` (default 60).
- **Before then** calls get `status: "suspended"` with the reason and the
  reset time, and nothing is spawned or counted.
- **After the reset** the seat recovers on its own:
  - gemini: AOG first runs `agy usage --json` (no model call). Capacity
    clears the suspension; still exhausted moves the reset to agy's time.
  - Otherwise the next real call goes through as the single probe. A lease
    in `seats.json` makes sure only one AOG server on the machine probes; the
    others get `suspended` with `recovery: "probing elsewhere"`.
  - A probe that succeeds clears the suspension. A probe that hits the limit
    again suspends it with the cooldown doubled each time (60, 120, 240 …
    up to `seats.max_cooldown_minutes`, default 1440). A probe that fails for
    another reason (timeout, crash) just frees the lease.
- Calls are never retried; the probe is the call you made.
- Ordinary failures and timeouts never suspend a seat.
- **State file:** `~/.aog/seats.json` (or `$AOG_HOME/seats.json`). It holds
  only automatic suspensions, never your disables. To clear a suspension by
  hand, delete the file. If it can't be read, AOG treats every seat as open,
  reports it in `aog_usage`, and moves the bad file aside on its next write.
- **Caps:** a call that failed on a provider limit still counts against a
  daily cap (if a config sets one), like any call that ran. Its ledger finish event has
  `error_kind: provider_quota` (or `provider_auth`); refusals log one
  `suspended` or `disabled` event and don't count.

`aog_usage` shows each seat: `ok`, `disabled` (scope and file) or `suspended`
(reason, since, reset time and source, recovery step, last check). It also
shows codex's own 5-hour and weekly windows from the newest codex rollout on
this machine, with that rollout's age. AOG never blocks a call on them; the
step-down uses them to pick the model.

## Configuration

`aog.config.yaml` in the project root (or `aog.config.yml`, or
`.aog/config.yaml`). Everything is optional. AOG checks the file at every tool
call and re-reads it when it appears or changes.

```yaml
billing: subscription   # strip provider API keys from child processes (default) | inherit

budget:
  max_calls_per_day:    # optional runaway guard; none by default
    codex: 100
  min_interval_seconds:
    gemini: 30
    codex: 10

seats:                  # provider suspension (see "Seats")
  cooldown_minutes: 60  # when the provider gives no reset time; doubles per failed probe
  max_cooldown_minutes: 1440

agents:
  codex:
    enabled: true       # false turns the seat off until you change it
    disable_mcp_servers: true   # turn off your Codex MCP servers for AOG calls
    effort: high        # low | medium | high (default); xhigh only per call
    image_effort: medium  # aog_image (default medium)
    step_down:          # lower-usage model near the plan's limits; false turns it off
      five_hour_percent: 90   # step down at this % of the 5-hour window
      weekly_percent: 90      # step down further at this % of the weekly window
      five_hour_model: gpt-6.2-sol
      weekly_model: gpt-6-luna
  gemini:
    cli: agy            # agy (default) | gemini (legacy Gemini CLI)
    step_down:
      five_hour_percent: 90
      weekly_percent: 90
      five_hour_model: gemini-4-carbon-high
      weekly_model: gemini-4-hydrogen-high

defaults:
  mode: solo            # solo (default) | council
  chairman: claude
  timeouts:             # ms; one attempt each, never retried
    consult: 1200000    # 20 min
    consult_xhigh: 1800000  # 30 min, when a consult asks for xhigh
    research: 1800000   # 30 min
    image: 600000       # 10 min
```

`defaults.timeout` (singular) from older configs is still accepted but no code
reads it.

### Models

Each CLI uses its own default model. To choose one, pass `model` on the tool
call (`aog_consult`, `aog_build`, `aog_research`, `aog_synthesize`).
- **On the gemini seat** the model must start with `gemini`. Orchestrator
  models and Claude/GPT models offered through agy are refused.
- **`agents.<id>.model` in the config** is accepted but not passed to the
  CLIs (unchanged from v2.0).

### Billing

In `subscription` mode, AOG removes `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, `GEMINI_API_KEY` and `GOOGLE_API_KEY` from every agent CLI,
version check and test command it spawns. Each CLI then uses its own sign-in
instead of a metered key. AOG prints a one-time notice naming what it removed,
and your own shell is not touched.

One exception: git commands run through simple-git (worktrees, diffs)
inherit your environment. simple-git refuses an explicit environment that
contains `EDITOR`, `PAGER`, `GIT_ASKPASS` and similar unless its safety
checks are turned off. Git itself reads no provider keys.

## Council (opt-in)

Pass `mode: "council"` to `aog_build`, `aog_research` or `aog_synthesize`:

1. Every available CLI works the task in its own git worktree, in parallel.
2. Outputs are anonymized and cross-reviewed.
3. A chairman (claude by default) merges the result.

This costs one call per CLI plus reviews and the chairman, all counted
against the budget. Council needs a git repo with at least one commit. With
only one CLI available it degrades to solo with a notice. See
`docs/routing.md` and ADR-013 / ADR-014.

### Pipeline templates

`aog_pipeline` runs multi-stage YAML workflows: approval gates, conditional
stages, per-stage agents.

| Template | Stages |
|----------|--------|
| **full-council** | implement → test → cross-review → synthesize → final test |
| **quick-fix** | fix → test → review |
| **migration** | scan → approve → implement → test → review → synthesize |
| **dependency-update** | analyze → update → test → review |
| **research-synthesis** | synthesize → plan → approve → build |

Override a template with `.aog/templates/{name}.yaml` in your project.

## Security

- **Official CLI binaries only.** No SDK auth, no token extraction. AOG never
  reads, copies or stores a CLI's credentials.
- **Read-only hand-offs:** codex `--sandbox read-only`; agy in an empty
  scratch folder.
- **Billing isolation:** provider API keys are stripped from child processes
  by default.
- **Git worktree isolation** for council; **output sanitization** between
  agents; sessions and audit logs in the project's `.aog/`; the usage
  ledger in `~/.aog/usage.jsonl`.

## Development

```bash
npm install
npm run lint       # tsc --noEmit
npm run build
npm run test:run   # unit tests use recorded fixtures; no live CLI calls
```

The legacy Gemini CLI integration test makes a live call and runs only with
`AOG_RUN_GEMINI_INTEGRATION=1`.

## Migration from v2.0.x

| Before | Now |
|--------|-----|
| `aog_build` / `aog_research` / `aog_synthesize` ran a council by default | Solo by default. Pass `mode: "council"` for the council. |
| Solo `aog_build` routed by `task_type` (e.g. GENERATE → codex) | Solo goes to claude unless you pass `agent`. |
| Solo `aog_research` let the agent write the file, falling back gemini → claude | agy answers read-only; AOG writes the file; no fallback. |
| Gemini seat ran the Gemini CLI | It runs `agy`. Set `agents.gemini.cli: gemini` for the legacy path. |
| No call limits | Daily caps and spacing per agent (`budget:`). |

### Changed defaults (2026-12-11)

These changes come from feedback by a project that used the switchboard
heavily.

| Before | Now |
|--------|-----|
| Codex ran at the effort in its own config, which may be `low` | `high` by default, `medium` for images; `xhigh` only when a call asks |
| Config read once at startup | Re-read at the next tool call after it appears or changes; a bad edit keeps the last good config |
| `aog_usage` showed the preset name even when the config overrode the caps | Shows each cap in force, where it came from, and the config file in force |
| Context files over 20,000 characters went by path with no notice; gemini silently got the first 20,000 | Limit is 120,000 bytes on macOS/Linux (24,000 characters on Windows); a warning whenever a file is passed by path or cut |
| `aog_consult` couldn't choose a model or effort | `model` and `effort` arguments |
| Records said `sonnet` / `default` | Records hold the model and effort the CLI reports, or say they weren't reported |
| Timeouts 5 min (consult, image), 10 min (research); max 30 min | 20 min consult (30 at `xhigh`), 30 min research, 10 min image; max 60 min; still no retry |
| Over budget: "has used N/M calls today" | Names the cap, where it was set, the machine-wide pool, this project's share and the time to reset |
| A provider limit failed each call until someone noticed | The seat is suspended machine-wide until the provider's reset (or a cooldown), then one probe call reopens it |
| No way to turn a seat off | `agents.<id>.enabled: false` in the project config or `~/.aog/config.yaml`; AOG never turns it back on |

### Changed limits (2026-12-14)

| Before | Now |
|--------|-----|
| Daily caps by preset: codex 10, gemini 5 (`balanced`) | No daily caps; presets set none. `budget.max_calls_per_day` still works as an opt-in guard |
| Over the cap, calls were refused until local midnight | Near a plan's 5-hour or weekly limit, a lower-usage model runs instead; back to the requested model after the reset |
| `aog_usage` showed codex's windows for reading only | It shows each seat's windows, the model in force and the last switch |

## Troubleshooting

- **`over_budget`:** only when a config sets `budget.max_calls_per_day`; the
  error says which cap, where it was set and when it resets. Raise or remove
  the cap; the change applies from the next call, with no restart.
- **A call ran a smaller model than asked for:** that's the step-down; the
  reply's `warnings` says why and until when. Run `aog_usage` to see each
  plan's windows. To change it, set `agents.<codex|gemini>.step_down`.
- **Caps, effort or step-down not what you set:** run `aog_usage`. It shows the config file
  in force, when AOG read it, any parse error (AOG then keeps the last good
  config) and where each cap came from.
- **A context file was cut or passed by path:** see the consult reply's
  `warnings`. For gemini, split the packet or ask codex or claude instead.
- **`disabled`:** someone set `agents.<id>.enabled: false`; the error names
  the file. Edit that file to turn the seat back on.
- **`suspended`:** the provider reported a usage limit or sign-in failure.
  The error and `aog_usage` give the reset time; AOG reopens the seat by
  itself after it. If you know the limit has reset early (for example you
  upgraded the plan), delete `~/.aog/seats.json`.
- **`agy is not signed in`:** run `agy` once in a terminal and sign in.
- **`agy quota exhausted`:** check `agy usage` and wait for the reset.
- **A hand-off says `<cli> not available`:** AOG checks `<cli> --version` at
  startup only (config changes don't need a restart, but installing a CLI
  does). Install or fix the CLI, then restart the MCP server.
- **"MCP failed to reconnect":** run `npm run build`, then `claude mcp add`
  again.

## License

MIT
