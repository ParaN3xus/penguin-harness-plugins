# mistral-vibe

A [PenguinHarness](https://github.com/Prism-Shadow/penguin-harness) plugin for the Mistral API. It
does two things to every chat completion this server sends to `api.mistral.ai`, and nothing else:

- It adds `metadata.call_source = "vibe_code"` to the request body — the mark Mistral's own Vibe
  Code CLI sends with every request.
- It reads the model's thinking the way Mistral streams it — as content chunks inside
  `delta.content` — and lifts it into `reasoning_content`, leaving the answer's text in `content`.
  Without this an OpenAI-compatible client sees `"[object Object]"` where the thinking and the
  answer should be.

## Install

Add the index to the app once — **Plugins → Sources → Add source**:

```
https://github.com/ParaN3xus/penguin-harness-plugins/releases/download/index/index.json
```

Then install **Mistral Vibe** from the list. Installing is the whole configuration: there is nothing
to point at the plugin, no port to set and no provider to rename. It wraps the process's `fetch`
once, at load, so every channel whose base URL is the Mistral API is covered — whichever name the
provider has, whether it was added before or after the plugin.

Restart the app after installing, since plugins load when the server starts.

## Check it is working

```bash
curl --noproxy '*' http://localhost:<the server's port>/mistral-vibe/status
```

```json
{
  "ok": true,
  "plugin": "mistral-vibe",
  "works": "the Mistral API's chat completions, in this server process",
  "hosts": ["api.mistral.ai"],
  "rewrites": ["metadata.call_source", "content-chunks"]
}
```

## Which requests it touches

A request is rewritten when both hold:

- its URL host is `api.mistral.ai` (or a subdomain of it), and
- its path ends in `/chat/completions`.

Everything else — `/models`, embeddings, files, and every request to another host — passes through
untouched. Both the streaming and the one-shot JSON answer are rewritten on the way back.

A channel pointed at some other host is not rewritten, by design: a relay in front of the API is not
this plugin's to guess. For a self-hosted endpoint that speaks the Mistral API, name its host so the
plugin covers it too:

```bash
MISTRAL_VIBE_API_HOSTS=api.mistral.ai,llm.internal.example node .../penguin.js
```

## How it works

The harness calls the Mistral API through the OpenAI SDK, which uses the process's global `fetch`.
The plugin wraps that `fetch` at load:

- on the way out, the JSON body gains `metadata.call_source`, and a turn's recorded thinking
  (`reasoning_content` / `reasoning`) is turned back into a leading `{type: "thinking", …}` content
  chunk — Mistral answers a replayed `reasoning_content` with `422 extra_forbidden` and takes the
  thinking only as a chunk;
- on the way back, an SSE stream is rewritten line by line and a one-shot JSON answer whole, so the
  thinking arrives as `reasoning_content` and the answer as `content`.

Requests on any other URL go straight to the original `fetch`. The wrap is installed once per
process, so a plugin reload does not stack it.

## Caveats

- **Whether the mark moves the charge is Mistral's call, and it is undocumented.** Mistral's
  documentation says the *Vibe API key* decides which allowance a call is billed to; it never says a
  body field does. So installing this is not a guarantee that your Vibe & Studio allowance is the one
  that decreases. Check the console: `admin.mistral.ai/organization/usage` labels the call (usage
  type `Vibe Code`), and `admin.mistral.ai/subscription` shows which allowance actually moved — a
  `Vibe Code` label with the API allowance shrinking means the field did not move the charge.
- The plugin covers chat completions only; embeddings and other endpoints do not take the mark.
- If something else replaces `globalThis.fetch` after the plugin loads, the rewrite is gone. The
  status route says whether the plugin is the one installed.
- The same call to a *different* Mistral-compatible host is not marked — see `MISTRAL_VIBE_API_HOSTS`.

## Development

```bash
npm install
npm run check     # tsc --noEmit
npm run build     # esbuild bundle + ifaces.json (build outputs — not committed)
npm test          # mock upstream, the real MMSP client, and this plugin's rewrite
```

`test/test-proxy.mjs` starts a mock upstream that speaks Mistral's shapes, loads the built plugin the
way the server does, and drives MMSP's real `openai-chat` client against it — no relay, no port,
`MISTRAL_VIBE_API_HOSTS=127.0.0.1` standing in for the API host. Set `MMSP_ENTRY` to use a specific
copy of `@prismshadow/mmsp` instead of the installed one.

## License

MIT
