import { config as dotenvConfig } from "dotenv";
import { z } from "zod";

// Load .env file
dotenvConfig();

// Config schema with validation
const configSchema = z.object({
  // Anthropic API
  anthropicApiKey: z.string().min(1, "ANTHROPIC_API_KEY is required"),

  // Gitea
  giteaUrl: z.string().url().default("http://localhost:3000"),
  giteaApiToken: z.string().optional(),
  giteaDefaultOwner: z.string().default("orchestrator"),

  // Database
  dbPath: z.string().default("./data/orchestrator.db"),

  // Orchestrator
  agentPoolSize: z.coerce.number().int().min(1).default(3),
  checkpointIntervalCalls: z.coerce.number().int().min(1).default(10),
  stallTimeoutMs: z.coerce.number().int().min(1000).default(300000),
  humanReviewPollIntervalMs: z.coerce.number().int().min(1000).default(30000),

  // Logging
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export type Config = z.infer<typeof configSchema>;

let cachedConfig: Config | null = null;

function loadConfig(): Config {
  if (cachedConfig) {
    return cachedConfig;
  }

  const raw = {
    anthropicApiKey: process.env.ANTHROPIC_API_KEY,
    giteaUrl: process.env.GITEA_URL,
    giteaApiToken: process.env.GITEA_API_TOKEN,
    giteaDefaultOwner: process.env.GITEA_DEFAULT_OWNER,
    dbPath: process.env.DB_PATH,
    agentPoolSize: process.env.AGENT_POOL_SIZE,
    checkpointIntervalCalls: process.env.CHECKPOINT_INTERVAL_CALLS,
    stallTimeoutMs: process.env.STALL_TIMEOUT_MS,
    humanReviewPollIntervalMs: process.env.HUMAN_REVIEW_POLL_INTERVAL_MS,
    logLevel: process.env.LOG_LEVEL,
  };

  const result = configSchema.safeParse(raw);

  if (!result.success) {
    console.error("Configuration validation failed:");
    console.error(result.error.format());
    process.exit(1);
  }

  cachedConfig = result.data;
  return cachedConfig;
}

export function getConfig(): Config {
  return loadConfig();
}

// For backwards compatibility, export config as a getter
export const config = new Proxy({} as Config, {
  get: (_target, prop) => {
    return loadConfig()[prop as keyof Config];
  },
});
