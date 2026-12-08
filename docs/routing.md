# AOG Tool Routing

Quick reference for which CLI runs when. Source of truth:
`src/router/index.ts` (solo mode), `src/council/pipeline.ts` (council
mode, opt-in), the per-tool defaults in `src/tools/`, and the budget in
`src/utils/budget.ts`.

## Default mode: solo (switchboard)

Since ADR-015, `aog_build`, `aog_research` and `aog_synthesize` run **one
agent** by default. Council runs only when a call passes
`mode: "council"`; setting `defaults.mode: council` in `aog.config.yaml`
also flips the global default back.

Every agent call, solo or council, goes through the budget in
`AgentManager.spawn`:
- a daily cap per agent;
- `min_interval_seconds` spacing between calls to one agent;
- start and finish events in the machine-wide ledger `~/.aog/usage.jsonl`
  (or `$AOG_HOME`).

## Solo routing

| Tool | Agent | Notes |
|------|-------|-------|
| `aog_build` | claude, for every `task_type` | Pass `agent` to choose another. Without claude, first available + notice. |
| `aog_synthesize` | claude | Pass `agent` to override. |
| `aog_research` | gemini via `agy` | Read-only, in an empty scratch folder. AOG writes the file. No fallback: if agy is missing or signed out, the call fails fast. |
| `aog_consult` | codex | Read-only (`--sandbox read-only`). `agent` can be `claude` or `gemini`. |
| `aog_image` | codex | Built-in image tool, in an empty scratch folder. |

`task_type` is still accepted on `aog_build`, but it no longer picks the
agent. `getRouteInfo()` notes which CLI is strongest for each type.

## Council-mode behavior

| Property | Value |
|----------|-------|
| Agents | All available, or whatever you pass via `agents: [...]` |
| Minimum agents | 2 in council mode (auto-degrades to solo if only 1) |
| Worktrees | One per agent, run in parallel; **always forced on** |
| `task_type` | **Ignored** — all CLIs run regardless |
| Default chairman | Claude if available; else the highest-scoring agent (`best-scorer`) |
| Chairman options | `claude` / `codex` / `gemini` / `best-scorer` |
| Synthesis strategies | `auto` (default — chairman-merge if scores close, best-wins if clear winner), `best-wins`, `chairman-merge` |
| Tests | Run per worktree for `aog_build` (skipped automatically when no `package.json`). Skipped for `aog_research` / `aog_synthesize`. |
| Operation guardrails | Auto-prefixed per operation. build = "implement only," research = "no code edits," synthesize = "no implementation." |
| Auto-attached context | `docs/IMPLEMENTATION-PLAN.md`, `research/` if they exist (read-only) |
| Partial failure | Survivors continue. Hard-error only if 0 agents complete successfully. |
| Empty repo | Council fails fast: "Repository at {cwd} has no commits…" Use solo mode if no commits yet. |

### Known constraints

- **`use_worktree: false` is silently overridden in council mode.**
  Council requires per-agent isolation. AOG forces `use_worktree: true`
  and emits a one-time stderr notice on the first call per process.
- **The branch produced by build council is torn down with the
  worktrees.** The diff lives in `.aog/sessions/{taskId}.json`. To
  preserve a branch, use `aog_pipeline` with a `full-council` template
  (which leaves the merged branch in place) or copy the diff manually
  from the session file.

## Single-CLI users

If only one CLI is installed and authenticated, council mode silently
falls back to solo with a one-time stderr notice:

```
[aog] Council mode requires 2+ CLIs; running solo with claude.
```

| You have | What you get |
|----------|--------------|
| Claude only | Build/synthesize work. `aog_research` needs `agent: "claude"` (no agy). Consult/image need codex. Council auto-degrades. |
| Codex only | Consult and image work. Build/synthesize need `agent: "codex"`; research needs `agent: "codex"`. Council auto-degrades. |
| agy only | `aog_research` works. Other tools need `agent: "gemini"`. Council auto-degrades. |
| Any 2 of 3 | Council (when asked for) runs with those 2. |
| All 3 | Council (when asked for) runs with all 3. |

## Pipelines

`aog_pipeline` runs YAML-defined multi-stage workflows. Routing per
stage is defined in the template — see `templates/` and
`src/pipeline/templates.ts`. This is the customization surface for
power users who want approval gates, conditional stages, or custom
per-stage agent selection. The `then_build` shortcut on
`aog_synthesize` covers the common research → plan → build flow without
needing a pipeline template.
