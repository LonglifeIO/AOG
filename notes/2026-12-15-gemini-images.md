# Gemini images, quota label and visual routing (2026-12-15)

## What changed

- **`aog_image` takes `agent: "gemini"`** (optional; codex stays the default
  and its path is unchanged).
  - agy runs with `--sandbox` and an image-only prompt. Its built-in
    `image-generator` subagent calls `generate_image`, which saves a 16:9 or
    1:1 `.jpg` in agy's conversation folder,
    `~/.gemini/antigravity-cli/brain/<conversation_id>/`. AOG copies the
    newest image at the top level of that folder (agy's own copies under
    `.system_generated/` are skipped) to `out_path`.
  - Seat checks (disabled by hand, suspended) apply through
    `AgentManager.spawn` as for any call. Images keep their model (no
    step-down). `effort` is ignored for gemini.
- **Unavailable message.** When agy answers `IMAGE_TOOL_UNAVAILABLE`, AOG no
  longer blames the sign-in: in the first live run the cause was an HTTP 503
  "no capacity" from the image model, and agy passes no reason on.
- **`aog_usage` label.** The gemini line now reads "gemini seat quota
  (Antigravity, from `agy usage`; not the Gemini app's limits): weekly N%
  used, M% left …". The numbers and the step-down maths are unchanged.
- **Switchboard skill: visual work.** Pictures and scenes: `aog_image` with
  the default agent (Codex). Dashboards and diagrams: built as code in the
  session; only when the user asks does Gemini make a style mock-up first, or
  Codex add photo-style imagery.

## What was checked live

- agy makes an image on a signed-in Gemini plan with no API key, install or
  paid service.
- Both seats rewrite the prompt before generating (codex: `revisedPrompt`;
  agy: the subagent's `Prompt`). A successful agy call does not name the
  image model; its C2PA says only "Created by Google Generative AI". Codex's
  C2PA names softwareAgent "ChatGPT", version "gpt-image".
- Output: codex 1672×941 PNG, agy 1344×756 JPEG, for a 16:9 request.
- One agy image call failed with a 503 capacity error (no image); the same
  request succeeded a minute later.

## Quota: two different meters

`agy usage --json` reports the Antigravity account quota: a "Gemini Models"
group and a "Claude and GPT models" group, each with a 5-hour and a weekly
window and their own reset times. That is the quota the gemini seat uses up
(its weekly "left" fell with each agy call). It is not the Gemini app's usage
meter, which has different windows and resets. AOG reads agy's numbers
correctly; the old label ("gemini quota (agy): weekly 16.9% left") was read as
the app's. Whether the step-down should follow agy's meter is a configuration
choice (`agents.gemini.step_down`); nothing was changed.

## Tests

`npm run lint` and `npx vitest run`: 295 passed, 1 skipped. New tests cover
the gemini image path (spawn options, image lookup, effort warning, closed
seat, missing image, unavailable, non-agy binary, invalid agent), the codex
default, `--sandbox` for image calls only, and the quota label.
