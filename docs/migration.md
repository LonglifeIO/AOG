# Migration from v2.0.x

Back to the [README](../README.md).

| Before | Now |
|--------|-----|
| `aog_build` / `aog_research` / `aog_synthesize` ran a council by default | Solo by default. Pass `mode: "council"` for the council. |
| Solo `aog_build` routed by `task_type` (e.g. GENERATE → codex) | Solo goes to claude unless you pass `agent`. |
| Solo `aog_research` let the agent write the file, falling back gemini → claude | agy answers read-only; AOG writes the file; no fallback. |
| Gemini seat ran the Gemini CLI | It runs `agy`. Set `agents.gemini.cli: gemini` for the legacy path. |
| No call limits | Daily caps and spacing per agent (`budget:`). |

## Changed defaults (2026-12-11)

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

## Changed limits (2026-12-14)

| Before | Now |
|--------|-----|
| Daily caps by preset: codex 10, gemini 5 (`balanced`) | No daily caps; presets set none. `budget.max_calls_per_day` still works as an opt-in guard |
| Over the cap, calls were refused until local midnight | Near a plan's 5-hour or weekly limit, a lower-usage model runs instead; back to the requested model after the reset |
| `aog_usage` showed codex's windows for reading only | It shows each seat's windows, the model in force and the last switch |
