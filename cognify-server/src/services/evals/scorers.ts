import { llmGateway } from "../ai/circuitBreaker";
import { isMockLLM } from "../ai/providers";
import { parseModelSpec } from "../ai/providers/modelSpec";
import { LLMResult } from "../ai/providers/base.providers";

export type ScorerName = "exact_match" | "llm_judge" | "rubric";
export const SCORERS: ScorerName[] = ["exact_match", "llm_judge", "rubric"];

/** A judged case passes at or above this score. */
export const JUDGE_PASS_THRESHOLD = 0.7;

export interface ScoreResult {
  /** 0..1, or null when the case could not be scored. */
  score: number | null;
  passed: boolean | null;
  reasoning?: string;
  /** Judge LLM usage, when a judge was called. */
  judgeUsage?: Omit<LLMResult, "text">;
}

export interface CaseToScore {
  input: string;
  output: string;
  expected?: string | null;
  criteria?: string[] | null;
}

export const normalize = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

export function exactMatch(output: string, expected: string): ScoreResult {
  const passed = normalize(output) === normalize(expected);
  return { score: passed ? 1 : 0, passed };
}

/** The judge cannot score on the offline mock: its verdicts would be fake. */
export function judgeUnavailableReason(judgeModel?: string | null): string | null {
  const spec = parseModelSpec(judgeModel);
  if (spec.kind === "mock" || (spec.kind === "default" && isMockLLM())) {
    return "LLM judge is not available on the mock provider; set GROQ_API_KEY or MESH_API_KEY";
  }
  return null;
}

/** First JSON object in a model reply (tolerates code fences and prose around it). */
export function extractJsonObject(text: string): any {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("judge reply contained no JSON object");
  return JSON.parse(body.slice(start, end + 1));
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

export function judgePrompt(c: CaseToScore): string {
  return `You are grading an AI assistant's answer against a reference answer.

Question / input:
${c.input}

Reference answer:
${c.expected}

Assistant's answer:
${c.output}

Score how well the assistant's answer matches the reference in meaning and correctness (wording may differ).
Reply with ONLY a JSON object: {"score": <number from 0 to 1>, "reasoning": "<one sentence>"}`;
}

export function rubricPrompt(c: CaseToScore): string {
  const list = (c.criteria || []).map((k, i) => `${i + 1}. ${k}`).join("\n");
  return `You are grading an AI assistant's answer against a rubric.

Input:
${c.input}

Assistant's answer:
${c.output}

Criteria:
${list}

For each criterion decide whether the answer meets it.
Reply with ONLY a JSON object: {"results": [{"criterion": <number>, "met": <true|false>, "reason": "<short>"}]}`;
}

export async function llmJudge(c: CaseToScore, judgeModel?: string | null): Promise<ScoreResult> {
  const unavailable = judgeUnavailableReason(judgeModel);
  if (unavailable) return { score: null, passed: null, reasoning: unavailable };
  const { text, ...judgeUsage } = await llmGateway.complete(judgePrompt(c), { model: judgeModel ?? undefined, temperature: 0 });
  const parsed = extractJsonObject(text);
  const raw = Number(parsed.score);
  if (!Number.isFinite(raw)) throw new Error("judge reply had no numeric score");
  const score = clamp01(raw);
  return { score, passed: score >= JUDGE_PASS_THRESHOLD, reasoning: String(parsed.reasoning ?? ""), judgeUsage };
}

/** Score = fraction of criteria met; the case passes only if all are met. */
export async function rubric(c: CaseToScore, judgeModel?: string | null): Promise<ScoreResult> {
  const unavailable = judgeUnavailableReason(judgeModel);
  if (unavailable) return { score: null, passed: null, reasoning: unavailable };
  const criteria = c.criteria || [];
  const { text, ...judgeUsage } = await llmGateway.complete(rubricPrompt(c), { model: judgeModel ?? undefined, temperature: 0 });
  const results: any[] = extractJsonObject(text).results;
  if (!Array.isArray(results)) throw new Error("judge reply had no results array");
  const met = criteria.map((_, i) => results.find((r) => Number(r.criterion) === i + 1)?.met === true);
  const score = met.filter(Boolean).length / criteria.length;
  const reasoning = results.map((r) => `${r.criterion}: ${r.met ? "met" : "not met"}${r.reason ? ` (${r.reason})` : ""}`).join("; ");
  return { score, passed: met.every(Boolean), reasoning, judgeUsage };
}

export async function scoreCase(scorer: ScorerName, c: CaseToScore, judgeModel?: string | null): Promise<ScoreResult> {
  switch (scorer) {
    case "exact_match":
      return exactMatch(c.output, c.expected ?? "");
    case "llm_judge":
      return llmJudge(c, judgeModel);
    case "rubric":
      return rubric(c, judgeModel);
  }
}

/** Nearest-rank percentile of a list of numbers (null for an empty list). */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

/** Fills {{input}} in a prompt template; without the placeholder the input is appended. */
export function renderPrompt(template: string, input: string): string {
  return template.includes("{{input}}") ? template.split("{{input}}").join(input) : `${template}\n\nInput:\n${input}`;
}

/** Credits charged per case: one generation, plus one judge call for judged scorers. */
export const creditsPerCase = (scorer: ScorerName) => (scorer === "exact_match" ? 1 : 2);
