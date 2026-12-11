# AOG — project instructions for Gemini (agy)

This repository is AOG, a TypeScript MCP server for Claude Code. Claude
Code does the work itself and uses AOG for three budgeted hand-offs:
`aog_consult` (codex), `aog_research` (gemini via `agy`) and `aog_image`
(codex). Council runs only on explicit request. See
`docs/decisions/015-switchboard.md`.

If you were started by AOG (a consult, research, image or council call),
do exactly the task in your prompt. Do not call AOG tools yourself and do
not hand work back to AOG.

## Current MCP tools

`aog_consult`, `aog_research`, `aog_image`, `aog_usage`, `aog_build`,
`aog_synthesize`, `aog_pipeline`, `aog_status`, `aog_cancel`, and
`aog_council` (a deprecated alias for `aog_build` with `mode: "council"`).

## Project Structure

- `src/` — TypeScript MCP server source
- `templates/` — YAML pipeline templates and worker instructions
- `skills/` — SKILL.md definitions (`aog-switchboard` is for Claude Code)
- `.aog/` — runtime state (sessions, worktrees); the usage ledger is `~/.aog/usage.jsonl`

## Conventions

- Spawn CLIs through `src/utils/cli.ts` (execa, `stdin: "ignore"`, filtered env)
- Use `simple-git` for git operations and `zod` for schemas
- All agent output is normalized to the `AgentResult` interface
- Inter-agent context is passed as structured JSON, never raw conversation
- Unit tests use recorded fixtures; never make live CLI calls in tests
