# Changelog

## Unreleased (proposed 3.1.1)

- **Consults to different seats now run side by side in Claude Code.**
  `aog_consult`, `aog_usage` and `aog_status` declare the MCP
  `readOnlyHint` annotation. Claude Code queued unmarked tool calls one at a
  time, so a three-seat review waited for each seat in turn and the later
  calls showed nothing until the earlier ones finished. No tool, argument or
  result changed.
- **Shorter README.** The README is now a short front door; the detail moved,
  unchanged apart from links, into `docs/`: setup, tools, limits, seats,
  configuration, council, security, troubleshooting, migration and
  development.
- **Images and research can run beside consults.** `aog_image` and solo
  `aog_research` take `background: true`: the call returns a task id at
  once, and `aog_status { task_id, wait_seconds }` returns the same result
  the call would have. A job lives as long as its AOG server (`lost`
  otherwise). Foreground stays the default. See
  [docs/tools.md](docs/tools.md#background-jobs).
- **More than one call per seat at once, opt-in:**
  `budget.max_concurrent.<agent>` (1–4, default 1, which is the old
  behaviour). Spacing still applies between starts.
- Spacing re-reads the ledger after its wait, so a call that ended during the
  wait is counted from its end; a call that waited while another call hit
  the provider limit is refused instead of sent; one job at a time may write
  a given output path in one AOG server; session files are written through
  a unique temp file each time.

## 3.1.0 (2026-12-14)

No daily call caps. Near a plan's limits AOG runs a lower-usage model
instead, and goes back after the window resets. See ADR-018 and
[docs/limits.md](docs/limits.md).

- **Removed:** the fixed daily caps (codex 4/10/25, gemini 2/5/12 by preset).
  Presets still parse but set no caps. `budget.max_calls_per_day.<agent>`
  still works as an opt-in runaway guard.
- **Added: model step-down** for the codex and gemini seats.
  - At `five_hour_percent` (default 90) of the plan's 5-hour window: codex
    `gpt-6.2-sol`, gemini `gemini-4-carbon-high`.
  - At `weekly_percent` (default 90) of the weekly window: codex
    `gpt-6-luna`, gemini `gemini-4-hydrogen-high`.
  - Windows come from codex's rollout `rate_limits` and from
    `agy usage --json`; no model call. A window past its reset counts as 0%.
  - Configurable per seat under `agents.<codex|gemini>.step_down`
    (`threshold_percent` sets both windows; `false` turns it off).
  - The reply's `warnings` names the model that ran and why. Each tier change
    logs one `model_switch` event in the usage ledger.
- **Added: `aog_image` `agent: "gemini"`** (optional; codex stays the
  default and is unchanged). agy's built-in image generator makes the image
  under `--sandbox`; AOG copies it from agy's conversation folder. Seat
  checks apply as for any call.
- **`aog_usage`** shows each seat's windows, the model in force and the last
  switch.
- **Switchboard skill** no longer describes hand-offs as a scarce daily
  budget.
- **Switchboard skill: visual work.** Pictures and scenes go to `aog_image`
  (Codex). Dashboards and diagrams are built as code in the session; only on
  request does Gemini make a style mock-up first, or Codex add photo-style
  imagery.
- **Changed:** the `aog_council` alias is now due for removal in 4.0.0, not
  3.1.0, because removing a tool breaks callers.

## 3.0.0 (2026-12-11, not published to npm)

The switchboard line: solo by default, three hand-offs (`aog_consult`,
`aog_research` via `agy`, `aog_image`), a machine-wide usage ledger, seat
suspension on provider limits, manual seat disables, codex effort defaults
and config reload without a restart. See the "Changed defaults"
tables in [docs/migration.md](docs/migration.md) and ADR-015 to ADR-017.

## 2.0.1 and earlier

See the git tags `v1.0.0` to `v2.0.1`.
