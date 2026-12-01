export const env = {
  PORT: process.env.PORT || 3000,

  DATABASE_URL:
    process.env.DATABASE_URL || "",

  JWT_SECRET:
    process.env.JWT_SECRET || "supersecret",

  GROQ_API_KEY:
    process.env.GROQ_API_KEY || "",

  OPENAI_API_KEY:
    process.env.OPENAI_API_KEY || "",

  MESH_API_KEY:
    process.env.MESH_API_KEY || "",

  // "mock" forces the offline deterministic provider
  LLM_PROVIDER:
    process.env.LLM_PROVIDER || "",

  REDIS_URL: process.env.REDIS_URL,
  REDIS_HOST:
    process.env.REDIS_HOST || "127.0.0.1",

  NODE_ENV:
    process.env.NODE_ENV || "development",

  // AWS S3
  AWS_ACCESS_KEY_ID:
    process.env.AWS_ACCESS_KEY_ID || "",

  AWS_SECRET_ACCESS_KEY:
    process.env.AWS_SECRET_ACCESS_KEY || "",

  AWS_REGION:
    process.env.AWS_REGION || "us-east-1",

  AWS_S3_BUCKET:
    process.env.AWS_S3_BUCKET || "",

  // Stripe
  STRIPE_SECRET_KEY:
    process.env.STRIPE_SECRET_KEY || "",

  STRIPE_WEBHOOK_SECRET:
    process.env.STRIPE_WEBHOOK_SECRET || "",

  STRIPE_PRICE_PRO:
    process.env.STRIPE_PRICE_PRO || "",

  STRIPE_PRICE_ENTERPRISE:
    process.env.STRIPE_PRICE_ENTERPRISE || "",

  // Integrations
  SLACK_BOT_TOKEN:
    process.env.SLACK_BOT_TOKEN || "",

  GOOGLE_SERVICE_ACCOUNT_EMAIL:
    process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || "",

  GOOGLE_PRIVATE_KEY:
    process.env.GOOGLE_PRIVATE_KEY || "",

  NOTION_API_KEY:
    process.env.NOTION_API_KEY || "",

  CLIENT_URL:
    process.env.CLIENT_URL || "http://localhost:5173",

  SENTRY_DSN:
    process.env.SENTRY_DSN || "",

  RAZORPAY_KEY_ID:
    process.env.RAZORPAY_KEY_ID || "",

  RAZORPAY_KEY_SECRET:
    process.env.RAZORPAY_KEY_SECRET || "",

  RAZORPAY_WEBHOOK_SECRET:
    process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET || "",
};

/**
 * Reads a positive integer limit from the environment. Anything else (a typo
 * such as "30/min", 0, a negative or fractional number) falls back to the
 * default with a warning, because a NaN limit would silently disable the
 * protection it configures: every comparison against NaN is false.
 */
export function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (Number.isInteger(value) && value > 0) return value;
  console.warn(`[config] ${name}="${raw}" is not a positive integer; using ${fallback}`);
  return fallback;
}
