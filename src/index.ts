import { Bind, Component } from "@prismshadow/penguin-core/kernel";
import { Hono } from "hono";

/**
 * The API hosts this plugin rewrites: whoever the channel is called and whatever it sits on,
 * a request to the Mistral API is the one rewritten (see `isMistralChatCompletion`).
 * `MISTRAL_VIBE_API_HOSTS` overrides the list, comma separated, for a self-hosted endpoint or a
 * test — the one thing a user has to set, and only when they are not on Mistral's own URL.
 */
const HOSTS = (process.env.MISTRAL_VIBE_API_HOSTS ?? "api.mistral.ai")
  .split(",")
  .map((host) => host.trim().toLowerCase())
  .filter((host) => host !== "");

/** The mark that says this process already carries this plugin's fetch. */
const INSTALLED = Symbol.for("mistral-vibe/fetch");

/**
 * The mark Mistral's own Vibe Code CLI sends with every request (`metadata.call_source`).
 * Mistral attributes requests that carry it to the subscription's Vibe & Studio allowance;
 * third-party traffic without it is billed to the pay-as-you-go API allowance instead.
 */
const CALL_SOURCE = "vibe_code";

/**
 * The text of a content chunk's own field: a string, a text block or a list of them.
 */
function chunkText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(chunkText).join("");
  if (value !== null && typeof value === "object") {
    const text = (value as { text?: unknown }).text;
    if (typeof text === "string") return text;
  }
  return "";
}

/**
 * Mistral does not stream `delta.content` as a string but as a list of content chunks, the
 * model's thinking next to the answer's text:
 * `[{type: "thinking", thinking: [{type: "text", text: "…"}]}, {type: "text", text: "…"}]`.
 * An OpenAI-compatible client reads `content` as a string, so a chunk list reaches it as the
 * string `"[object Object]"` per chunk and the thinking is lost. Lift the thinking into
 * `reasoning_content`, which the harness reads as thinking, and leave the text in `content`.
 *
 * Returns whether the argument was such a list and has been rewritten.
 */
function splitContent(delta: unknown): boolean {
  if (delta === null || typeof delta !== "object" || Array.isArray(delta)) return false;
  const chunk = delta as { content?: unknown; reasoning_content?: unknown };
  if (!Array.isArray(chunk.content)) return false;

  let thinking = "";
  let text = "";
  for (const part of chunk.content) {
    if (typeof part === "string") {
      text += part;
    } else if (part !== null && typeof part === "object" && (part as { type?: unknown }).type === "thinking") {
      thinking += chunkText((part as { thinking?: unknown }).thinking);
    } else {
      text += chunkText(part !== null && typeof part === "object" ? (part as { text?: unknown }).text : part);
    }
  }
  chunk.content = text === "" ? null : text;
  if (thinking !== "") {
    const previous = typeof chunk.reasoning_content === "string" ? chunk.reasoning_content : "";
    chunk.reasoning_content = previous + thinking;
  }
  return true;
}

/**
 * Rewrite one SSE line: a `data:` payload whose deltas carry content chunks is sent on with the
 * thinking in `reasoning_content`, every other line (blank, `[DONE]`, a broken payload) unchanged.
 */
function splitLine(line: string): string {
  if (!line.startsWith("data:")) return line;
  const payload = line.slice(5).trim();
  if (payload === "" || payload === "[DONE]") return line;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return line;
  }
  if (parsed === null || typeof parsed !== "object") return line;

  let changed = false;
  const choices = (parsed as { choices?: unknown }).choices;
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      if (choice === null || typeof choice !== "object") continue;
      if (splitContent((choice as { delta?: unknown }).delta)) changed = true;
    }
  }
  return changed ? `data: ${JSON.stringify(parsed)}` : line;
}

/**
 * The same rewrite over an SSE body, line by line, as the bytes arrive.
 */
function splitEventStream(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        let index = buffer.indexOf("\n");
        while (index >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/, "");
          buffer = buffer.slice(index + 1);
          controller.enqueue(encoder.encode(`${splitLine(line)}\n`));
          index = buffer.indexOf("\n");
        }
      },
      flush(controller) {
        buffer += decoder.decode();
        if (buffer !== "") {
          controller.enqueue(encoder.encode(splitLine(buffer.replace(/\r$/, ""))));
        }
      },
    }),
  );
}

/**
 * The same rewrite over a one-shot JSON answer, which a title request takes.
 */
async function splitJsonAnswer(response: Response): Promise<Response> {
  const text = await response.text();
  let body = text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const choices = (parsed as { choices?: unknown }).choices;
      if (Array.isArray(choices)) {
        for (const choice of choices) {
          if (choice === null || typeof choice !== "object") continue;
          splitContent((choice as { message?: unknown }).message);
        }
      }
      body = JSON.stringify(parsed);
    }
  } catch {
    // not JSON after all: forward it untouched
  }
  return withBody(response, body);
}

/**
 * A copy of `response` with another body, and the headers that described the old one dropped.
 */
function withBody(response: Response, body: BodyInit | null): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * The answer in the shape an OpenAI-compatible client reads: the thinking a stream carries as
 * content chunks becomes `reasoning_content`, the answer's text stays in `content`, and every
 * other response is forwarded as it came.
 */
async function adaptResponse(response: Response): Promise<Response> {
  if (response.body === null) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    return withBody(response, splitEventStream(response.body));
  }
  if (contentType.includes("application/json")) {
    return splitJsonAnswer(response);
  }
  return response;
}

/**
 * The request in the shape Mistral takes: `metadata.call_source`, and the thinking a turn
 * recorded sent back the way it came. Mistral answers a replayed `reasoning_content` or
 * `reasoning` with 422 `extra_forbidden` and accepts the thinking only as a leading content
 * chunk, which is also what `splitContent` reads off the stream.
 *
 * Returns the body to send, or null when the text is not a JSON object to rewrite.
 */
export function adaptRequest(text: string): string | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const request = parsed as Record<string, unknown>;
    if (Array.isArray(request.messages)) {
      for (const message of request.messages) {
        if (message === null || typeof message !== "object" || Array.isArray(message)) continue;
        const turn = message as Record<string, unknown>;
        const thinking = turn.reasoning_content || turn.reasoning;
        delete turn.reasoning_content;
        delete turn.reasoning;
        if (thinking) {
          const content =
            typeof turn.content === "string"
              ? [{ type: "text", text: turn.content }]
              : Array.isArray(turn.content)
                ? turn.content
                : [];
          turn.content = [
            { type: "thinking", thinking: [{ type: "text", text: thinking }], closed: true },
            ...content,
          ];
        }
      }
    }
    const metadata: Record<string, unknown> =
      request.metadata !== null &&
      typeof request.metadata === "object" &&
      !Array.isArray(request.metadata)
        ? { ...(request.metadata as Record<string, unknown>) }
        : {};
    request.metadata = { ...metadata, call_source: CALL_SOURCE };
    return JSON.stringify(request);
  } catch {
    return null;
  }
}

/**
 * Whether a URL is a chat completion of the Mistral API, by host and path alone: the channel's
 * name, its model ids and its port are none of this plugin's business, and a relay in front of
 * the API (a different host) is not this plugin's to guess.
 */
export function isMistralChatCompletion(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (!HOSTS.some((name) => host === name || host.endsWith(`.${name}`))) return false;
  return /\/chat\/completions\/?$/.test(parsed.pathname);
}

/** The JSON body of a fetch call, when it is one this plugin rewrites. */
function jsonBody(body: unknown, headers: HeadersInit | undefined): string | null {
  if (typeof body !== "string") return null;
  const type = new Headers(headers).get("content-type") ?? "";
  if (!type.includes("application/json")) return null;
  return body;
}

/**
 * Whether this process already carries the rewrite, and how to see what it did.
 *
 * The harness calls the Mistral API through the SDK's global `fetch`, in this same process. So
 * the plugin does not relay anything — it wraps that `fetch` once, at load, and every later call
 * to the API goes through it, whichever provider the channel is named after and whatever port the
 * server listens on. Nothing is configured: a channel whose base URL is the Mistral API is
 * rewritten, and one that is not is left alone.
 */
function installFetchRewrite(): boolean {
  const scope = globalThis as unknown as Record<PropertyKey, unknown>;
  if (scope[INSTALLED] === true) return false;
  scope[INSTALLED] = true;

  const original = globalThis.fetch;
  const rewritten = async function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!isMistralChatCompletion(url)) return original(input, init);

    // the SDK hands a URL string and a string body; a Request is read and rebuilt instead
    let callInput: RequestInfo | URL = input;
    let callInit = init;
    if (input instanceof Request) {
      if (init !== undefined) return adaptResponse(await original(input, init));
      const text = jsonBody(await input.clone().text(), input.headers);
      const adapted = text === null ? null : adaptRequest(text);
      if (adapted !== null) {
        callInput = input.url;
        callInit = {
          method: input.method,
          headers: input.headers,
          body: adapted,
        };
      }
    } else {
      const text = jsonBody(init?.body, init?.headers);
      const adapted = text === null ? null : adaptRequest(text);
      if (adapted !== null) callInit = { ...init, body: adapted };
    }

    return adaptResponse(await original(callInput, callInit));
  };

  globalThis.fetch = rewritten as typeof fetch;
  return true;
}

@Component({
  contributes: {
    "PluginLibraryModule.cards": [
      {
        id: "mistral-vibe.card",
        title: "Mistral Vibe",
        titleZh: "Mistral Vibe 计费标记",
        descriptionZh:
          "对发往 Mistral API(api.mistral.ai/chat/completions)的请求自动注入 metadata.call_source = \"vibe_code\",让用量计入订阅的 Vibe & Studio 额度而非按量 API 额度;同时把 Mistral 的 thinking 内容块拆成 reasoning_content 与文本。装好即生效:不用改 provider 名字、不用改 base_url、与端口无关。",
        icon: "icon.svg",
      },
    ],
    "HttpModule.routes": [
      {
        id: "mistral-vibe.routes",
        // the status route only; the plugin itself is the fetch rewrite (see setup)
        prefix: "/mistral-vibe",
        auth: "none",
        order: 320,
      },
    ],
  },
})
class MistralVibe {
  @Bind("mistral-vibe.routes")
  routes: unknown;

  setup(): void {
    // The rewrite is the plugin; the route only reports what it covers, on whichever port the
    // server happens to listen on (the URL of the request says which):
    //   curl http://127.0.0.1:<port>/mistral-vibe/status
    installFetchRewrite();

    const app = new Hono();

    app.get("/status", (c) =>
      c.json({
        ok: true,
        plugin: "mistral-vibe",
        works: "the Mistral API's chat completions, in this server process",
        hosts: HOSTS,
        rewrites: ["metadata.call_source", "content-chunks"],
        path: c.req.path,
      }),
    );

    this.routes = app;
  }
}

export default { modules: [MistralVibe] };
