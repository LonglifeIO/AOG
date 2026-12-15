# Configuration

Back to the [README](../README.md).

`aog.config.yaml` in the project root (or `aog.config.yml`, or
`.aog/config.yaml`). Everything is optional. AOG checks the file at every tool
call and re-reads it when it appears or changes.

```yaml
billing: subscription   # strip provider API keys from child processes (default) | inherit

budget:
  max_calls_per_day:    # optional runaway guard; none by default
    codex: 100
  min_interval_seconds:
    gemini: 30
    codex: 10
  max_concurrent:       # calls per seat at once in one AOG server (default 1)
    codex: 2

seats:                  # provider suspension (see seats.md)
  cooldown_minutes: 60  # when the provider gives no reset time; doubles per failed probe
  max_cooldown_minutes: 1440

agents:
  codex:
    enabled: true       # false turns the seat off until you change it
    disable_mcp_servers: true   # turn off your Codex MCP servers for AOG calls
    effort: high        # low | medium | high (default); xhigh only per call
    image_effort: medium  # aog_image (default medium)
    step_down:          # lower-usage model near the plan's limits; false turns it off
      five_hour_percent: 90   # step down at this % of the 5-hour window
      weekly_percent: 90      # step down further at this % of the weekly window
      five_hour_model: gpt-6.2-sol
      weekly_model: gpt-6-luna
  gemini:
    cli: agy            # agy (default) | gemini (legacy Gemini CLI)
    step_down:
      five_hour_percent: 90
      weekly_percent: 90
      five_hour_model: gemini-4-carbon-high
      weekly_model: gemini-4-hydrogen-high

defaults:
  mode: solo            # solo (default) | council
  chairman: claude
  timeouts:             # ms; one attempt each, never retried
    consult: 1200000    # 20 min
    consult_xhigh: 1800000  # 30 min, when a consult asks for xhigh
    research: 1800000   # 30 min
    image: 600000       # 10 min
```

`defaults.timeout` (singular) from older configs is still accepted but no code
reads it.

## Models

Each CLI uses its own default model. To choose one, pass `model` on the tool
call (`aog_consult`, `aog_build`, `aog_research`, `aog_synthesize`).
- **On the gemini seat** the model must start with `gemini`. Orchestrator
  models and Claude/GPT models offered through agy are refused.
- **`agents.<id>.model` in the config** is accepted but not passed to the
  CLIs (unchanged from v2.0).

## Billing

In `subscription` mode, AOG removes `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, `GEMINI_API_KEY` and `GOOGLE_API_KEY` from every agent CLI,
version check and test command it spawns. Each CLI then uses its own sign-in
instead of a metered key. AOG prints a one-time notice naming what it removed,
and your own shell is not touched.

One exception: git commands run through simple-git (worktrees, diffs)
inherit your environment. simple-git refuses an explicit environment that
contains `EDITOR`, `PAGER`, `GIT_ASKPASS` and similar unless its safety
checks are turned off. Git itself reads no provider keys.
