/**
 * Builds the README table and an SVG chart from benchmarks/results/*.json.
 *   npx tsx benchmarks/summarize.ts
 * Writes benchmarks/results/summary.md and benchmarks/results/scaling.svg.
 * Reads only files written by run-matrix.sh; it never invents a value.
 */
import fs from "node:fs";
import path from "node:path";

const dir = path.join(__dirname, "results");
const load = (name: string) => {
  const file = path.join(dir, `${name}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
};
const env = load("environment");
const workers = [1, 2, 3].filter((w) => load(`w${w}-saturation`));
if (workers.length === 0) throw new Error("No results in benchmarks/results; run run-matrix.sh first");

const sat = workers.map((w) => load(`w${w}-saturation`));
const steady = workers.map((w) => load(`w${w}-steady`));
const ms = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${v}`);

const rows = workers.map((w, i) => {
  const s = sat[i];
  const t = steady[i];
  return `| ${w} | ${s.throughputRunsPerSec} | ${s.completed}/${s.runs} | ${ms(t?.endToEndMs.p50)} | ${ms(t?.endToEndMs.p95)} | ${ms(t?.endToEndMs.p99)} | ${ms(t?.queueWaitMs.p95)} | ${s.stepsReRun + (t?.stepsReRun ?? 0)} |`;
});

const md = `Measured ${env?.date ?? "?"} at commit \`${env?.git ?? "?"}\` on ${env?.host ?? "?"} (Docker: ${env?.docker ?? "?"}).
Workflow: ${env?.workflow ?? "?"}; mock LLM ${env?.mockLlmLatencyMs ?? "?"} ms per call; worker concurrency ${env?.workerConcurrency ?? "?"}.
Throughput: ${env?.saturation?.rate} runs/s offered for ${env?.saturation?.duration} (above capacity). Latency: ${env?.steady?.rate} runs/s for ${env?.steady?.duration}.

| Workers | Max throughput (runs/s) | Saturation runs completed | e2e p50 (ms) | e2e p95 (ms) | e2e p99 (ms) | queue wait p95 (ms) | Steps re-run |
|---|---|---|---|---|---|---|---|
${rows.join("\n")}
`;
fs.writeFileSync(path.join(dir, "summary.md"), md);

// Bar chart: throughput per worker count. Colours work on light and dark READMEs.
const W = 520, H = 300, pad = { l: 56, r: 20, t: 36, b: 48 };
const max = Math.max(...sat.map((s) => s.throughputRunsPerSec)) * 1.15;
const bw = (W - pad.l - pad.r) / workers.length;
const y = (v: number) => pad.t + (H - pad.t - pad.b) * (1 - v / max);
const ticks = 5;
const grid = Array.from({ length: ticks + 1 }, (_, i) => {
  const v = (max / ticks) * i;
  return `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}" stroke="#8884" />
  <text x="${pad.l - 8}" y="${y(v) + 4}" text-anchor="end" font-size="11" fill="#888">${v.toFixed(0)}</text>`;
}).join("\n  ");
const bars = workers
  .map((w, i) => {
    const v = sat[i].throughputRunsPerSec;
    const x = pad.l + i * bw + bw * 0.2;
    return `<rect x="${x}" y="${y(v)}" width="${bw * 0.6}" height="${H - pad.b - y(v)}" rx="3" fill="#e8712a" />
  <text x="${x + bw * 0.3}" y="${y(v) - 6}" text-anchor="middle" font-size="12" font-weight="600" fill="#888">${v}</text>
  <text x="${x + bw * 0.3}" y="${H - pad.b + 18}" text-anchor="middle" font-size="12" fill="#888">${w} worker${w > 1 ? "s" : ""}</text>`;
  })
  .join("\n  ");
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="system-ui, sans-serif">
  <text x="${pad.l}" y="20" font-size="13" font-weight="600" fill="#888">Completed workflow runs per second (mock LLM, ${env?.mockLlmLatencyMs ?? "?"} ms/call)</text>
  ${grid}
  ${bars}
</svg>
`;
fs.writeFileSync(path.join(dir, "scaling.svg"), svg);
console.log(md);
