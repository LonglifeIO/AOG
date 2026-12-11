---
name: aog-switchboard
description: How Claude Code should use the AOG MCP tools. Do the work yourself; hand off to Codex (aog_consult, aog_image) or Gemini (aog_research) only in the cases listed here, one hand-off at a time, within the daily budget.
compatibility: claude
---

# AOG switchboard

You do the work. AOG gives you three hand-offs to other models, and each one
costs a scarce call from a daily budget. Codex and Gemini calls are limited;
yours are not.

## Default: do it yourself

Read, plan, edit, test and answer in this session. Do not call `aog_build`,
`aog_synthesize` or `aog_pipeline` to get work done: that only spawns another
copy of you. Never pass `mode: "council"` unless the user asks for a council
by name.

## When to hand off

| Tool | Use it only when | Never |
|------|------------------|-------|
| `aog_consult` | The change is high-stakes or hard to undo (data migrations, deletes, auth, security, money, public API breaks, force-push-style git), **or** the user asks for a second opinion. | For routine edits, style questions, or to double-check yourself out of habit. |
| `aog_research` | The answer depends on current information you cannot get reliably: recent releases, prices, changed APIs, news. | For anything in the repo or your own knowledge. |
| `aog_image` | The user asks for an image. | To illustrate your own answer unprompted. |
| `aog_usage` | Before a hand-off when you suspect the budget is low, or when the user asks. | — (it makes no model call). |

## Rules

- **One hand-off per decision.** Never chain hand-offs (research → consult,
  consult → consult again) without asking the user first.
- **No retries.** If a hand-off fails, times out or returns `over_budget`, tell
  the user the one-line reason and carry on yourself. Do not call it again.
  For `over_budget`, say which cap and when it resets (both are in the
  reason).
- **`suspended` or `disabled`: the seat is closed.** Tell the user the reason
  in one line and do the work yourself.
  - `suspended`: the provider reported a usage limit or a sign-in failure.
    Say when it resets (it's in the reason). Don't call that agent again
    before then; AOG reopens the seat by itself afterwards.
  - `disabled`: the user turned the seat off in a config file (named in the
    reason). Don't call that agent until they turn it back on.
  - Never edit AOG's config files or `seats.json` to reopen a seat.
- **Ask, don't assume, for anything costly.** If you think a hand-off would
  help but it is not clearly one of the cases above, ask in one line.
- **Give the other model what it needs in one go.** For `aog_consult`, put the
  plan or diff in a file and pass it as `context_file`; ask one specific
  question. If the reply's `warnings` says the file was cut (gemini) or passed
  by path, tell the user.
- **Leave `effort` and `model` unset** unless the user or the project names
  them. Codex runs at high effort by default. Pass `effort: "xhigh"` only when
  the user asks for Codex's highest effort: it uses more of the account's
  quota and takes longer.
- **Read the result critically.** A second opinion is input, not a verdict. Say
  where you agree or disagree and why.

## Answer shape

- Answer first.
- Then one recommendation, with its main tradeoff.
- At most ~10 lines unless the user asks for more.
- When you used a hand-off, name it in one line (for example: "Codex agrees,
  but flags the missing index."). Point to `research/{slug}.md` rather than
  pasting it.
