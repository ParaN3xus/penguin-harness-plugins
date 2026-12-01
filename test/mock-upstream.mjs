// A stand-in for https://api.mistral.ai/v1 that speaks Mistral's shapes:
// thinking and answer text as content chunks in `delta.content`, and the
// same list on a one-shot answer. Every request body is appended to the log.
import { createServer } from "node:http";
import { appendFileSync, writeFileSync } from "node:fs";

const LOG = new URL("./mock-upstream.log", import.meta.url).pathname;
const PORT = Number(process.env.MOCK_PORT ?? 9471);
writeFileSync(LOG, "");

function record(text) {
  appendFileSync(LOG, `${text}\n`);
}

const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString("utf8");
  record(`### ${req.method} ${req.url}`);
  record(`headers ${JSON.stringify(req.headers)}`);
  record(`body ${body}`);

  if (req.method === "GET" && req.url.startsWith("/v1/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "m", capabilities: { reasoning: true } }] }));
    return;
  }

  // echoes exactly what arrived, so a test can tell whether the body was touched
  if (req.url.startsWith("/v1/echo")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body === "" ? "{}" : body);
    return;
  }

  const request = body ? JSON.parse(body) : {};
  if (!request.stream) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "cmpl-1",
        object: "chat.completion",
        model: request.model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: [
                { type: "thinking", thinking: [{ type: "text", text: "Title " }], closed: true },
                { type: "text", text: "A short chat title" },
              ],
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      }),
    );
    return;
  }

  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const events = [
    {
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            content: [{ type: "thinking", thinking: [{ type: "text", text: "Simple" }], closed: true }],
          },
        },
      ],
    },
    {
      choices: [
        {
          index: 0,
          delta: {
            content: [
              { type: "thinking", thinking: [{ type: "text", text: " arithmetic" }] },
              { type: "text", text: "2+2 =" },
            ],
          },
        },
      ],
    },
    { choices: [{ index: 0, delta: { content: " 4" }, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 } },
  ];

  // write each event in three pieces, splitting a line mid-way, so the proxy's
  // line buffer has to do its job
  for (const event of events) {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    const a = Math.ceil(payload.length / 3);
    for (const piece of [payload.slice(0, a), payload.slice(a, 2 * a), payload.slice(2 * a)]) {
      res.write(piece);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  res.write("data: [DONE]\n\n");
  res.end();
});

server.listen(PORT, "127.0.0.1", () => {
  console.error(`[mock-upstream] http://127.0.0.1:${PORT}/v1 log ${LOG}`);
});
