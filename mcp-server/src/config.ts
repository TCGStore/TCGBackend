const THINKING = ["minimal", "low", "medium", "high"] as const;
export type Thinking = (typeof THINKING)[number];

export interface Config {
  port: number;
  jwtSecret: string;
  protoDir: string;
  grpcDeadlineMs: number;
  /** Without it /chat answers 503; the MCP tools still work. */
  geminiApiKey: string | undefined;
  geminiModel: string;
  /** Lower is faster; raise it if deck building answers get worse. Unset: the model's default. */
  geminiThinking: Thinking | undefined;
  targets: {
    catalog: string;
    orders: string;
    inventory: string;
    users: string;
    notifications: string;
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 4100),
    jwtSecret: required(env, "JWT_SECRET", "the same value users-service uses"),
    protoDir: env.PROTO_DIR ?? "../proto",
    grpcDeadlineMs: Number(env.GRPC_DEADLINE_MS ?? 5000),
    geminiApiKey: env.GEMINI_API_KEY || undefined,
    // Flash-Lite: the Gemini model with the most requests per day on the free tier.
    geminiModel: env.GEMINI_MODEL || "gemini-3.5-flash-lite",
    geminiThinking: thinking(env.GEMINI_THINKING),
    targets: {
      catalog: env.CATALOG_GRPC_TARGET ?? "localhost:50051",
      orders: env.ORDERS_GRPC_TARGET ?? "localhost:50052",
      inventory: env.INVENTORY_GRPC_TARGET ?? "localhost:50053",
      users: env.USERS_GRPC_TARGET ?? "localhost:50054",
      notifications: env.NOTIFICATIONS_GRPC_TARGET ?? "localhost:50055",
    },
  };
}

function required(env: NodeJS.ProcessEnv, key: string, example: string): string {
  const value = env[key];
  if (!value) {
    throw new Error(`${key} is required, e.g. ${example}`);
  }
  return value;
}

function thinking(value: string | undefined): Thinking | undefined {
  if (!value) {
    return undefined;
  }
  if (!(THINKING as readonly string[]).includes(value)) {
    throw new Error(`GEMINI_THINKING must be one of ${THINKING.join(", ")}`);
  }
  return value as Thinking;
}
