# 2026-12-14: usage limits reworked (no caps, model step-down)

Decision record: `docs/decisions/018-step-down-not-caps.md`. This note holds
the detail: why, what changed, how it was checked, and what is still open.

## Why

- A Claude Code session wanted a codex consult on `gpt-6.3-astra`. It read
  `aog_usage`, saw codex at 10/10 under the built-in `balanced` preset, and
  did not call. AOG itself never refused (the ledger has no `over_budget`
  event): the session held back on the numbers and on the switchboard
  skill's "scarce call from a daily budget" wording.
- At that moment the Codex plan had its 5-hour window 47% used and
  its weekly window 10% used. The cap counted calls; the plan counts usage.
- Asked for: drop the caps; watch the real usage while AOG runs; at 90% of
  the 5-hour window switch to a lower-usage model, at 90% weekly go lower
  still, and revert when each window resets; log each switch. Then the same
  for Gemini.

## What changed (branch `usage-stepdown`)

1. Remove fixed daily call caps.
   - Presets set no caps; `budget.max_calls_per_day.<agent>` still works as
     an opt-in guard (one project keeps 100/50 as a runaway guard; a
     `preset: deep` file is now uncapped).
   - `aog_usage`, tool descriptions and the switchboard skill drop the
     daily-budget wording.
2. Codex step-down.
3. Gemini step-down, from `agy usage --json`.
4. Docs: README "Limits", CLAUDE.md, ADR-018, this note.
5. Review fix: the tier is decided when the call's turn comes; a failed
   research reply keeps the step-down warning.

Outside the repo, on the machine where this was made:
- The installed copy of the switchboard skill was updated to match.
- A config file with `max_calls_per_day: codex: null, gemini: null` in the
  folder where sessions start. AOG servers started before the rebuild still
  run the old code but re-read config on every call, so this uncapped them
  at once (checked with `aog_usage`: codex `cap: null`). Redundant once
  every session has reconnected AOG.

## How it works

Order in `AgentManager.spawn`: hand-disabled seat (refused, untouched) →
provider suspension → caps (only if set) and the spacing wait →
**step-down** (once it is the call's turn) → call.

| Seat | Normal | 5-hour ≥ 90% | Weekly ≥ 90% |
|------|--------|--------------|--------------|
| codex | caller's model, else codex's default | `gpt-6.2-sol` | `gpt-6-luna` |
| gemini | caller's model, else agy's default (Gemini 4 Neon High) | `gemini-4-carbon-high` | `gemini-4-hydrogen-high` |

- **Readings.**
  - codex: the newest rollout under `$CODEX_HOME/sessions` (8 days back)
    that has a `rate_limits` line; only the last 1 MB is read. One limit
    bucket (`codex`) is shared by all models.
  - gemini: `agy usage --json`, Gemini group, `5h` and `weekly` buckets;
    used % = 1 − remaining fraction. A check under a minute old is reused
    (research's preflight already runs one). It takes about 3 s.
- **Revert.** A window past its reset time counts as 0%, so the first call
  after a reset runs the requested model and logs the switch back.
- **Never up.** A caller on a step-down model keeps it; gemini families
  rank Hydrogen < Carbon < Neon. Image calls keep their model (an
  assumption: the image tool's cost is taken not to depend on the model).
- **Fail open.** No reading or any error: the requested model runs.
- **Logged.** One `model_switch` event per tier change in
  `~/.aog/usage.jsonl` (fields `from_tier`, `to_tier`, `model`,
  `five_hour_percent`, `weekly_percent`, `until`, `detail`), plus a stderr
  line. Stepped-down calls carry `model_requested` and `step_down` on their
  start event. The reason is in the reply's `warnings`.
- **Config** (per project, re-read on every call):

  ```yaml
  agents:
    codex:
      step_down:            # or: step_down: false
        five_hour_percent: 90   # threshold_percent: N sets both
        weekly_percent: 90
        five_hour_model: gpt-6.2-sol
        weekly_model: gpt-6-luna
    gemini:
      step_down:
        five_hour_percent: 90
        weekly_percent: 90
        five_hour_model: gemini-4-carbon-high
        weekly_model: gemini-4-hydrogen-high
  ```

## Why these models

- **Codex.** `~/.codex/models_cache.json` (codex-cli 0.177.4) describes
  `gpt-6.3-astra` as "most capable", `gpt-6.2-sol` as the "fast, go-to model
  for coding and everyday work", and `gpt-6-luna` as "fast and affordable
  model for easier tasks". All accept low to xhigh effort. OpenAI does not
  publish per-model plan usage, so the ladder is a reasoned guess.
- **Gemini.** No model is set in agy's settings. Today's AOG calls without a
  model ran Gemini 4 Neon (High), per agy's conversation records, so that is
  AOG's default Gemini model. agy's changelog says its Orchestrator "plans
  with Gemini 4 Carbon (High) and hands the plan's execution to Gemini 4
  Hydrogen (High)", and agy runs its own quick reviews on Hydrogen, so
  Hydrogen is the cheap executor. Neon is the newest. Order: Neon → Carbon →
  Hydrogen, effort kept at high.

## Checks run

- `npm run lint`: clean. `npx vitest run`: 282 passed, 1 skipped (the
  existing live Gemini integration test), three runs in a row. 48 new tests
  in `src/__tests__/stepdown.test.ts`.
- Live, read-only (no model call): the new build read codex 5-hour 49%,
  weekly 10% → normal tier, requested model runs.
- Live calls through the new build, threshold forced low, temp ledger:
  - codex at 40% (5-hour 49%): requested `gpt-6.3-astra`, codex's rollout
    reports `gpt-6.2-sol` ran; completed; one `model_switch` logged.
  - codex at 5% (weekly 10%): codex reports `gpt-6-luna` ran; completed;
    switch logged.
  - gemini at 80% (weekly 83%): agy's conversation record shows Gemini 4
    Hydrogen (High) ran; completed; switch logged.
  - Not run live: the gemini 5-hour tier (the weekly reading was higher, so
    it could not be forced alone; `gemini-4-carbon-high` has completed 23
    earlier AOG calls), and a live revert (unit-tested with a moved clock).

## Release prep (3.1.0, not pushed or published)

- Version 3.1.0 in `package.json`, the lockfile and `SERVER_VERSION`;
  `CHANGELOG.md` added (3.1.0, with a short 3.0.0 entry: 3.0.0 is on GitHub
  but was never published to npm, which still has 2.0.1).
- The `aog_council` alias is now due for removal in 4.0.0, not 3.1.0:
  removing a tool breaks callers, which a minor version shouldn't.
- Step-down thresholds are config keys with 90 as the documented default:
  `agents.<codex|gemini>.step_down.five_hour_percent` and `weekly_percent`,
  or `threshold_percent` for both (README "Limits").
- Safety checks before publishing:
  - Secret patterns (OpenAI, GitHub, Google, Slack, npm and AWS keys,
    private keys, bearer tokens, password/token assignments): none in the
    HEAD tree, in the lines the branch adds, or in the npm package files.
    No gitleaks or trufflehog was installed, so these were regex checks.
  - Personal data (names, email, home paths, IP addresses) and the
    maintainer's other project names: none in the branch's added lines or
    in the package. Fixture paths are already scrubbed to `C:\Users\USER`.
    An earlier draft of this note named a local folder and the plan type;
    those lines were rewritten out of the unpushed commits before release.
  - No `.aog/` state, `usage.jsonl`, `seats.json`, `aog.config.yaml` or
    `research/` output is tracked (`.gitignore` covers them).
  - Already-public history (every remote branch and tag, added and deleted
    lines): no secret patterns, home paths, IP addresses or other project
    names in the code or docs.
  - `npm pack --dry-run`: 68 files, 94 KB packed: `dist/` (no tests),
    skills, templates, README, LICENSE, `package.json`. `CHANGELOG.md` is
    not in the package (the `files` list leaves it out); the README links
    to it with a relative link.

## Open

- The model ladders are guesses; tune them under `agents.<seat>.step_down`.
- Effort is not stepped down, though it drives usage as much as the model.
- Codex models have no rank: a caller who asks for a cheap model that is not
  one of the two step models (say `gpt-5.6-luna`) is moved to the tier's
  model. A ladder list in config would fix it if it matters.
- A reading with no reset time never counts as reset; codex and agy have
  always given one so far.
- Turning the step-down off leaves the last `model_switch` in `aog_usage`
  ("last model switch …") until a new one is logged; no call is affected.
- Codex freshness: use on another machine or the web shows up only after
  AOG's next codex call. `codex app-server` (`account/rateLimits/read`, after
  `initialize`) returns the same windows live in about 2 s with no model
  call; worth adopting if stale readings bite.
- Running AOG servers keep the old code until each Claude Code session
  reconnects AOG (`/mcp`) or restarts.
- With the gemini cap gone, the step-down and the existing provider
  suspension are the only brakes on Gemini.
