---
name: aog-switchboard
description: How Claude Code should use the AOG MCP tools. Do the work yourself; hand off to Codex (aog_consult, aog_image) or Gemini (aog_research, style mock-ups) only in the cases listed here; images and research can run in the background beside consults.
compatibility: claude
---

# AOG switchboard

You do the work. AOG gives you three hand-offs to other models. They draw on
the user's Codex and Gemini plan limits, so use them where they help, not out
of habit. AOG sets no daily call cap; a project's `aog.config.yaml` may add
one as a runaway guard.

## Default: do it yourself

Read, plan, edit, test and answer in this session. Do not call `aog_build`,
`aog_synthesize` or `aog_pipeline` to get work done: that only spawns another
copy of you. Never pass `mode: "council"` unless the user asks for a council
by name.

## Who weighs in

- **Small decisions** (reversible, local, quick to check): you decide, with
  your advisor if this session has one (for example Opus 5.5 with Fable 5.2
  as advisor). No hand-off.
- **Big or longer plans, decisions and reviews** (several steps or sessions,
  hard to undo, sets direction, or a review before a merge or release): use
  all three seats. Send the same self-contained packet to three
  `aog_consult` calls in parallel, with `agent` set to `claude`, `codex` and
  `gemini`, then weigh the three answers yourself. Codex runs its default
  model (GPT-6.3 Astra at the time of writing).

## Visual work

- **Pictures and scenes** (illustrations, concept art, photo-style images,
  including photo-style images inside a dashboard): `aog_image` with the
  default agent, Codex (GPT-6.3 Astra at the time of writing).
- **Dashboards and diagrams:** build them yourself, as code (HTML, SVG,
  charts). Only when the user asks:
  - a style mock-up from Gemini first (`aog_image` with `agent: "gemini"`),
    which you then build from; or
  - photo-style imagery from Astra (`aog_image`, default agent), placed in
    the page you build.

## Several hand-offs in one turn

Claude Code runs `aog_consult` and `aog_status` side by side, but runs
`aog_image` and `aog_research` one at a time, and they hold up the calls
after them. When a turn needs an image or research **and** consults (for
example a three-seat review while an image is made):

1. Call `aog_image` / `aog_research` with `background: true` first. It
   returns at once with a `task_id`.
2. Then send the consults in parallel, as usual.
3. Collect with `aog_status { task_id, wait_seconds: 600 }` (it returns as
   soon as the job ends; `status: "running"` if the time runs out, so call it
   again). Its `result` is what the call would have returned. Collect before
   you end the turn.

For a single image or research call on its own, leave `background` unset.
`status: "lost"` means the AOG server that ran the job stopped: check
`out_path`, tell the user, and don't rerun it without asking.

## When to hand off

| Tool | Use it only when | Never |
|------|------------------|-------|
| `aog_consult` | A big or longer plan, decision or review (all three seats, see above); the change is high-stakes or hard to undo (data migrations, deletes, auth, security, money, public API breaks, force-push-style git); **or** the user asks for a second opinion. | For small decisions, routine edits, style questions, or to double-check yourself out of habit. |
| `aog_research` | The answer depends on current information you cannot get reliably: recent releases, prices, changed APIs, news. | For anything in the repo or your own knowledge. |
| `aog_image` | The user asks for an image, a picture or scene, a style mock-up, or photo-style imagery for a dashboard (see Visual work). Leave `agent` unset (codex) unless the user asks for Gemini or a style mock-up. | To illustrate your own answer, or to decorate a dashboard or diagram, unprompted. |
| `aog_usage` | When the user asks, or to see the plan's limit windows before a long run of hand-offs. | — (it makes no model call). |

## Rules

- **One round of hand-offs per decision.** For a big plan, decision or review
  that round is the three parallel consults above; otherwise it is one
  hand-off. Never chain hand-offs (research → consult, consult → consult
  again) without asking the user first.
- **No retries.** If a hand-off fails, times out or returns `over_budget`, tell
  the user the one-line reason and carry on yourself. Do not call it again.
  For `over_budget` (only when a project config sets a cap), say which cap
  and when it resets (both are in the reason).
- **Step-down.** Near the Codex or Gemini plan's 5-hour or weekly limit (90%
  by default), AOG runs a lower-usage model of that seat instead of the one
  asked for, and goes back after the window resets. The reply's `warnings` says which
  model ran and until when: tell the user in one line, and don't retry to get
  the bigger model.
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
