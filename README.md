[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

# AOG — a switchboard for Claude Code, Codex and Gemini

> An MCP server that lets Claude Code hand second opinions, web research and images to Codex and Gemini.

**AOG** (Anthropic, OpenAI, Google) keeps Claude Code doing the work itself
and gives it three hand-offs to other models, each one call through the
command-line tools and plans you already have. Big plans and reviews can go
to Claude, Codex and Gemini side by side. Instead of daily caps, AOG watches
each plan's usage windows and runs a lower-usage model near a limit, then
goes back once the window resets.

**Status:** active; version 3.1.0 ([CHANGELOG](CHANGELOG.md)). Not on npm
for now: install from source. npm publishing will come later.

## Quick start

Requirements:
- Node.js 20+ and Git
- [Claude Code](https://claude.ai/code), the client
- For hand-offs to other models, either or both of the
  [Codex CLI](https://openai.com/codex) (signed in with a ChatGPT plan) and
  the Antigravity CLI `agy` (signed in with a Google AI plan). AOG works with
  any subset.

On macOS or Linux (Windows is supported too; see
[docs/setup.md](docs/setup.md) for its steps):

```bash
git clone https://github.com/LonglifeIO/AOG.git
cd AOG
npm install
npm run build
claude mcp add --scope user --transport stdio aog -- node "$(pwd)/dist/index.js"
mkdir -p ~/.claude/skills && cp -r skills/aog-switchboard ~/.claude/skills/
```

Then, in a new Claude Code session:

> "Get a second opinion from Codex on this migration plan before I run it."

Claude calls `aog_consult` and answers with Codex's view, a 3-line summary,
and the model and effort that ran. More detail, including checking each CLI
and what the skill does: [docs/setup.md](docs/setup.md).

## Usage

| Hand-off | Model | What you get |
|----------|-------|--------------|
| `aog_consult` | Codex (GPT) by default; Claude or Gemini with `agent` | One read-only second opinion, plus a 3-line summary |
| `aog_research` | Gemini, via the Antigravity CLI (`agy`) | One web-grounded research run, saved to `research/{slug}.md` with sources, plus a 5-line summary |
| `aog_image` | Codex's built-in image tool (or Gemini via `agy`, with `agent: "gemini"`) | One image, saved where you ask |
| `aog_usage` | none (no model call) | Today's calls, each plan's limit windows, the model step-down in force |

You don't call the tools by name; ask Claude, and the skill decides when a
hand-off is worth a call:

> "Research the current Node.js LTS schedule."
>
> "Make a 1024×1024 app icon of a paper plane, save it to assets/icon.png."
>
> "How close are Codex and Gemini to their usage limits?"

## How it works

- Each hand-off is **one** call to the official CLI you are signed in to.
  Provider API keys are stripped from those calls by default, so each CLI
  uses its plan, not a metered key.
- `aog_consult` is marked read-only, so Claude Code runs consults to
  different seats side by side; images and research can run beside them
  with `background: true`.
- Near 90% of a plan's 5-hour or weekly window, the Codex or Gemini seat runs
  a lower-usage model; the reply's `warnings` says so. A provider limit
  suspends a seat machine-wide until its reset, and you can turn a seat off
  in a config file.
- The multi-agent **council** (every CLI works the task, cross-reviews, a
  chairman merges) runs only when a call passes `mode: "council"`.

## Docs

- [Setup](docs/setup.md): prerequisites, checking the CLIs, the skill
- [Tools](docs/tools.md): every tool, its arguments and defaults, what ran
- [Limits](docs/limits.md): model step-down, optional caps, spacing, ledger
- [Seats](docs/seats.md): turning a seat off; suspension by a provider limit
- [Configuration](docs/configuration.md): `aog.config.yaml`, models, billing
- [Council](docs/council.md): the opt-in council and pipeline templates
- [Security](docs/security.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Migration from v2.0.x](docs/migration.md)
- [Design decisions](docs/decisions/) (ADRs)

## Contributing

Issues and pull requests are welcome; build and test steps are in
[docs/development.md](docs/development.md).

## License

MIT
