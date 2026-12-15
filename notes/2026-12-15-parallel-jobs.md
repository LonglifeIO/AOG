# Parallel jobs: images and research beside consults (design, 2026-12-15)

Status: built (see "Review ... and what changed" at the end, which
supersedes the proposal where they differ: `max_concurrent` defaults to 1,
lost jobs are found by heartbeat and server id, not pid, and the live check
started the background image before the consult).

## Goal

While a three-seat consult runs (claude, codex, gemini side by side), an
image or a research job should run at the same time instead of waiting:
every seat should be able to take its share of the work at once.

## What blocks it today (checked, not assumed)

1. **Claude Code queues every MCP call not marked read-only.** `aog_consult`
   is marked `readOnlyHint`, so consults run side by side. `aog_image` and
   `aog_research` write files and are unmarked, so Claude Code runs each
   alone: an image waits for the consults before it, and holds up the
   calls after it. (Probed again today on Claude Code 2.1.348, print and
   interactive mode.)
2. **AOG serializes calls to one seat inside one server.**
   `UsageLedger.run` holds a per-agent promise lock for the whole call
   (`withLock`). A codex image issued beside a codex consult waits for the
   consult to finish, then the 10 s spacing. Across processes the ledger
   already lets calls overlap (spacing counts from the other call's start
   while it has not finished); only the in-process lock prevents it.
3. **MCP's own background tasks don't help yet.** The SDK (1.32.2) supports
   task-augmented tools (`registerToolTask`, `taskSupport`), but Claude
   Code 2.1.348 never sends task augmentation: with `taskSupport:
   "optional"` the call runs in the foreground; with `"required"` Claude
   Code makes a plain call and the server refuses it (probed in print and
   interactive mode).

## Proposal

### A. Background mode for `aog_image` and `aog_research`

- New optional argument `background: true`. AOG checks the arguments,
  starts the job inside the AOG server, and returns at once:
  `{ status: "started", task_id, out_path }`. The MCP call takes
  milliseconds, so Claude Code's queue moves on and the consults run.
- The job runs exactly as the foreground call would (same `AgentManager.spawn`
  path: seats, step-down, spacing, ledger). On completion AOG writes the
  same result object the foreground call returns into
  `.aog/sessions/<task_id>.json` (status `completed` / `failed`).
- **Collect** with `aog_status { task_id, wait_seconds? }` (already marked
  read-only, so it runs beside consults). New `wait_seconds` (max 1800):
  if the job is still running, wait until it ends or the time is up.
  The summary view includes the job's result.
- **Lost jobs:** the job lives in that session's AOG server. If the server
  exits first, the record still says `running`, and `aog_status` reports
  `lost` (superseded: by heartbeat and server id, not pid; see the review
  section).
- Foreground stays the default; nothing changes for existing callers.
- Two background images to the same `out_path`: refuse the second at start.
- **A detached job never rejects.** The whole job, including the session
  write, runs inside a catch-all; any error becomes a `failed` record. An
  unhandled rejection would kill the server and every call in flight.
- Background jobs get no progress reporter: the MCP request has ended, so
  nothing may write to it. (No abort signal is used in this path today.)

### B. More than one job per seat at a time

- New `budget.max_concurrent.<agent>`. Proposed defaults (superseded:
  every seat defaults to 1; see the review section): codex **2**,
  gemini **2**, claude **1** (the goal doesn't need two claude calls; the
  owner decides whether 2 is the default or opt-in, since it spends the
  plan faster). `max_concurrent: 1` restores today's behaviour exactly.
- The in-process lock (held for the whole call today) is split:
  1. take a **slot** (a per-agent semaphore of `max_concurrent`) and hold
     it for the rest of the call;
  2. pass the **admission gate** (a per-agent mutex, as `withLock` is
     today, but released before the model call): cap check, spacing wait,
     step-down decision, `start` event;
  3. run the call, log `finish`, release the slot.
  Slot first, so a call never logs `start` or decides its step-down and
  then waits minutes for a slot: everything after admission is the call.
- Spacing is unchanged in meaning: a call starts at least
  `min_interval_seconds` after the previous call to that seat ended, or
  started if it is still running (machine-wide, from the ledger, read
  inside the gate, so the previous call's `start` is always visible). So a
  second codex job starts at least 10 s after the first started; gemini
  30 s.
- Step-down is decided per call at admission, as today.
- Per-call isolation (checked in the code): codex images come from
  `generated_images/<thread_id>/` and the rollout from
  `rollout-*-<thread_id>.jsonl`, with the thread id parsed from that call's
  own `--json` output; agy images come from `brain/<conversation_id>/` from
  that call's own envelope; agy's read-only calls and image scratch use a
  fresh temp folder each. Nothing is "newest file wins" except the
  account-wide limit read used for step-down, which is account-level anyway.
- Seats: two in-flight calls that both hit a provider limit suspend once.
  A non-probe failure keeps the strike count and never shortens a reset;
  a call that started before the suspension can't clear it on success
  (`SeatStore`, already true across processes). Test it in-process.
- Council: fans out one call per seat per stage, so it is unaffected;
  if it ever sends two calls to one seat, they may now overlap (intended).

### C. Skill

When a turn needs an image or research job and consults, start the
image/research with `background: true` first, then the consults, then
collect with `aog_status { task_id, wait_seconds }` in the same batch as
the consults or after. Never mark file-writing tools read-only.

## Not doing

- Marking `aog_image` / `aog_research` read-only: they write files, and the
  hint may also affect permission handling.
- MCP native tasks: right design once Claude Code sends task augmentation;
  revisit then (the background mode can map onto it).
- Subagents as workers: more tokens for the same effect.

## Acceptance check (before calling it done)

Against this branch's own build, in one server process:
1. Start a codex consult, then a codex background image. The image's
   ledger `start` is at least 10 s after the consult's `start` and before
   the consult's `finish`.
2. `aog_status { task_id, wait_seconds }` returns the same result object a
   foreground call gives (paths, summary, model that ran).
3. With `max_concurrent.codex: 1` the same two calls run one after the
   other, as today.
4. A background job whose spawner throws ends as `failed`; the server stays
   up.
Unit tests cover 1, 3 and 4 with fake spawners; one live run covers 1 and 2
on real CLIs.

## Questions for review

1. Is this the simplest design that meets the goal? Anything simpler?
2. Defaults: `max_concurrent` 2 for codex and gemini; is that safe for
   plan limits given step-down is decided at admission from windows that
   lag? Can two `agy` (Antigravity CLI) processes run at once safely?
3. Failure modes: orphaned jobs, a job outliving its session, races on
   `.aog/sessions`, two jobs writing one file, ledger/spacing with
   overlapping calls, seat suspension while a second call is in flight.
4. Should background be the default for image/research instead?

## Review (claude, codex, gemini; 2026-12-15) and what changed

All three: right shape; keep background opt-in; make two-per-seat opt-in;
fix admission before building. Decisions:

- **`max_concurrent` defaults to 1 for every seat** (opt-in 2). With 1,
  background mode alone already keeps every seat busy during a three-seat
  consult: the codex image runs, then codex's share of the consult. Two at
  once is for people who accept the faster spend. Gemini at 2 stays
  unverified (two `agy` processes at once not tested live).
- **Admission re-reads the ledger after the spacing sleep** and loops until
  no wait is left, so a call that finished during the sleep is counted from
  its end, and the cap is checked again. (Across processes this narrows but
  does not close the read-then-append race; a lock file would; not done.)
- **Seat re-check inside the gate:** a call that waited while a sibling
  call suspended the seat is refused, not sent into the limit. (Today's lock
  had the same gap for queued calls.)
- **Slot released in `finally`** on every path (over budget, refusal,
  `prepare` or the call throwing).
- **Job records:** written (atomically, unique temp names, one write chain
  per job) before `started` is returned; a heartbeat every 30 s; `lost`
  when the record says running but the heartbeat is over 90 s old (another
  server) or the job is not in this server's memory (same server). No pid
  checks (pids are reused).
- **No unhandled rejections:** the job runs inside a catch-all whose last
  resort is a stderr line; plus process-level `unhandledRejection` /
  `uncaughtException` loggers in `index.ts` as a backstop.
- **Output claims:** an in-process claim on the resolved output path covers
  foreground and background image and research calls; a second job to the
  same path is refused (at start for a background call that names the
  path). Not across processes.
- **`aog_status`:** `wait_seconds` (0–1800) waits on the in-memory job for
  this server's own jobs, polls the file for others, stops on `lost` or
  when the request is cancelled, and returns `running` when the time is up.
  The job's result is included only when `task_id` is given.
- Background jobs get no progress reporter (the request has ended).

Not done (noted for later): stopping a background job's CLI process when
its server exits (untested what happens if a session ends mid-job: the
server may stay up until the job ends, or exit and leave the CLI running);
`aog_cancel` stopping a background job (it says so instead); a
caller-chosen task id (to collect in the same batch); a cross-process lock
for admission; a live two-`agy` probe; the rule "allow a second call only
while the seat is far from its step-down threshold".
