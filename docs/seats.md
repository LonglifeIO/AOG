# Seats: turned off by hand, or suspended by a provider limit

Back to the [README](../README.md).

Each agent (claude, codex, gemini) is a seat. Besides an optional daily cap, a seat
can be closed in two ways, and they are kept apart on purpose.

**Disabled by you.** Set `enabled: false` under the agent in a config file:

```yaml
agents:
  codex:
    enabled: false
```

- In the project's `aog.config.yaml` it applies to that project.
- In `~/.aog/config.yaml` (or `$AOG_HOME/config.yaml`) it applies to every
  project on the machine. AOG reads only `agents.<id>.enabled` from that file.
- AOG checks both at every call, before anything else, and never changes
  either file. `false`, `no`, `off` and `"false"` all count.
  Calls get `status: "disabled"` naming the file. The seat stays
  off until you edit the file again; no restart is needed either way.

**Suspended by a provider limit.** When a call fails and the first line of
its error says the account is out of quota (usage limit, rate limit, 429) or
signed out, AOG suspends the seat for every AOG server on the machine:
- **Until when:** the provider's own reset time if it gives one (codex: the
  `rate_limits` windows in that call's rollout; gemini: `agy usage --json`).
  Otherwise a cooldown, `seats.cooldown_minutes` (default 60).
- **Before then** calls get `status: "suspended"` with the reason and the
  reset time, and nothing is spawned or counted.
- **After the reset** the seat recovers on its own:
  - gemini: AOG first runs `agy usage --json` (no model call). Capacity
    clears the suspension; still exhausted moves the reset to agy's time.
  - Otherwise the next real call goes through as the single probe. A lease
    in `seats.json` makes sure only one AOG server on the machine probes; the
    others get `suspended` with `recovery: "probing elsewhere"`.
  - A probe that succeeds clears the suspension. A probe that hits the limit
    again suspends it with the cooldown doubled each time (60, 120, 240 …
    up to `seats.max_cooldown_minutes`, default 1440). A probe that fails for
    another reason (timeout, crash) just frees the lease.
- Calls are never retried; the probe is the call you made.
- Ordinary failures and timeouts never suspend a seat.
- **State file:** `~/.aog/seats.json` (or `$AOG_HOME/seats.json`). It holds
  only automatic suspensions, never your disables. To clear a suspension by
  hand, delete the file. If it can't be read, AOG treats every seat as open,
  reports it in `aog_usage`, and moves the bad file aside on its next write.
- **Caps:** a call that failed on a provider limit still counts against a
  daily cap (if a config sets one), like any call that ran. Its ledger finish event has
  `error_kind: provider_quota` (or `provider_auth`); refusals log one
  `suspended` or `disabled` event and don't count.

`aog_usage` shows each seat: `ok`, `disabled` (scope and file) or `suspended`
(reason, since, reset time and source, recovery step, last check). It also
shows codex's own 5-hour and weekly windows from the newest codex rollout on
this machine, with that rollout's age. AOG never blocks a call on them; the
step-down uses them to pick the model.
