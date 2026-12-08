# Test fixtures

Captured from real CLI runs on 2026-12-08 (Windows 11), then scrubbed:
the home path is replaced with `C:\Users\USER`, scratch folders with
`...\Temp\aog-img`, and the bundled imagegen SKILL.md text is trimmed.

| File | Source |
|------|--------|
| `agy-ok.json` | **Live**, agy 1.5.26: `agy -p "Reply with the single word ok." --output-format json --mode plan --print-timeout 60s`. Note: plan mode wrote a plan instead of answering. |
| `agy-research.json` | **Live**, agy 1.5.26, default mode, web research question with cited URLs. |
| `codex-image.jsonl` | **Live**, codex-cli 0.162.1: `codex exec --json --sandbox workspace-write --skip-git-repo-check "<image prompt>"`. |
| `agy-usage.json` | **Live**, agy 1.5.26: `agy usage --json` (quota only; no model call). |
| `synthetic-agy-quota.json` | **Synthetic.** Shape of the live envelope; error text invented. Not observed live. |
| `synthetic-agy-auth.json` | **Synthetic.** Shape of the live envelope; error text invented. Not observed live. |
