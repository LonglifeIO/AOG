# Setup

Back to the [README](../README.md).

## Prerequisites

- **Node.js** >= 20 and **Git**
- Signed in to the CLIs you want to use (each with its own subscription):
  - [Claude Code](https://claude.ai/code): the client; AOG's default solo agent
  - [Codex CLI](https://openai.com/codex) (ChatGPT plan): consult and image
  - Antigravity CLI `agy` (Google AI plan): research; consults and images
    with `agent: "gemini"`

AOG works with any subset. A hand-off whose CLI is missing fails fast with a
one-line reason.

Windows, macOS and Linux are supported. On Windows AOG runs natively; WSL is
not needed.

## 1. Check the CLIs

```bash
claude --version
codex --version     # 0.16x+; `codex login status` should say ChatGPT
agy --version       # `agy usage` shows your quota
```

## 2. Install and register AOG

AOG is not published on npm at the moment (that will come later), so build
it from source and point Claude Code at the build:

```bash
git clone https://github.com/LonglifeIO/AOG.git
cd AOG
npm install
npm run build
claude mcp add --scope user --transport stdio aog -- node /path/to/AOG/dist/index.js
```

`--scope user` makes AOG available in every project. Without it, Claude Code
registers it for the current folder only (the AOG clone).

## 3. Add the skill

Copy `skills/aog-switchboard/` into your Claude Code skills folder
(`~/.claude/skills/` or your project's `.claude/skills/`). The skill tells
Claude when a hand-off is worth a call:
- small decisions stay in the session (with its advisor, if it has one);
- **consult** for big or longer plans, decisions and reviews (Claude, Codex
  and Gemini in parallel), for high-stakes or irreversible changes, or when
  you ask;
- **research** only when the answer needs current sources;
- **image**: pictures and scenes from Codex (Astra). Dashboards and diagrams
  are built as code in the session; only when you ask does Gemini make a
  style mock-up first, or Astra add photo-style imagery;
- never chain hand-offs without asking.

## 4. Try it

> "Get a second opinion from Codex on this migration plan before I run it."

> "Research the current Node.js LTS schedule."

> "Make a 1024×1024 app icon of a paper plane, save it to assets/icon.png."

> "How close are Codex and Gemini to their usage limits?"
