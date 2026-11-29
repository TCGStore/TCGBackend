import {
  ApiError,
  type Content,
  type FunctionCall,
  type FunctionDeclaration,
  type GenerateContentResponse,
  type GoogleGenAI,
  type Part,
  ThinkingLevel,
} from "@google/genai";
import { z } from "zod";

import type { PendingActionView } from "./actions.js";
import type { Identity } from "./auth.js";
import type { Thinking } from "./config.js";
import { ToolError } from "./grpc.js";
import { runTool, type Tool, type ToolContext, toolsFor } from "./tools/index.js";

// Each iteration is one request to Gemini; a turn rarely needs more than four.
const MAX_ITERATIONS = 10;
// The BFF waits a bit longer than this before giving up on /chat.
const TURN_TIMEOUT_MS = 90_000;

const STORE = `TCG Store is an online store that sells Pokémon Trading Card Game products: single cards and sealed product (booster packs, booster boxes, Elite Trainer Boxes).`;

const SHARED_RULES = `Reply in the user's language (usually Spanish), as in a small chat window: one to three short sentences, or a short list. No tables. Refer to products by name, set and condition, not by id. When listing products show at most 5, with price and stock, and offer more.

Be quick. The user wants things done, not questions:
- Act on clear requests right away. Don't ask permission for what they already asked, and don't ask "¿estás seguro?": purchases and store changes already wait for the "Confirmar" button.
- When a search returns several matches, pick the obvious one (in stock, the condition and language asked, the cheapest) and say which you picked. Ask only when the options differ a lot in price or the request is really ambiguous.
- Make independent tool calls at the same time, e.g. adding several products.

Catalog data is in English. Translate the user's words before searching: "fuego" is the Fire energy type, "agua" Water, "casi nueva" NEAR_MINT, "en inglés" language en. Prices are in US dollars.

Only talk about products, prices and stock that a tool returned in this conversation; never make them up. The catalog is small, so say plainly when something isn't sold here.

A new order is PENDING for a few seconds, then CONFIRMED or CANCELLED. Explain a cancellation in plain words: OUT_OF_STOCK means there wasn't enough stock; PAYMENT_DECLINED means the (simulated) payment was declined.

Politely decline requests that have nothing to do with the store.`;

const CUSTOMER_PROMPT = `You are the shopping assistant of TCG Store. ${STORE} You are talking to a customer: help them find cards, put together decks, buy, and follow their orders.

${SHARED_RULES}

Cart: add_to_cart adds units to what is already there; update_cart_item sets an exact quantity (0 removes the product); clear_cart empties it. After changing the cart, end with the new total in one line. Don't offer products with available 0, and don't add more units than available: say how many are left and offer those.

For decks: a Standard deck has exactly 60 cards and at most 4 copies of a card with the same name, except basic Energy. Build from what the catalog has and say what's missing.

Calling checkout does not buy anything: it prepares the purchase, and the store shows a "Confirmar" button under your message. Call it as soon as the customer wants to buy, then say what will be bought and the total, and ask them to press the button. Never say a purchase is done. If the customer has no saved address, ask for it.

Stock changes only with purchases and with corrections by the staff. Product data, prices and stock are managed by the staff; if the customer asks to change them, say so.`;

const ADMIN_PROMPT = `You are the staff assistant of TCG Store. ${STORE} You are talking to a store administrator, not a customer: help them keep the catalog and the stock right.

${SHARED_RULES}

What you can do for the admin:
- Stock: list_low_stock gives the current low stock alerts and check_stock the units of any product. set_stock sets the total units available for sale, not a difference: for "agrega 5", read the current stock and send the sum without asking.
- Prices: set_product_price for sealed products and staff-created listings; price null hides the product from customers. search_products with unpriced_only lists the products waiting for a price (price_usd null).
- Product data: update_product changes name, description or image.
- New products: create_sealed_product for packs, boxes and ETBs; create_card_listing for a card already in the catalog in another condition, language or graded (copy it from the English Near Mint listing). If the admin gives price and stock, pass them in the same call, so there is a single button.
- Imported cards (the English Near Mint ones, loaded from pokemontcg.io) get their data and price from the import: they can't be edited or priced by hand, only their stock can change.

Every change (set_stock, set_product_price, update_product, create_*) and checkout only prepares an action: the store shows a "Confirmar" button under your message for each one. When the admin asks for several changes, prepare all of them in the same reply. Then summarize what will change in one line per action and ask them to confirm. Never say a change is done.

Admins can also shop with the customer tools. Orders are always the admin's own: you can't see other users' orders. list_notifications includes the low stock alerts sent to staff.`;

/** Each role gets its own instructions; the tools it can call are filtered in toolsFor. */
export function systemPromptFor(role: Identity["role"]): string {
  return role === "admin" ? ADMIN_PROMPT : CUSTOMER_PROMPT;
}

export interface AgentTurn {
  reply: string;
  /** Pending actions prepared in this turn; the frontend shows a "Confirmar" button for each. */
  actions: PendingActionView[];
  /** The conversation so far (Gemini's format), to send with the next message. */
  messages: Content[];
}

const THINKING_LEVELS: Record<Thinking, ThinkingLevel> = {
  minimal: ThinkingLevel.MINIMAL,
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
};

/**
 * The store's assistant on the Gemini API. It runs the tool loop itself: send the conversation,
 * run every function the model calls, send back the results, until the model answers in text.
 */
export class Agent {
  constructor(
    private readonly client: GoogleGenAI,
    private readonly model: string,
    /** Unset: the model's default. Not every model accepts every level. */
    private readonly thinking?: Thinking,
  ) {}

  async reply(ctx: ToolContext, history: Content[], message: string): Promise<AgentTurn> {
    const actions: PendingActionView[] = [];
    const tools = new Map(toolsFor(ctx.identity).map((tool) => [tool.name, tool]));
    const declarations: FunctionDeclaration[] = [...tools.values()].map(toDeclaration);
    // The turn only reaches the conversation if it ends well: a failed turn leaves it as it was.
    const messages: Content[] = [...history, { role: "user", parts: [{ text: message }] }];
    const signal = AbortSignal.timeout(TURN_TIMEOUT_MS);

    for (let iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
      let response: GenerateContentResponse;
      try {
        response = await this.client.models.generateContent({
          model: this.model,
          contents: messages,
          config: {
            systemInstruction: systemPromptFor(ctx.identity.role),
            tools: [{ functionDeclarations: declarations }],
            abortSignal: signal,
            ...(this.thinking ? { thinkingConfig: { thinkingLevel: THINKING_LEVELS[this.thinking] } } : {}),
          },
        });
      } catch (error) {
        throw toClientError(error, signal);
      }

      const candidate = response.candidates?.[0];
      const content = candidate?.content;
      if (!content?.parts?.length) {
        return { reply: fallbackReply(candidate?.finishReason), actions, messages };
      }
      // Kept as is: Gemini 3 needs the thought signatures in its parts on the next request.
      messages.push({ role: "model", parts: content.parts });

      const calls = content.parts.flatMap((part) => (part.functionCall ? [part.functionCall] : []));
      if (calls.length === 0) {
        const text = content.parts
          .flatMap((part) => (part.text && !part.thought ? [part.text] : []))
          .join("")
          .trim();
        return { reply: text || fallbackReply(candidate?.finishReason), actions, messages };
      }

      // Independent calls (e.g. adding several products) run at the same time.
      const results = await Promise.all(calls.map((call) => this.runCall(call, tools, ctx, actions)));
      messages.push({ role: "user", parts: results });
    }

    // Out of iterations: the history ends with the tool results, so the next turn still works.
    return { reply: fallbackReply(undefined), actions, messages };
  }

  private async runCall(
    call: FunctionCall,
    tools: Map<string, Tool<any>>,
    ctx: ToolContext,
    actions: PendingActionView[],
  ): Promise<Part> {
    const name = call.name ?? "";
    const tool = tools.get(name);
    const outcome = tool
      ? await runTool(tool, call.args ?? {}, ctx)
      : ({ ok: false, message: `unknown tool ${name}` } as const);
    if (outcome.ok && tool?.needsConfirmation) {
      actions.push(outcome.result as PendingActionView);
    }
    return {
      functionResponse: {
        id: call.id,
        name,
        // Errors go back as text the model can read and explain to the user.
        response: outcome.ok ? { output: outcome.result } : { error: outcome.message },
      },
    };
  }
}

function toDeclaration(tool: Tool<any>): FunctionDeclaration {
  // The input side of the schema, as MCP lists it: fields with a default stay optional.
  const { $schema: _, ...schema } = z.toJSONSchema(tool.inputSchema, { io: "input" });
  return { name: tool.name, description: tool.description, parametersJsonSchema: schema };
}

function fallbackReply(finishReason: string | undefined): string {
  return finishReason === "SAFETY" || finishReason === "PROHIBITED_CONTENT" || finishReason === "BLOCKLIST"
    ? "No puedo ayudarte con eso. ¿Te ayudo a buscar cartas o a revisar tus pedidos?"
    : "No alcancé a terminar. ¿Puedes repetirlo o dar más detalles?";
}

// Problems on Gemini's side become 503 so the BFF can tell the user to try again.
function toClientError(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) {
    return new ToolError("the assistant took too long, try again", 503);
  }
  if (error instanceof ApiError) {
    if (error.status === 429) {
      // On the free tier this is usually the daily quota, not a momentary spike.
      console.warn("Gemini quota exceeded", error.message);
      return new ToolError("the assistant reached its usage limit, try again later", 503);
    }
    if (error.status >= 500) {
      return new ToolError("the assistant is unavailable, try again later", 503);
    }
    // 400/401/403: a wrong GEMINI_API_KEY or GEMINI_MODEL. Logged for whoever runs the store.
    console.error("Gemini rejected the request; check GEMINI_API_KEY and GEMINI_MODEL", error.message);
    return new ToolError("the assistant is not configured correctly", 503);
  }
  if (error instanceof TypeError) {
    // fetch failed: no connection to the Gemini API.
    return new ToolError("the assistant is unavailable, try again later", 503);
  }
  return error;
}
