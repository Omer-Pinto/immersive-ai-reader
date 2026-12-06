# The AI Companion is a Claude Code session

The Companion's model is **Claude Code running on this Mac**, used through its own login. No OpenAI, no API key, no per-call charge. Supersedes ADR-0011 and the cloud-LLM part of ADR-0006.

Why: OpenAI was billed per action and each call started from nothing. A reader who asks about ten pages usually has follow-up questions; a session that remembers them is the better fit, and the owner already pays for Claude Code.

Shape (`backend/app/ai.py`, `src/core/llm.ts`, `src/render/summary-panel.ts`):
- Each Run is one headless `claude -p` call. The first of a conversation starts a session; later ones `--resume` it. A passage the conversation already holds is not sent again.
- **One conversation per book**, remembered by the browser. **Clear** forgets it; the next Run starts a new session.
- The panel shows `cd <folder> && claude --resume <id>`, so the same conversation can be continued in a terminal. Sessions are started in `<data folder>/companion`, because Claude Code finds a session only from the folder it was started in.
- Models are Claude Code's aliases (haiku, sonnet, opus, fable): each is the newest of its family that the login can use. Claude Code has no command that lists models.
- The session is an **ordinary Claude Code session**: the owner's tools, MCP servers and skills, under his own permission settings. There is no terminal to ask in, so a tool his settings do not allow is refused (permissions are not bypassed).

Still true: opt-in per action (ADR-0003), nothing secret in the browser.

Accepted: it works only on a Mac where Claude Code is installed and signed in (the panel says so when it is not); answers count against the Claude Code plan's limits; a long conversation grows until cleared.
