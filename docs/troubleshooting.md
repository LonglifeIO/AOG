# Troubleshooting

Back to the [README](../README.md).

- **`over_budget`:** only when a config sets `budget.max_calls_per_day`; the
  error says which cap, where it was set and when it resets. Raise or remove
  the cap; the change applies from the next call, with no restart.
- **A call ran a smaller model than asked for:** that's the step-down; the
  reply's `warnings` says why and until when. Run `aog_usage` to see each
  plan's windows. To change it, set `agents.<codex|gemini>.step_down`.
- **Caps, effort or step-down not what you set:** run `aog_usage`. It shows the config file
  in force, when AOG read it, any parse error (AOG then keeps the last good
  config) and where each cap came from.
- **A context file was cut or passed by path:** see the consult reply's
  `warnings`. For gemini, split the packet or ask codex or claude instead.
- **`disabled`:** someone set `agents.<id>.enabled: false`; the error names
  the file. Edit that file to turn the seat back on.
- **`suspended`:** the provider reported a usage limit or sign-in failure.
  The error and `aog_usage` give the reset time; AOG reopens the seat by
  itself after it. If you know the limit has reset early (for example you
  upgraded the plan), delete `~/.aog/seats.json`.
- **`agy is not signed in`:** run `agy` once in a terminal and sign in.
- **`agy quota exhausted`:** check `agy usage` and wait for the reset.
- **A hand-off says `<cli> not available`:** AOG checks `<cli> --version` at
  startup only (config changes don't need a restart, but installing a CLI
  does). Install or fix the CLI, then restart the MCP server.
- **"MCP failed to reconnect":** run `npm run build`, then `claude mcp add`
  again.
