import { env } from "../../../config/env";
import { AIProvider } from "./base.providers";
import { GroqProvider } from "./groq.provider";
import { MeshProvider } from "./mesh.provider";
import { MockProvider } from "./mock.provider";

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
