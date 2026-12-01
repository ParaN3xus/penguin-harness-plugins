// Exercises the plugin's real fetch rewrite with MMSP's real openai-chat client, against a mock
// upstream that speaks Mistral's shapes. No relay and no port: the plugin wraps global fetch in
// this process, so the client talks to the mock exactly as it would talk to api.mistral.ai.
import http from "node:http";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";

const HERE = new URL("./", import.meta.url).pathname;
const MOCK = process.env.MOCK_UPSTREAM ?? "http://127.0.0.1:9471";
const UPSTREAM_PORT = new URL(MOCK).port;
const LOG = `${HERE}mock-upstream.log`;

// A self-hosted endpoint stands in for api.mistral.ai, which is the one thing a user sets.
process.env.MISTRAL_VIBE_API_HOSTS = "127.0.0.1";

const require = createRequire(import.meta.url);
const { AutoLLMClient } = require(process.env.MMSP_ENTRY ?? require.resolve("@prismshadow/mmsp"));
const ENTRY = process.env.PROXY_ENTRY ?? `${HERE}../dist/index.js`;
const pluginModule = await import(pathToFileURL(ENTRY).pathname);
const { Hono } = await import("hono");

let failures = 0;
function check(name, condition, detail = "") {
  console.log(`${condition ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!condition) failures += 1;
}

const mock = spawn(process.execPath, [`${HERE}mock-upstream.mjs`], {
  env: { ...process.env, MOCK_PORT: UPSTREAM_PORT },
  stdio: ["ignore", "inherit", "inherit"],
});
await new Promise((resolve) => setTimeout(resolve, 400));

// load the plugin the way the server does: instantiate the module and call setup()
const PluginClass = pluginModule.default.modules[0];
const plugin = new PluginClass();
plugin.setup();

const mounted = new Hono();
mounted.route("/mistral-vibe", plugin.routes);

function calls() {
  return readFileSync(LOG, "utf8")
    .split("\n")
    .filter((line) => line.startsWith("body "))
    .map((line) => JSON.parse(line.slice(5)));
}

const client = new AutoLLMClient({
  model: "zai-glm-5-3",
  clientType: "openai-chat",
  apiKey: "tk",
  baseUrl: `${MOCK}/v1`,
});

async function stream(messages) {
  const out = { thinking: "", text: "", thinkingFidelity: [] };
  for await (const event of client.streamingResponse({ messages, config: {} })) {
    for (const item of event.content_items ?? []) {
      if (item.type === "thinking.delta") out.thinking += item.thinking;
      if (item.type === "thinking.done") out.thinkingFidelity.push(item.fidelity);
      if (item.type === "text.delta") out.text += item.text;
    }
  }
  return out;
}

// 1. a fresh turn through the real SDK: the thinking and the answer both arrive, no "[object Object]"
const first = await stream([{ role: "user", content_items: [{ type: "text.done", text: "2+2?" }] }]);
check("thinking arrives", first.thinking === "Simple arithmetic", JSON.stringify(first.thinking));
check("answer arrives", first.text === "2+2 = 4", JSON.stringify(first.text));
check("no [object Object]", !`${first.thinking}${first.text}`.includes("[object Object]"));
check(
  "thinking fidelity names reasoning_content",
  first.thinkingFidelity.length === 1 && first.thinkingFidelity[0]?.reasoning_field === "reasoning_content",
  JSON.stringify(first.thinkingFidelity),
);
check(
  "the client reached the API URL itself, no relay",
  calls().at(-1)?.metadata?.call_source === "vibe_code",
  JSON.stringify(calls().at(-1)?.metadata),
);

// 2. a replay of a turn that thought: it goes back as a leading thinking chunk, never as
//    reasoning_content (Mistral answers 422 to that)
writeFileSync(LOG, "");
const replay = await stream([
  { role: "user", content_items: [{ type: "text.done", text: "2+2?" }] },
  {
    role: "assistant",
    content_items: [
      { type: "thinking.done", thinking: "Simple arithmetic", fidelity: { item_id: "reasoning_content", reasoning_field: "reasoning_content" } },
      { type: "text.done", text: "2+2 = 4" },
    ],
  },
  { role: "user", content_items: [{ type: "text.done", text: "and 3+3?" }] },
]);
check("replay answers again", replay.text === "2+2 = 4", JSON.stringify(replay.text));
const sent = calls();
check("upstream saw exactly one completion call", sent.length === 1, String(sent.length));
const replayed = sent.at(-1)?.messages?.[1] ?? {};
check(
  "no reasoning_content on the way back",
  !("reasoning_content" in replayed) && !("reasoning" in replayed),
  JSON.stringify(replayed),
);
check(
  "thinking goes back as a leading content chunk",
  Array.isArray(replayed.content) &&
    replayed.content[0]?.type === "thinking" &&
    replayed.content[0]?.thinking?.[0]?.text === "Simple arithmetic" &&
    replayed.content[1]?.type === "text" &&
    replayed.content[1]?.text === "2+2 = 4",
  JSON.stringify(replayed.content),
);

// 3. a body already carrying a thinking chunk (what MMSP's own mistral plugin sends) is left alone
writeFileSync(LOG, "");
const already = [{ type: "thinking", thinking: [{ type: "text", text: "kept" }], closed: true }];
await fetch(`${MOCK}/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "m", stream: false, messages: [{ role: "assistant", content: already }] }),
});
check(
  "a content chunk list goes back as it came",
  JSON.stringify(calls().at(-1)?.messages?.[0]?.content) === JSON.stringify(already),
  JSON.stringify(calls().at(-1)?.messages?.[0]?.content),
);

// 4. a one-shot answer, the shape a title request takes
const answer = await fetch(`${MOCK}/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream: false }),
});
const message = (await answer.json()).choices?.[0]?.message ?? {};
check("one-shot answer carries the text", message.content === "A short chat title", JSON.stringify(message.content));
check("one-shot answer carries the thinking", message.reasoning_content === "Title ", JSON.stringify(message.reasoning_content));

// 5. a request that is not a chat completion, and one that is not the Mistral host, are untouched
writeFileSync(LOG, "");
const echo = await fetch(`${MOCK}/v1/echo`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ a: 1 }),
});
check("a non-completion path keeps its body", JSON.stringify(await echo.json()) === JSON.stringify({ a: 1 }), "");
check("a non-completion path carries no mark", !("metadata" in (calls().at(-1) ?? {})), JSON.stringify(calls().at(-1)));

// 6. the status route reports what it covers, on the port the request arrived at
const status = await mounted.fetch(new Request("http://127.0.0.1:41999/mistral-vibe/status"));
const report = await status.json();
check("status names the host it rewrites", JSON.stringify(report.hosts) === JSON.stringify(["127.0.0.1"]), JSON.stringify(report.hosts));
check("status names the rewrites", (report.rewrites ?? []).includes("content-chunks"), JSON.stringify(report.rewrites));

// 7. loading the plugin twice does not wrap fetch twice
const before = globalThis.fetch;
new PluginClass().setup();
check("the rewrite installs once", globalThis.fetch === before);

mock.kill();
console.log(failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
