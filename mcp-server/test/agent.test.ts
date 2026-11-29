import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import { GoogleGenAI } from "@google/genai";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { PendingActions } from "../src/actions.js";
import { Agent } from "../src/agent.js";
import { createApp } from "../src/app.js";
import { Conversations } from "../src/conversations.js";
import { createGrpcClients, type GrpcClients } from "../src/grpc.js";
import { functionCall, type GeminiRequest, startFakeGemini, text } from "./fake-gemini.js";
import { PROTO_DIR, startFakeServices } from "./fake-services.js";

const SECRET = "test-secret-with-at-least-32-characters";

let services: Awaited<ReturnType<typeof startFakeServices>>;
let gemini: Awaited<ReturnType<typeof startFakeGemini>>;
let grpc: GrpcClients;
const servers: Server[] = [];

function tokenFor(role: "customer" | "admin", userId = "usr_misty") {
  return jwt.sign({ sub: userId, email: "misty@example.com", role }, SECRET, { algorithm: "HS256" });
}

function listen(agent: Agent | null) {
  const app = createApp({ jwtSecret: SECRET, grpc, actions: new PendingActions(), agent, conversations: new Conversations() });
  const server = app.listen(0);
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

let baseUrl: string;

async function post(path: string, token: string | null, body?: object, url = baseUrl) {
  const response = await fetch(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

function lastMessage(request: GeminiRequest) {
  return request.contents.at(-1)!;
}

function toolNames(request: GeminiRequest) {
  return request.tools![0]!.functionDeclarations.map((tool) => tool.name);
}

function system(request: GeminiRequest) {
  return request.systemInstruction!.parts.map((part) => part.text).join("");
}

beforeAll(async () => {
  services = await startFakeServices();
  gemini = await startFakeGemini();
  grpc = createGrpcClients({
    port: 0,
    jwtSecret: SECRET,
    protoDir: PROTO_DIR,
    grpcDeadlineMs: 2000,
    geminiApiKey: undefined,
    geminiModel: "gemini-3.5-flash-lite",
    geminiThinking: undefined,
    targets: Object.fromEntries(
      ["catalog", "orders", "inventory", "users", "notifications"].map((name) => [name, services.target]),
    ) as any,
  });
  const client = new GoogleGenAI({
    apiKey: "test-key",
    httpOptions: { baseUrl: gemini.url, retryOptions: { attempts: 1 } },
  });
  baseUrl = listen(new Agent(client, "gemini-3.5-flash-lite"));
});

afterAll(() => {
  servers.forEach((server) => server.close());
  grpc?.close();
  services?.stop();
  gemini?.stop();
});

beforeEach(() => {
  services.calls.length = 0;
  services.carts.clear();
  gemini.requests.length = 0;
  gemini.replies.length = 0;
});

describe("POST /chat", () => {
  it("runs the tools Gemini asks for and returns its answer", async () => {
    gemini.replies.push(
      functionCall(["search_products", { energy_type: "Water", max_price_usd: 30 }]),
      text("Tengo Blastoise ex a $8.99."),
    );

    const { status, body } = await post("/chat", tokenFor("customer"), { message: "cartas de agua bajo 30 dólares" });

    expect(status).toBe(200);
    expect(body).toMatchObject({ reply: "Tengo Blastoise ex a $8.99.", actions: [] });
    expect(body.conversationId).toMatch(/^conv_/);
    expect(services.calls.find((c) => c.method === "CatalogService.SearchProducts")!.request).toMatchObject({
      energyType: "Water",
      maxPriceCents: 3000,
    });

    const [first, second] = gemini.requests as [GeminiRequest, GeminiRequest];
    expect(first.model).toBe("gemini-3.5-flash-lite");
    expect(toolNames(first)).not.toContain("set_stock");
    expect(lastMessage(second).role).toBe("user");
    expect(lastMessage(second).parts[0]).toMatchObject({
      functionResponse: { id: "call_search_products", name: "search_products" },
    });
    expect(JSON.stringify(lastMessage(second).parts[0])).toContain("Blastoise ex");
  });

  it("returns the purchase it prepared, which only runs when the user confirms", async () => {
    gemini.replies.push(
      functionCall(["add_to_cart", { product_id: "prd_box" }]),
      functionCall(["checkout"]),
      text("Preparé la compra: presiona Confirmar."),
    );
    const token = tokenFor("customer");

    const { body } = await post("/chat", token, { message: "compra la booster box de Obsidian Flames" });

    expect(body.actions).toHaveLength(1);
    expect(body.actions[0]).toMatchObject({ kind: "checkout", summary: "Buy 1 product(s) for $149.99" });
    expect(services.calls.filter((c) => c.method === "OrdersService.Checkout")).toHaveLength(0);

    const confirmed = await post(`/actions/${body.actions[0].actionId}/confirm`, token);
    expect(confirmed).toMatchObject({ status: 200, body: { kind: "checkout", result: { status: "PENDING" } } });
  });

  it("runs several function calls of the same reply and answers them together", async () => {
    gemini.replies.push(
      functionCall(["check_stock", { product_ids: ["prd_box"] }], ["get_cart"]),
      text("Quedan 2 y tu carrito está vacío."),
    );

    await post("/chat", tokenFor("customer"), { message: "¿hay stock de la booster box? ¿y mi carrito?" });

    const results = lastMessage(gemini.requests[1]!);
    expect(results.role).toBe("user");
    expect(results.parts.map((part: any) => part.functionResponse.name)).toEqual(["check_stock", "get_cart"]);
    expect(gemini.requests[1]!.contents.map((m) => m.role)).toEqual(["user", "model", "user"]);
  });

  it("gives customers and admins different instructions and tools", async () => {
    gemini.replies.push(text("¡Hola!"), text("Hola, ¿qué revisamos?"));

    await post("/chat", tokenFor("customer"), { message: "hola" });
    await post("/chat", tokenFor("admin"), { message: "hola" });

    const [customer, admin] = gemini.requests as [GeminiRequest, GeminiRequest];
    expect(system(customer)).toContain("shopping assistant");
    expect(system(customer)).not.toContain("set_stock");
    expect(system(admin)).toContain("staff assistant");
    expect(toolNames(admin)).toEqual(expect.arrayContaining(["list_low_stock", "set_stock"]));
  });

  it("lets an admin prepare a stock change that only runs when confirmed", async () => {
    gemini.replies.push(
      functionCall(["set_stock", { product_id: "prd_box", available: 10 }]),
      text("Preparé el cambio: presiona Confirmar."),
    );
    const token = tokenFor("admin");

    const { body } = await post("/chat", token, { message: "deja 10 booster boxes de Obsidian Flames" });

    expect(body.actions[0]).toMatchObject({ kind: "set_stock", details: { current_available: 2, new_available: 10 } });
    expect(services.calls.filter((c) => c.method === "InventoryService.SetStock")).toHaveLength(0);

    const confirmed = await post(`/actions/${body.actions[0].actionId}/confirm`, token);
    expect(confirmed).toMatchObject({ status: 200, body: { kind: "set_stock", result: { available: 10 } } });
  });

  it("sends tool errors to Gemini so it can explain them", async () => {
    gemini.replies.push(functionCall(["get_order", { order_id: "ord_x" }]), text("No encontré ese pedido."));

    await post("/chat", tokenFor("customer"), { message: "¿qué pasó con mi pedido ord_x?" });

    expect(lastMessage(gemini.requests[1]!).parts[0]).toMatchObject({
      functionResponse: { name: "get_order", response: { error: "order not found" } },
    });
  });

  it("continues a conversation only for the user who started it", async () => {
    gemini.replies.push(text("¡Hola!"), text("Claro."), text("Hola, ¿en qué te ayudo?"));
    const first = await post("/chat", tokenFor("customer"), { message: "hola" });
    const { conversationId } = first.body;

    const second = await post("/chat", tokenFor("customer"), { message: "¿me ayudas?", conversationId });
    const stranger = await post("/chat", tokenFor("customer", "usr_brock"), { message: "hola", conversationId });

    expect(second.body.conversationId).toBe(conversationId);
    expect(gemini.requests[1]!.contents.map((m) => m.role)).toEqual(["user", "model", "user"]);
    expect(stranger.body.conversationId).not.toBe(conversationId);
    expect(gemini.requests[2]!.contents).toHaveLength(1);
  });

  it("answers 503 when Gemini is unavailable and keeps the conversation as it was", async () => {
    gemini.replies.push(text("¡Hola!"));
    const { body } = await post("/chat", tokenFor("customer"), { message: "hola" });

    const failed = await post("/chat", tokenFor("customer"), { message: "¿sigues ahí?", conversationId: body.conversationId });
    gemini.replies.push(text("Sí."));
    await post("/chat", tokenFor("customer"), { message: "¿y ahora?", conversationId: body.conversationId });

    expect(failed.status).toBe(503);
    expect(gemini.requests.at(-1)!.contents).toHaveLength(3);
  });

  it("validates the request before calling Gemini", async () => {
    const noToken = await post("/chat", null, { message: "hola" });
    const empty = await post("/chat", tokenFor("customer"), { message: "  " });
    const noKey = await post("/chat", tokenFor("customer"), { message: "hola" }, listen(null));

    expect([noToken.status, empty.status, noKey.status]).toEqual([401, 400, 503]);
    expect(gemini.requests).toHaveLength(0);
  });
});
