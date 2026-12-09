[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue.svg)](https://www.typescriptlang.org)

# AOG — a switchboard for Claude Code, Codex and Gemini

> npm still has `aog-mcp-server@2.0.1`, the old council-by-default version; the switchboard below is not published yet.

**AOG** (Anthropic, OpenAI, Google) is an MCP server for Claude Code. Claude
does the work itself; AOG gives it three hand-offs to other models and a
daily budget:

| Hand-off | Model | What you get |
|----------|-------|--------------|
| `aog_consult` | Codex (GPT) | One read-only second opinion, plus a 3-line summary |
| `aog_research` | Gemini, via the Antigravity CLI (`agy`) | One web-grounded research run, saved to `research/{slug}.md` with sources, plus a 5-line summary |
| `aog_image` | Codex's built-in image tool | One image, saved where you ask |

Each hand-off is **one** model call. Codex and Gemini calls are capped per day
and spaced apart. The multi-agent **council** (every CLI works the task in
parallel, cross-reviews, a chairman merges) is still here, but only when a
call asks for it with `mode: "council"`.

Priorities: fewer model calls, less back-and-forth, short answers.

## Prerequisites

- **Node.js** >= 20 and **Git**
- Signed in to the CLIs you want to use (each with its own subscription):
  - [Claude Code](https://claude.ai/code): the client; AOG's default solo agent
  - [Codex CLI](https://openai.com/codex) (ChatGPT plan): consult and image
  - Antigravity CLI `agy` (Google AI plan): research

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
Claude when a hand-off is worth a scarce call:
- **consult** for high-stakes or irreversible changes, or when you ask;
- **research** only when the answer needs current sources;
- never chain hand-offs without asking.

### 4. Try it

> "Get a second opinion from Codex on this migration plan before I run it."

> "Research the current Node.js LTS schedule."

> "Make a 1024×1024 app icon of a paper plane, save it to assets/icon.png."

> "How much AOG budget is left today?"

## Tools

| Tool | Job | Default |
|------|-----|---------|
| **`aog_consult`** | Read-only second opinion | codex, one call, `--sandbox read-only` |
| **`aog_research`** | Web research → `research/{slug}.md` | gemini via agy, solo, read-only; AOG writes the file |
| **`aog_image`** | One image → `out_path` | codex built-in image tool |
| **`aog_usage`** | Today's calls vs. caps | no model call |
| `aog_build` | Implement / fix / refactor | solo: one call to claude. `mode: "council"` for the council |
| `aog_synthesize` | Research → implementation plan | solo: claude. `then_build: true` chains into `aog_build` |
| `aog_pipeline` | Multi-stage YAML workflow | per template |
| `aog_status` / `aog_cancel` | Inspect / stop a session | — |
| `aog_council` | **Deprecated alias** → `aog_build` with `mode: "council"` | removed in v2.1.0 |

With Claude Code as the client you rarely need `aog_build`; Claude does the
work itself. It is there for other MCP clients and for council runs.

### Hand-off details

- **`aog_consult {question, context_file?, agent?}`**
  - Small context files are inlined. Large ones are referenced by path; codex
    reads them itself in its read-only sandbox.
  - Returns `{ answer, summary: [3 lines] }`.
- **`aog_research {question, agent?, output_path?}`**
  - agy runs in a fresh empty temp folder with no `--mode` flag, because plan
    mode writes a plan instead of answering. AOG checks the folder is still
    empty afterwards.
  - The answer is written to `research/{slug}.md` with a Summary and a
    Sources section.
  - Returns `{ output_path, summary: [5 lines], sources }`.
  - There is no fallback: if agy is missing or signed out, you get a one-line
    reason.
- **`aog_image {prompt, out_path}`**
  - Codex runs in an empty scratch folder and is told to use only its
    built-in image tool, never an API-key fallback.
  - AOG copies the newest file from `~/.codex/generated_images/<thread_id>/`
    (or `$CODEX_HOME`) to `out_path`.
  - Returns `{ path, bytes }`.

## Budgets

Set in `aog.config.yaml`. Every agent call goes through the budget, council
included.

| Preset | claude | codex | gemini |
|--------|--------|-------|--------|
| `lean` | uncapped | 4/day | 2/day |
| `balanced` (default) | uncapped | 10/day | 5/day |
| `deep` | uncapped | 25/day | 12/day |

- **Spacing:** calls to one agent never overlap. Each starts at least
  `min_interval_seconds` after the previous one ended: gemini 30 s, codex
  10 s by default.
- **Over the cap:** the call is **not made**. You get
  `status: "over_budget"` with a one-line reason. The cap resets at local
  midnight.
- **Log:** one ledger for the whole machine, `~/.aog/usage.jsonl` (or
  `$AOG_HOME/usage.jsonl`), shared by every project.
  - Each call logs a start and a finish event: timestamp, project, agent,
    tool, model, duration, status and tokens. Refusals log one event.
  - Caps are counted machine-wide from this file, so they survive restarts
    and match per-account provider quotas.
- **Real Gemini quota:** `aog_usage` also shows what `agy usage --json`
  reports. `aog_research` runs the same check first (no model call), so a
  signed-out agy or an empty quota is caught before any call. If that output
  can't be read, AOG prints a one-time notice and makes the call anyway.

## Configuration

`aog.config.yaml` in the project root. Everything is optional:

```yaml
billing: subscription   # strip provider API keys from child processes (default) | inherit

budget:
  preset: balanced      # lean | balanced | deep
  max_calls_per_day:    # per-agent overrides; null = uncapped
    codex: 10
    gemini: 5
  min_interval_seconds:
    gemini: 30
    codex: 10

agents:
  codex:
    disable_mcp_servers: true   # turn off your Codex MCP servers for AOG calls
  gemini:
    cli: agy            # agy (default) | gemini (legacy Gemini CLI)

defaults:
  mode: solo            # solo (default) | council
  chairman: claude
  timeout: 300000
```

**Models.** Each CLI uses its own default model. To choose one, pass `model`
on the tool call (`aog_build`, `aog_research`, `aog_synthesize`).
- **On the gemini seat** the model must start with `gemini`. Orchestrator
  models and Claude/GPT models offered through agy are refused.
- **`agents.<id>.model` in the config** is accepted but not passed to the
  CLIs (unchanged from v2.0).

**Billing.** In `subscription` mode, AOG removes `ANTHROPIC_API_KEY`,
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

## Troubleshooting

- **`over_budget`:** you hit today's cap. Run `aog_usage`, wait for local
  midnight, or raise `budget.max_calls_per_day.<agent>`.
- **`agy is not signed in`:** run `agy` once in a terminal and sign in.
- **`agy quota exhausted`:** check `agy usage` and wait for the reset.
- **A hand-off says `<cli> not available`:** AOG checks `<cli> --version` at
  startup. Install or fix the CLI, then restart the MCP server.
- **"MCP failed to reconnect":** run `npm run build`, then `claude mcp add`
  again.

## License

MIT
