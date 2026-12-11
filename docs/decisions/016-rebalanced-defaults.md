# ADR-016: Rebalanced Defaults

## Status: Accepted (2026-12-11)

Amends ADR-015. Caps, presets and spacing are unchanged.

## Context

A project that used the switchboard heavily for two days reported these
problems:
- The config was read only at startup, so a file created after the server
  started was ignored until a reconnect. Afterwards, `aog_usage` still
  showed the preset name rather than the caps in force.
- Gemini consults silently got the first 20,000 characters of a context
  file.
- `aog_consult` could not choose a model or effort, so the project changed
  them outside AOG in its `.codex/config.toml`. Before that, its codex
  calls ran at `low`.
- Session records said "sonnet" or "default". The Codex rollouts and
  Claude's own output showed other models and efforts.
- Timeouts of 5–10 minutes were too short. Two Gemini runs timed out, and
  high-effort calls needed 20–30 minutes set by hand.
- Over-budget errors did not say which cap was hit or when it resets.

## Decision

1. **Codex effort.** It is always passed as `-c model_reasoning_effort`:
   high by default, medium for images. xhigh is used only when a call passes
   it, and a config default of xhigh is clamped to high with a note. This
   overrides a project's `.codex/config.toml` effort. Model pins in that
   file still apply, because AOG passes `-m` only when asked.
2. **Config reload.** AOG stats the config file at every tool entry and in
   `spawn()`, and re-reads it when it appears, changes or goes away. An
   invalid file keeps the last good config. `aog_usage` shows each cap with
   its source and the file in force.
3. **Context packets.** The limit is now on the whole prompt, by platform:
   120,000 bytes on macOS and Linux (Linux allows 128 KiB per argument),
   and 24,000 characters on Windows (32,767 for the whole command line).
   When a file is passed by path (codex, claude) or cut (gemini), the reply
   carries a warning.
4. **Model and effort.** `aog_consult` takes `model` and `effort`. Results
   record `requested` and `ran`. `ran` comes from the CLI's own report: the
   `turn_context` of the codex rollout for AOG's own thread, or claude's
   `modelUsage`. agy reports neither, so AOG records it as not reported.
   Nothing is guessed.
5. **Timeouts.** Defaults are consult 20 min (30 at xhigh), research 30 min
   and image 10 min, with a per-call maximum of 60 min. All can be changed
   with `defaults.timeouts`. Calls are still never retried.
6. **Over budget.** The text and an `over_budget` object name the cap, its
   source, the machine-wide pool, this project's share and the time until
   local midnight.

## Not changed

- Presets, caps and spacing.
- CLI detection is still startup-only.
- Council-internal timeouts.
- Prompts still go as arguments (no stdin).
- Feedback items outside this change:
  - a design-review mode for `aog_research`;
  - excluding paths per call;
  - a per-project breakdown beyond the existing `this_project` count;
  - classifying the provider's own Codex usage-limit errors.
