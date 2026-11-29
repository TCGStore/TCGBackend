import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

type Part = Record<string, unknown>;
interface Reply {
  parts: Part[];
  finishReason: string;
}

export const text = (reply: string): Reply => ({ parts: [{ text: reply }], finishReason: "STOP" });

/** One or more function calls in the same reply, like Gemini's parallel function calling. */
export const functionCall = (...calls: [name: string, args?: object][]): Reply => ({
  parts: calls.map(([name, args = {}]) => ({ functionCall: { id: `call_${name}`, name, args } })),
  finishReason: "STOP",
});

/** A recorded generateContent request, with the model taken from the URL. */
export interface GeminiRequest {
  model: string;
  contents: { role: string; parts: Part[] }[];
  systemInstruction?: { parts: { text: string }[] };
  tools?: { functionDeclarations: { name: string }[] }[];
}

/** Stands in for the Gemini API: answers each generateContent with the next scripted reply, or 500 when none is left. */
export async function startFakeGemini() {
  const requests: GeminiRequest[] = [];
  const replies: Reply[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
    }
    const model = /models\/([^:]+):generateContent/.exec(req.url ?? "")?.[1] ?? "";
    requests.push({ model, ...JSON.parse(raw) });

    const reply = replies.shift();
    if (!reply) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: 500, message: "no scripted reply", status: "INTERNAL" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        candidates: [{ content: { role: "model", parts: reply.parts }, finishReason: reply.finishReason, index: 0 }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
        modelVersion: model,
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    replies,
    stop: () => server.close(),
  };
}
