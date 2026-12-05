# Server-side OpenAI key (no secret in the browser)

**Superseded by ADR-0012:** the Companion no longer uses OpenAI or any key.

The OpenAI API key is held **only on the backend** and never reaches the browser. This supersedes the "direct browser → OpenAI call with a BYO key" part of ADR-0006.

The previous design read `VITE_OPENAI_API_KEY` in the frontend. The `VITE_` prefix makes Vite **inline that value into the client JS bundle**, and the browser then called `api.openai.com` with `Authorization: Bearer <key>` directly. That exposes the secret: it sits in the served JS and in every request's headers (visible in DevTools, to browser extensions, and to any TLS-terminating proxy on the network), and it would be handed to every visitor if the frontend were ever served to anyone else. Putting a secret in client code is simply not how this should be done — `.gitignore` keeps the key out of git, but does nothing about the bundle.

New shape (ADR-0008 backend made this cheap):
- Frontend `POST /api/ai` with `{ mode, instruction, window_text, source, model }` — **no key, no Authorization header**, and it never contacts OpenAI directly.
- Backend reads `OPENAI_API_KEY` from its environment (`.env` sourced by `start.sh` into the server process), builds the Responses API request (prompt assembly + `web_search` tool selection moved to `backend/app/ai.py`), calls OpenAI, and returns only the resulting text.
- `GET /api/ai/status` returns just `{ has_key: bool }` so the panel can show key status without ever seeing the key.
- 503 when the server has no key → the panel shows a "set OPENAI_API_KEY" message; upstream OpenAI errors are relayed with their status.

Env var renamed `VITE_OPENAI_API_KEY` → `OPENAI_API_KEY` (the `VITE_` prefix is exactly what must be avoided). Verified in-browser: the request to `/api/ai` carries no Authorization header, the key is absent from the served bundle, and the browser makes zero calls to `openai.com`. Trade-off: one extra local hop (browser → backend → OpenAI); accepted — it's the correct boundary and also enables future server-side caching/rate-limiting.
