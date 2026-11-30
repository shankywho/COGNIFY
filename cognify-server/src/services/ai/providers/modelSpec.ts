/**
 * Model selection stored on prompt versions and eval runs.
 * - "default": the gateway's normal routing (primary with fallback)
 * - "mock":    the offline deterministic provider
 * - "groq:<model>" / "mesh:<model>": that provider and model, no fallback
 */
export type ModelSpec =
  | { kind: "default" }
  | { kind: "mock" }
  | { kind: "provider"; provider: "groq" | "mesh"; model: string };

const PROVIDER_MODEL = /^(groq|mesh):([\w.\-/:]{1,100})$/;

export function parseModelSpec(spec: string | null | undefined): ModelSpec {
  if (!spec || spec === "default") return { kind: "default" };
  if (spec === "mock") return { kind: "mock" };
  const m = PROVIDER_MODEL.exec(spec);
  if (!m) throw new Error(`Invalid model "${spec}"`);
  return { kind: "provider", provider: m[1] as "groq" | "mesh", model: m[2] };
}

export function isValidModelSpec(spec: unknown): spec is string {
  if (typeof spec !== "string") return false;
  try {
    parseModelSpec(spec);
    return true;
  } catch {
    return false;
  }
}
