import OpenAI from "openai";
import { env } from "../../config/env";
import { logger } from "../../config/logger";

/** Must match the vector(1536) column in the Embedding table. */
export const EMBEDDING_DIMENSIONS = 1536;
const OPENAI_EMBEDDING_MODEL = "text-embedding-ada-002";

/**
 * Offline fallback when no OPENAI_API_KEY is set: feature hashing of lowercase
 * words and word bigrams into 1536 signed buckets, L2-normalised. Texts that
 * share words get a positive cosine similarity, so local hybrid search works
 * without an API key. It is a lexical signal, not a semantic embedding.
 */
export function hashedEmbedding(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const features = [...words, ...words.slice(1).map((w, i) => `${words[i]} ${w}`)];
  for (const f of features) {
    // FNV-1a, 32-bit
    let h = 0x811c9dc5;
    for (let i = 0; i < f.length; i++) {
      h ^= f.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    vec[h % EMBEDDING_DIMENSIONS] += h & 0x80000000 ? -1 : 1;
  }
  const norm = Math.sqrt(vec.reduce((a, v) => a + v * v, 0));
  return norm === 0 ? vec : vec.map((v) => v / norm);
}

const openai = env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: env.OPENAI_API_KEY })
  : null;

export const embeddingService = {
  async generateEmbedding(text: string): Promise<number[]> {
    if (!openai) {
      return hashedEmbedding(text);
    }

    // No silent fallback on API errors: mixing hashed vectors into an index of
    // OpenAI vectors would make similarity scores meaningless. The caller's
    // job retries instead.
    const response = await openai.embeddings.create({
      model: OPENAI_EMBEDDING_MODEL,
      input: text.slice(0, 8000),
    });
    const embedding = response.data[0].embedding;
    if (embedding.length !== EMBEDDING_DIMENSIONS) {
      logger.error(`Embedding has ${embedding.length} dimensions, expected ${EMBEDDING_DIMENSIONS}`);
      throw new Error("Unexpected embedding size");
    }
    return embedding;
  },

  /** Cosine similarity between two vectors */
  cosineSimilarity(a: number[], b: number[]): number {
    const len = Math.min(a.length, b.length);
    let dot = 0, magA = 0, magB = 0;

    for (let i = 0; i < len; i++) {
      dot  += a[i] * b[i];
      magA += a[i] * a[i];
      magB += b[i] * b[i];
    }

    const denom = Math.sqrt(magA) * Math.sqrt(magB);
    return denom === 0 ? 0 : dot / denom;
  },
};
