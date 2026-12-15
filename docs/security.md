# Security

Back to the [README](../README.md).

- **Official CLI binaries only.** No SDK auth, no token extraction. AOG never
  reads, copies or stores a CLI's credentials.
- **Read-only hand-offs:** codex `--sandbox read-only`; agy in an empty
  scratch folder.
- **Billing isolation:** provider API keys are stripped from child processes
  by default.
- **Git worktree isolation** for council; **output sanitization** between
  agents; sessions and audit logs in the project's `.aog/`; the usage
  ledger in `~/.aog/usage.jsonl`.
