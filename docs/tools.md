# Tools

Back to the [README](../README.md).

Each hand-off is **one** model call. There is no daily call cap: near a
plan's 5-hour or weekly limit, AOG runs a lower-usage Codex or Gemini model
instead and goes back once the window resets (see [Limits](limits.md)). Calls
to one agent are spaced apart. `aog_consult` is marked read-only, so Claude
Code runs consults to different seats side by side, each showing its own
progress line ("codex working… 16s") while it waits.

Priorities: fewer model calls, less back-and-forth, short answers.

| Tool | Job | Default |
|------|-----|---------|
| **`aog_consult`** | Read-only second opinion | codex, one call, `--sandbox read-only` |
| **`aog_research`** | Web research → `research/{slug}.md` | gemini via agy, solo, read-only; AOG writes the file |
| **`aog_image`** | One image → `out_path` | codex built-in image tool; `agent: "gemini"` for agy's |
| **`aog_usage`** | Today's calls, each plan's limit windows, the model step-down in force | no model call |
| `aog_build` | Implement / fix / refactor | solo: one call to claude. `mode: "council"` for the council |
| `aog_synthesize` | Research → implementation plan | solo: claude. `then_build: true` chains into `aog_build` |
| `aog_pipeline` | Multi-stage YAML workflow | per template |
| `aog_status` / `aog_cancel` | Inspect / stop a session; collect a background image or research job | — |
| `aog_council` | **Deprecated alias** → `aog_build` with `mode: "council"` | removed in v4.0.0 |

With Claude Code as the client you rarely need `aog_build`; Claude does the
work itself. It is there for other MCP clients and for council runs.

## Hand-off details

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

## Background jobs

`background: true` on `aog_image` and (solo) `aog_research`:

- Claude Code runs calls that may write files one at a time, so a foreground
  image or research call holds up the consults after it. In the background
  the call returns at once with `{ status: "started", task_id, out_path }`,
  and the job runs inside the AOG server through the same code path, seats,
  step-down and ledger included.
- Collect it with `aog_status { task_id, wait_seconds }`. `aog_status` is
  read-only, so it runs beside consults. It returns as soon as the job ends,
  with `result` holding exactly what the foreground call would have
  returned; `status: "running"` if `wait_seconds` (up to 1800) runs out.
- A job lives as long as its AOG server. If the server stops first (the
  Claude Code session ends), the job reads as `lost`. `aog_cancel` can't
  stop a background job yet; it says so.
- One job at a time may write a given output path in one AOG server; a
  second call to the same path is refused until the first ends.
- The skill's pattern: background image or research first, then the
  consults in parallel, then `aog_status`.

## Defaults and how to override them

A per-call argument wins over `aog.config.yaml`, and the config file wins over
the built-in default. AOG re-reads the config file on the next tool call
after you create or edit it, so no restart is needed.

| What | Default | Per call | In `aog.config.yaml` |
|------|---------|----------|----------------------|
| Codex effort (every codex call except images) | `high` | `effort` on `aog_consult` | `agents.codex.effort` (`low`, `medium` or `high`) |
| Codex effort (images) | `medium` | `effort` on `aog_image` | `agents.codex.image_effort` |
| Codex `xhigh` | never by default | `effort: "xhigh"` | not allowed: a config value of `xhigh` is used as `high`, with a note in `aog_usage` |
| Claude effort | the CLI's own | `effort` on `aog_consult` | — |
| Model | each CLI's own | `model` on `aog_consult`, `aog_research`, `aog_build`, `aog_synthesize` | — (see [Models](configuration.md#models)) |
| `aog_consult` timeout | 20 min (30 min at `xhigh`) | `timeout` (ms, up to 60 min) | `defaults.timeouts.consult` / `consult_xhigh` |
| `aog_research` timeout | 30 min | `timeout` | `defaults.timeouts.research` |
| `aog_image` timeout | 10 min | `timeout` | `defaults.timeouts.image` |
| Retries | none: one attempt per call | — | — |
| Daily caps | none | — | `budget.max_calls_per_day.<agent>` (optional runaway guard) |
| Model step-down | at 90% of the 5-hour window (`five_hour_percent`): codex `gpt-6.2-sol`, gemini `gemini-4-carbon-high`; at 90% of the weekly window (`weekly_percent`): codex `gpt-6-luna`, gemini `gemini-4-hydrogen-high` | — | `agents.codex.step_down`, `agents.gemini.step_down` |
| Spacing between calls | codex 10 s, gemini 30 s | — | `budget.min_interval_seconds.<agent>` |
| Calls per seat at once (one AOG server) | 1 | — | `budget.max_concurrent.<agent>` (1–4) |
| Inline limit for `context_file` | 120,000 bytes (macOS/Linux), 24,000 characters (Windows) | — | — (set by the OS limit on one argument) |

**Effort overrides a project's Codex config.** AOG always passes
`-c model_reasoning_effort=<level>` to codex. That replaces any
`model_reasoning_effort` in `~/.codex/config.toml` or a project's
`.codex/config.toml`, including an `xhigh` set there. To run at `xhigh`, pass `effort: "xhigh"` on the call. AOG passes
`-m` only when a call passes `model`, so a `model` set in a Codex config file
still applies.

## What ran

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
