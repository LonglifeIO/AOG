# ADR-018: Model Step-Down Instead of Daily Caps

## Status: Accepted (2026-12-14)

Amends ADR-015 (budgets) and ADR-017 (order in `spawn()`).

## Context

- The `balanced` preset capped codex at 10 calls a day and gemini at 5.
  A session read `aog_usage` (codex 10/10) and held back from a consult,
  while the Codex plan itself still had 53% of its 5-hour window and 90% of
  its weekly window left. The cap measured calls; the plan measures usage.
- Both plans expose their real windows without a model call:
  - codex writes `rate_limits` (5-hour `primary`, weekly `secondary`, used
    percent, reset time) into its rollout files after every model turn;
  - `agy usage --json` gives the Gemini group's `5h` and `weekly` buckets
    (remaining fraction, reset time) and says quota is "consumed
    proportionally to the cost of the tokens".

## Decision

1. **No daily caps by default.** Presets still parse but set none.
   `budget.max_calls_per_day.<agent>` stays as an opt-in runaway guard.
   Spacing is unchanged.
2. **Step down near a limit.** Order in `spawn()`: disabled, suspended,
   caps (if any) and the spacing wait, then step-down, then the call. The
   step-down runs once it is the call's turn, so a call queued behind a long
   one uses a fresh reading. Before each codex or gemini call AOG reads the
   seat's windows:
   - 5-hour window at or above `five_hour_percent` (90): `five_hour_model`;
   - weekly window at or above `weekly_percent` (90): `weekly_model` (weekly
     wins). `threshold_percent` sets both. All are per seat, so others using
     AOG can tune them for their plans.
   - otherwise the requested model (or the CLI's default).

   | Seat | Default | 5-hour tier | Weekly tier |
   |------|---------|-------------|-------------|
   | codex | caller's, else codex's | `gpt-6.2-sol` | `gpt-6-luna` |
   | gemini | caller's, else agy's (Gemini 4 Neon High) | `gemini-4-carbon-high` | `gemini-4-hydrogen-high` |

3. **Revert by time, not by a new reading.** A window whose reset time has
   passed counts as 0%. A stale reading from before a reset can therefore
   never hold a seat on the lower model.
4. **Fail open.** No reading, an unreadable rollout or a failed `agy usage`:
   the requested model runs. The step-down never refuses a call.
5. **Never move a call up.** A caller already on a step-down model keeps it;
   gemini families are ranked Hydrogen < Carbon < Neon and a caller at or
   below the tier's family keeps its model. Image calls keep their model, on
   the assumption that the image tool's cost does not depend on it.
6. **Say it and log it.** The caller's model stays in `requested`; the
   reason (model, window, percent, until when) goes in `warnings` and
   `stepDown`. Each tier change writes one `model_switch` event to the
   machine-wide ledger, compared against the last one for that agent so
   several AOG servers log it once.

## Consequences

- No call is refused for count alone; heavy days cost model quality near
  the limits instead.
- The codex reading is only as fresh as the last codex turn on this machine.
  Use elsewhere (another machine, the web) shows up after AOG's next codex
  call, so at most one call runs on the higher tier with stale numbers.
  `codex app-server`'s `account/rateLimits/read` gives a live reading
  without a model call (about 2 s); it is not used yet because the
  app-server is marked experimental.
- The model ladders are a reasoned guess: neither provider publishes
  per-model plan costs. They are config (`agents.<seat>.step_down`).
- Effort is unchanged by the step-down, although effort also drives usage.
- AOG servers already running keep their old code until the client
  reconnects them (`/mcp`). Config changes apply on the next call.
