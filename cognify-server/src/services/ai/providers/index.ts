import { env } from "../../../config/env";
import { AIProvider } from "./base.providers";
import { GroqProvider } from "./groq.provider";
import { MeshProvider } from "./mesh.provider";
import { MockProvider } from "./mock.provider";
import { parseModelSpec } from "./modelSpec";

/**
 * LLM_PROVIDER=mock forces the offline provider. With no provider keys set at
 * all, the mock is also used so a fresh clone can run workflows end to end.
 */
export function isMockLLM(): boolean {
  if (env.LLM_PROVIDER === "mock") return true;
  return !env.MESH_API_KEY && !env.GROQ_API_KEY;
}

export function createProviders(): { primary: AIProvider; fallback: AIProvider } {
  if (isMockLLM()) {
    const mock = new MockProvider();
    return { primary: mock, fallback: mock };
  }
  return { primary: new MeshProvider(), fallback: new GroqProvider() };
}

/**
 * Why a model spec cannot run in this environment, or null if it can.
 * "default" and "mock" always run (default falls back to the mock offline).
 */
export function modelUnavailableReason(model: string | null | undefined): string | null {
  const spec = parseModelSpec(model);
  if (spec.kind !== "provider") return null;
  const keyMissing = spec.provider === "groq" ? !env.GROQ_API_KEY : !env.MESH_API_KEY;
  if (keyMissing || env.LLM_PROVIDER === "mock") {
    return `Model ${model} needs ${spec.provider.toUpperCase()}_API_KEY (and LLM_PROVIDER not set to mock)`;
  }
  return null;
}
