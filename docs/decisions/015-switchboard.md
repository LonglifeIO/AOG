# ADR-015: Switchboard — Claude Does the Work, AOG Hands Off

## Status: Accepted (2026-12-08)

Supersedes the defaults in ADR-013 (council on every task). Council itself,
its pipeline and the `aog_council` alias stay as an explicit opt-in.

## Context

- The user's plans: Claude Max 10x, ChatGPT Plus, Google AI Pro. Claude
  carries the load; Codex and Gemini calls are scarce.
- Council-by-default (ADR-013) made every `aog_build` / `aog_research` /
  `aog_synthesize` call spend one call per CLI plus reviews and a chairman.
  That is the opposite of what these plans can sustain.
- The MCP client is already Claude Code. Spawning another Claude to do the
  work adds a hop without adding a model.
- Gemini CLI no longer serves personal accounts. Its replacement is the
  Antigravity CLI, `agy`, which Google's terms allow to be called headless
  from another tool if the binary is unmodified and its credentials are not
  touched, proxied or shared.

Priorities, in order: fewer model calls, less back-and-forth, short answers.

## Decision

### 1. Solo is the default

`defaults.mode` is `"solo"`. Council runs only when a call passes
`mode: "council"`. Solo routing sends every task type to claude unless the
tool or an explicit `agent` says otherwise.

### 2. Three hand-offs

| Tool | Agent | Shape |
|------|-------|-------|
| `aog_consult {question, context_file?, agent = codex}` | codex | One read-only call (`--sandbox read-only`). Returns the answer and a 3-line summary. |
| `aog_research` (solo) | gemini via agy | One web-grounded, read-only call in an empty scratch folder. AOG writes `research/{slug}.md` itself, with Summary and Sources. Returns the path and a 5-line summary. No fallback to another agent. |
| `aog_image {prompt, out_path}` | codex | One call in an empty scratch folder using Codex's built-in image tool. AOG copies the newest file from `$CODEX_HOME/generated_images/<thread_id>/`. |

`aog_usage` reports today's calls against the caps and makes no model call.

A Claude Code skill, `skills/aog-switchboard/SKILL.md`, tells the client
when to use each hand-off: high-stakes or irreversible changes, or when the
user asks (consult); answers that need current sources (research); the user
asks for an image (image). Never chain hand-offs without asking.

### 3. Budgets, enforced in code

```yaml
budget:
  preset: balanced          # lean | balanced | deep
  max_calls_per_day:        # per-agent override; null = uncapped
    gemini: 5
  min_interval_seconds:     # per-agent override
    gemini: 30
```

| Preset | claude | codex | gemini |
|--------|--------|-------|--------|
| lean | uncapped | 4 | 2 |
| balanced (default) | uncapped | 10 | 5 |
| deep | uncapped | 25 | 12 |

Spacing defaults: gemini 30 s, codex 10 s, claude 0.

Enforcement lives in `AgentManager.spawn`, the single chokepoint for every
agent call, council included:

- Calls to the same agent are serialized. Each starts at least
  `min_interval_seconds` after the previous one ended.
- A call over the daily cap is not made. It returns
  `status: "over_budget"` with a one-line reason. In council this shows up
  as a normal partial failure.
- **One ledger per machine:** `~/.aog/usage.jsonl`, or
  `$AOG_HOME/usage.jsonl`. Every project's AOG server appends to it, and
  each event carries a `project` field. Caps are checked against the
  machine-wide count, because provider quotas are per account.
- **Events:** each call logs a `start` event and a `finish` event (call id,
  timestamp, project, agent, tool, model, duration; the finish also has
  status and tokens). An over-cap call logs one `over_budget` event.
- **Counting:** counts are read back from the file, so caps survive
  restarts. A started call with no finish (a crash, or another process
  mid-call) still counts and still sets the spacing. "Today" is the local
  calendar day.
- **Research pre-check:** before an agy research call, AOG runs
  `agy usage --json`, which makes no model call. A clear signed-out answer
  or a Gemini bucket at 0% fails fast without spending a call. Output that
  can't be read (a format change or a timeout) gets a one-time notice, and
  the call goes ahead. `aog_usage`
  shows the same quota next to AOG's own counts.
- Refusals (`over_budget`, or a model AOG refused before spawning) do not
  count. Failed calls that did spawn do count, because they may have used
  quota.

### 4. The gemini seat runs agy

- Agent id stays `gemini`. `agents.gemini.cli: "agy" | "gemini"`, default
  `"agy"`. `gemini.ts` remains as the legacy path.
- `--print-timeout` is always passed, a little under the process timeout.
- Gemini-only guard: `--model` must start with `gemini`, and Orchestrator
  models (`gemini-pro-orchestrator*`) are refused. No default model pin.
- Status `SUCCESS` maps to completed; every other status maps to failed.
  Quota and auth failures come back as one clear line.

### 5. Billing: subscription by default

`billing: "subscription" | "inherit"`, default `"subscription"`.
Subscription mode removes `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
`GEMINI_API_KEY` and `GOOGLE_API_KEY` from every child process AOG spawns,
using `extendEnv: false`, so each CLI bills its own sign-in. A one-time
stderr notice names the keys it removed. The user's own environment is not
touched.

Exception: git run through simple-git (worktrees, diffs) inherits the
environment. simple-git 3.36 rejects an explicit env containing `EDITOR`,
`PAGER`, `GIT_ASKPASS`, `GIT_SSH_COMMAND`, `GIT_CONFIG_*` and about 15
similar variables unless its "unsafe" overrides are enabled. Stripping
those variables instead could break git auth for submodule updates. Git
itself reads no provider keys.

Models: no default pin for codex or gemini. Claude's config alias `sonnet`
stays in the defaults, but `agents.<id>.model` has never been passed to a
spawn; models are chosen per call through the tool's `model` argument.

### 6. Cross-platform

- **Detection:** `<bin> --version` with an 8 s timeout, instead of `which`.
- **Windows launch:** prefer `<bin>.exe` on PATH. For npm `.cmd` shims, run
  the shim's JS target with node. Through cmd.exe, arguments are cut at the
  first newline and anything over about 8 KB fails, which silently truncated
  every multi-line prompt.
- **Test and pipeline commands:** execa `shell: true` instead of `sh -c`.

## Findings from the installed binaries

These were observed on 2026-12-08 on Windows 11 with agy 1.5.26 and
codex-cli 0.162.1. They take precedence over the docs.

- **`agy --mode plan` does not answer.** It writes an implementation plan
  and asks for approval. Read-only agy calls therefore pass no `--mode` and
  run in an empty temp folder; AOG checks the folder afterwards and reports
  any files left behind.
- **agy's default model is not reported.** The envelope has no model field.
  An unpinned call drew on the "Gemini Models" quota bucket, not the
  Claude/GPT one.
- **The agy envelope** adds `thinking_tokens`, `cache_read_tokens` and
  `total_tokens` to `usage`, and has no `error` field on success.
- **Codex `--full-auto` is gone.** Sandboxes are `read-only`,
  `workspace-write` and `danger-full-access`.
- **Codex's image generation** goes through its `imagegen` skill and does
  not appear as its own JSONL event. The file lands in
  `generated_images/<thread_id>/`. The skill has an `OPENAI_API_KEY`
  fallback, which the AOG prompt forbids.
- **Codex starts the user's MCP servers** on every exec, and one wrote a log
  file into the working folder. AOG turns each one off per call with
  `-c mcp_servers.<name>.enabled=false`, reading only the names from
  `codex mcp list --json`. An empty table (`-c mcp_servers={}`) does not
  work because it merges. This is verified with `codex mcp list`, not yet
  with a live `exec`.

## Consequences

**Enables:**
- One model call per hand-off, short answers, predictable daily spend.
- Works on native Windows.

**Limits:**
- **Concurrent processes:** the per-agent lock is in-process. Two AOG
  servers (two projects) calling the same agent at the same moment can
  both pass the cap check, so a cap can be exceeded by one call per
  concurrent process. Spacing is likewise best-effort across processes.
- **Long prompts are passed as command-line arguments.** Windows caps a
  whole command line at about 32K characters, after the cmd.exe bypass
  above. Large council review payloads (several full diffs or research
  documents in one review prompt) may exceed it and fail to spawn.
  Hand-offs keep prompts small: consult inlines context only up to 20K
  characters. A fix would pass the prompt through a file or stdin; that
  is not done yet.
- Council runs are slower: a council's repeat calls to one agent are spaced
  by `min_interval_seconds`.
- `aog_research` with gemini cannot read the repo (empty scratch folder).
  Pass `agent: "claude"` or `"codex"` for repo-grounded research.

**Not done (out of scope):**
- ADR-011's config-driven agent loader.
- Any API-key path or direct provider API call.
- Removing council or the `aog_council` alias.
