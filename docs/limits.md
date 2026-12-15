# Limits

Back to the [README](../README.md).

Set in `aog.config.yaml`. Every agent call goes through these checks, council
included.

## Model step-down (no daily caps)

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

## Optional daily caps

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

## Spacing and the ledger

- **Spacing:** each call to an agent starts at least `min_interval_seconds`
  after the previous one ended, or started if it is still running: gemini
  30 s, codex 10 s by default.
- **One call per seat at a time** in one AOG server, unless
  `budget.max_concurrent.<agent>` allows more (1 to 4; default 1). With 2,
  a codex image and a codex consult can run together: the second starts 10 s
  after the first. Running calls side by side doesn't add calls, but the
  step-down reads the plan's windows before each call, and those don't yet
  include a call still running, so near a limit two calls can both run the
  bigger model. Two `agy` processes at once have not been tested.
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
