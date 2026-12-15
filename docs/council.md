# Council (opt-in)

Back to the [README](../README.md).

Pass `mode: "council"` to `aog_build`, `aog_research` or `aog_synthesize`:

1. Every available CLI works the task in its own git worktree, in parallel.
2. Outputs are anonymized and cross-reviewed.
3. A chairman (claude by default) merges the result.

This costs one call per CLI plus reviews and the chairman, all counted
against the budget. Council needs a git repo with at least one commit. With
only one CLI available it degrades to solo with a notice. See
[routing.md](routing.md) and ADR-013 / ADR-014 in
[decisions/](decisions/).

## Pipeline templates

`aog_pipeline` runs multi-stage YAML workflows: approval gates, conditional
stages, per-stage agents.

| Template | Stages |
|----------|--------|
| **full-council** | implement → test → cross-review → synthesize → final test |
| **quick-fix** | fix → test → review |
| **migration** | scan → approve → implement → test → review → synthesize |
| **dependency-update** | analyze → update → test → review |
| **research-synthesis** | synthesize → plan → approve → build |

Override a template with `.aog/templates/{name}.yaml` in your project.
