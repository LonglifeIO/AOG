# ADR-017: Seat Suspension and Manual Disables

## Status: Accepted (2026-12-11)

Builds on ADR-016. Caps, presets and spacing are unchanged.

## Context

- A provider usage limit (for example codex's 5-hour window at 100%) made
  hand-offs useless until it reset. AOG kept no state about it, so each
  project paused and resumed that agent by hand, and some never resumed.
- Several AOG servers often run on one machine (one per Claude Code
  session). They share the account limits but not their memory.
- People also want to switch a seat off on purpose. Nothing read
  `agents.<id>.enabled`, and an automatic recovery must never undo a
  person's choice.

## Decision

1. **Two states, two homes.**
   - **Disabled** is a person's choice. It lives only in files a person
     edits: `agents.<id>.enabled: false` in the project config, or in
     `$AOG_HOME/config.yaml` for the whole machine (AOG reads only that key
     there). `no`, `off` and `"false"` count as false too. AOG re-reads
     both on change and never writes them. There is no
     tool that disables or enables a seat.
   - **Suspended** is AOG's own state, in `$AOG_HOME/seats.json`. It never
     holds a disable, so deleting it can't re-enable anything.
2. **Order in `spawn()`:** disabled, then suspended, then caps and spacing,
   then the call. Refusals spawn nothing, log one non-counting ledger event
   (`disabled` / `suspended`) and return that status with a `seat` object.
3. **Suspend on a provider-limit failure only.** A failed call whose first
   error line is a quota, rate-limit or sign-in error (`utils/limits.ts`)
   suspends the seat. Later lines are ignored, since they can be the model's
   own output. Completed calls, timeouts and other failures never do.
   - Reset time: the provider's when known (codex: the `rate_limits`
     windows at 100% in that call's own rollout; gemini: `agy usage`),
     else `seats.cooldown_minutes` (default 60).
   - The call itself still counts against the cap; its finish event has
     `error_kind`.
4. **Recover automatically after the reset.**
   - gemini: `agy usage --json` first (no model call). Capacity clears the
     suspension; still exhausted moves the reset to agy's time.
     A cooldown itself is never cut short: for gemini it exists only
     because `agy usage` showed capacity when the call failed.
   - Otherwise the next real call is the probe. A lease in `seats.json`
     (call id, pid, project, expiry = timeout + spacing + 2 min) lets one
     server probe while the others refuse with "probing elsewhere". The lease
     is released in `finally`, and an expired lease can be taken over.
   - A successful probe clears the suspension. A probe that hits the limit
     again doubles the cooldown, up to `seats.max_cooldown_minutes`
     (default 1440). Any other probe failure just frees the lease.
   - A success from a call that started before the suspension doesn't clear
     it. Nothing is retried.
5. **Concurrency.** `seats.json` has its own lock file (exclusive create
   with a per-holder token; a lock older than 30 s is broken by renaming it,
   and only its holder releases it) and atomic writes. Records are checked
   with zod; a bad record is dropped and reported. Reads take no lock. The usage
   ledger is unchanged; it is append-only and has no lock.
6. **Fail open.** If `seats.json` is unreadable or the lock can't be taken,
   the call goes ahead and `aog_usage` reports the problem. The bad file is
   moved aside on the next write. This is safe because the file never holds
   a person's disable.
7. **Visibility.** `aog_usage` shows each seat (ok, disabled with its file,
   or suspended with reason, reset, source and recovery step). It also shows
   codex's 5-hour and weekly windows from the newest rollout on the machine,
   with its age. That last part is display only; AOG doesn't block on it.

## Consequences

- No live codex usage-limit error has been observed. Its detection is tested
  on a synthetic error plus a live `rate_limits` sample. Every rollout seen
  so far had `rate_limit_reached_type: null`, even at 100%, and calls that
  started at 100% still completed, so that field isn't trusted.
- A seat can reopen up to one cooldown late, if the provider gave no reset
  time. Deleting `seats.json` reopens it at once.
- Provider-limit failures still use up a capped call. Excluding them would
  be a one-line change in the ledger, but it would make the cap no longer
  match the calls that actually ran.
- Servers built before this change ignore `seats.json` and the disables
  until they are rebuilt and reconnected.
