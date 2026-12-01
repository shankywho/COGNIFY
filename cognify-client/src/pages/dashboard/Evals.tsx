import { useCallback, useEffect, useMemo, useState } from "react";
import { FlaskConical, Plus, Play, ArrowLeftRight, Loader2, AlertCircle } from "lucide-react";
import { api } from "../../utils/api";

// ─── Types (mirror /api/evals responses) ─────────────────────────────────────

interface EvalCase {
  id: string;
  input: string;
  expected: string | null;
  criteria: string[] | null;
}
interface Dataset {
  id: string;
  name: string;
  description: string | null;
  _count?: { cases: number; runs: number };
  cases?: EvalCase[];
}
interface EvalRun {
  id: string;
  status: "PENDING" | "RUNNING" | "COMPLETED" | "FAILED";
  scorer: string;
  model: string;
  judge_model: string | null;
  mean_score: number | null;
  pass_rate: number | null;
  scored_cases: number;
  errored_cases: number;
  total_cases: number;
  p50_latency_ms: number | null;
  p95_latency_ms: number | null;
  prompt_tokens: number;
  completion_tokens: number;
  cost_usd: number;
  judge_cost_usd: number;
  usage_estimated: boolean;
  error: string | null;
  created_at: string;
  prompt_version: { id: string; version: number; title: string; model: string; prompt: { id: string; name: string } };
}
interface EvalResult {
  output: string | null;
  score: number | null;
  passed: boolean | null;
  latency_ms: number | null;
  judge_reasoning: string | null;
  error: string | null;
}
interface Comparison {
  a: EvalRun;
  b: EvalRun;
  cases: { case: EvalCase; a: EvalResult | null; b: EvalResult | null; changed: boolean }[];
}
interface PromptSummary {
  id: string;
  name: string;
}
interface PromptVersion {
  id: string;
  version: number;
  title: string;
  model: string;
}

const SCORERS = [
  { id: "exact_match", label: "Exact match", hint: "Output equals expected (case and whitespace ignored)" },
  { id: "llm_judge", label: "LLM judge", hint: "A judge model scores the output against expected (pass ≥ 0.7)" },
  { id: "rubric", label: "Rubric", hint: "A judge model checks each criterion; pass = all met" },
];

const SAMPLE_CASES = `[
  { "input": "I was charged twice for my subscription", "expected": "billing" },
  { "input": "The export button does nothing", "expected": "bug" }
]`;

// ─── Formatting helpers ──────────────────────────────────────────────────────

const pct = (n: number | null) => (n === null ? "—" : `${(n * 100).toFixed(1)}%`);
const num = (n: number | null, d = 2) => (n === null ? "—" : n.toFixed(d));
const ms = (n: number | null) => (n === null ? "—" : `${n} ms`);
const usd = (n: number) => (n === 0 ? "$0" : `$${n.toFixed(n < 0.01 ? 6 : 4)}`);
const versionLabel = (r: EvalRun) => `${r.prompt_version.prompt.name} v${r.prompt_version.version}`;

/** Word-level diff (LCS) between two short texts; long texts fall back to no highlighting. */
function wordDiff(a: string, b: string): { text: string; kind: "same" | "add" | "del" }[] {
  const x = a.split(/(\s+)/);
  const y = b.split(/(\s+)/);
  if (x.length * y.length > 250_000) return [{ text: b, kind: "same" }];
  const dp = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--)
    for (let j = y.length - 1; j >= 0; j--)
      dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: { text: string; kind: "same" | "add" | "del" }[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) out.push({ text: x[i++], kind: "same" }), j++;
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ text: x[i++], kind: "del" });
    else out.push({ text: y[j++], kind: "add" });
  }
  while (i < x.length) out.push({ text: x[i++], kind: "del" });
  while (j < y.length) out.push({ text: y[j++], kind: "add" });
  return out;
}

const StatusBadge = ({ status }: { status: EvalRun["status"] }) => {
  const style: Record<string, string> = {
    COMPLETED: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
    FAILED: "bg-red-500/15 text-red-400 border-red-500/30",
    RUNNING: "bg-amber-500/15 text-amber-400 border-amber-500/30 animate-pulse",
    PENDING: "bg-neutral-500/15 text-neutral-400 border-neutral-500/30",
  };
  return <span className={`px-1.5 py-0.5 rounded-full text-[9px] font-bold border ${style[status]}`}>{status}</span>;
};

// ─── Page ────────────────────────────────────────────────────────────────────

export default function Evals() {
  const [workspaceId, setWorkspaceId] = useState(localStorage.getItem("activeWorkspaceId") || "");
  const [datasets, setDatasets] = useState<Dataset[]>([]);
  const [selected, setSelected] = useState<Dataset | null>(null);
  const [runs, setRuns] = useState<EvalRun[]>([]);
  const [prompts, setPrompts] = useState<PromptSummary[]>([]);
  const [versions, setVersions] = useState<PromptVersion[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  // New dataset form
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newCases, setNewCases] = useState(SAMPLE_CASES);

  // Run form
  const [promptId, setPromptId] = useState("");
  const [versionId, setVersionId] = useState("");
  const [scorer, setScorer] = useState("exact_match");
  const [judgeModel, setJudgeModel] = useState("default");
  const [starting, setStarting] = useState(false);

  // Compare
  const [picked, setPicked] = useState<string[]>([]);
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [datasetLoading, setDatasetLoading] = useState(false);
  const [comparing, setComparing] = useState(false);

  useEffect(() => {
    const onChange = () => setWorkspaceId(localStorage.getItem("activeWorkspaceId") || "");
    window.addEventListener("activeWorkspaceIdChanged", onChange);
    return () => window.removeEventListener("activeWorkspaceIdChanged", onChange);
  }, []);

  const showError = (err: any, fallback: string) => setError(err?.response?.data?.message || fallback);

  const loadDatasets = useCallback(async () => {
    if (!workspaceId) return;
    setLoading(true);
    try {
      const [ds, ps] = await Promise.all([api.get(`/evals/${workspaceId}/datasets`), api.get(`/prompts/${workspaceId}/prompts`)]);
      setDatasets(ds.data);
      setPrompts(ps.data);
      if (ps.data.length && !promptId) setPromptId(ps.data[0].id);
    } catch (err) {
      showError(err, "Failed to load datasets");
    } finally {
      setLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    setSelected(null);
    setRuns([]);
    setComparison(null);
    loadDatasets();
  }, [loadDatasets]);

  useEffect(() => {
    if (!workspaceId || !promptId) return setVersions([]);
    api
      .get(`/prompts/${workspaceId}?promptId=${promptId}`)
      .then((res) => {
        setVersions(res.data);
        setVersionId(res.data[0]?.id ?? "");
      })
      .catch((err) => showError(err, "Failed to load prompt versions"));
  }, [workspaceId, promptId]);

  const loadDataset = async (id: string) => {
    setDatasetLoading(true);
    try {
      const [ds, rs] = await Promise.all([api.get(`/evals/${workspaceId}/datasets/${id}`), api.get(`/evals/${workspaceId}/runs?datasetId=${id}`)]);
      setSelected(ds.data);
      setRuns(rs.data);
      setPicked([]);
      setComparison(null);
    } catch (err) {
      showError(err, "Failed to load dataset");
    } finally {
      setDatasetLoading(false);
    }
  };

  // Poll while any run is still in progress.
  const inProgress = runs.some((r) => r.status === "PENDING" || r.status === "RUNNING");
  useEffect(() => {
    if (!inProgress || !selected) return;
    const t = setInterval(async () => {
      const rs = await api.get(`/evals/${workspaceId}/runs?datasetId=${selected.id}`).catch(() => null);
      if (rs) setRuns(rs.data);
    }, 2000);
    return () => clearInterval(t);
  }, [inProgress, selected?.id, workspaceId]);

  const createDataset = async () => {
    setError("");
    let cases: unknown;
    try {
      cases = JSON.parse(newCases || "[]");
    } catch {
      return setError("Cases must be a JSON array of { input, expected?, criteria? }");
    }
    try {
      const res = await api.post(`/evals/${workspaceId}/datasets`, { name: newName, cases });
      setCreating(false);
      setNewName("");
      setNewCases(SAMPLE_CASES);
      await loadDatasets();
      await loadDataset(res.data.id);
    } catch (err) {
      showError(err, "Failed to create dataset");
    }
  };

  const startRun = async () => {
    if (!selected || !versionId) return;
    setError("");
    setStarting(true);
    try {
      await api.post(`/evals/${workspaceId}/runs`, {
        datasetId: selected.id,
        promptVersionId: versionId,
        scorer,
        judgeModel: scorer === "exact_match" ? undefined : judgeModel,
      });
      const rs = await api.get(`/evals/${workspaceId}/runs?datasetId=${selected.id}`);
      setRuns(rs.data);
    } catch (err) {
      showError(err, "Failed to start eval run");
    } finally {
      setStarting(false);
    }
  };

  const togglePick = (id: string) =>
    setPicked((prev) => (prev.includes(id) ? prev.filter((p) => p !== id) : [...prev.slice(-1), id]));

  const compare = async () => {
    if (picked.length !== 2) return;
    setComparing(true);
    try {
      // Older run on the left so "a -> b" reads as before -> after.
      const [a, b] = runs.filter((r) => picked.includes(r.id)).reverse();
      const res = await api.get(`/evals/${workspaceId}/compare?a=${a.id}&b=${b.id}`);
      setComparison(res.data);
    } catch (err) {
      showError(err, "Failed to compare runs");
    } finally {
      setComparing(false);
    }
  };

  const shownCases = useMemo(
    () => (comparison ? comparison.cases.filter((c) => !onlyChanged || c.changed) : []),
    [comparison, onlyChanged]
  );

  if (!workspaceId) {
    return <div className="dash-card rounded-2xl p-10 text-center text-xs text-[var(--dash-muted)]">Select a workspace to run evals.</div>;
  }

  return (
    <div className="flex flex-col gap-6 h-full">
      <div>
        <h1 className="text-2xl font-extrabold text-[var(--dash-text)] tracking-tight flex items-center gap-2">
          <FlaskConical className="h-6 w-6 text-[#f17463]" />
          Evals
        </h1>
        <p className="text-xs text-[var(--dash-muted)] mt-2">
          Run a prompt version against a dataset, score every case, and compare versions on score, cost and latency.
        </p>
      </div>

      {error && (
        <div className="flex items-start gap-2 p-3 rounded-xl border border-red-500/30 bg-red-500/10 text-red-400 text-xs">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span className="flex-1">{error}</span>
          <button onClick={() => setError("")} className="font-bold">×</button>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-4 gap-6 items-start">
        {/* Datasets */}
        <div className="dash-card rounded-2xl p-4 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-[var(--dash-text)]">Datasets</h3>
            <button onClick={() => setCreating(!creating)} className="flex items-center gap-1 text-[11px] font-bold text-[#f17463]">
              <Plus className="h-3.5 w-3.5" /> New
            </button>
          </div>
          {creating && (
            <div className="flex flex-col gap-2 p-3 rounded-xl border border-[var(--dash-border)] bg-[var(--dash-hover)]">
              <input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Dataset name"
                className="bg-transparent border border-[var(--dash-border)] rounded-lg p-2 text-xs text-[var(--dash-text)]"
              />
              <label className="text-[10px] text-[var(--dash-muted2)]">Cases (JSON: input, expected?, criteria?)</label>
              <textarea
                value={newCases}
                onChange={(e) => setNewCases(e.target.value)}
                rows={7}
                className="bg-transparent border border-[var(--dash-border)] rounded-lg p-2 text-[11px] font-mono text-[var(--dash-text)]"
              />
              <button
                onClick={createDataset}
                disabled={!newName.trim()}
                className="py-1.5 rounded-lg bg-white text-black text-xs font-bold disabled:opacity-40"
              >
                Create dataset
              </button>
            </div>
          )}
          {loading ? (
            <Loader2 className="h-4 w-4 animate-spin text-[var(--dash-muted)]" />
          ) : datasets.length === 0 ? (
            <p className="text-[11px] text-[var(--dash-muted)]">No datasets yet. Create one with a few inputs and expected outputs.</p>
          ) : (
            datasets.map((d) => (
              <button
                key={d.id}
                onClick={() => loadDataset(d.id)}
                className={`text-left p-2.5 rounded-xl border text-xs transition-all ${
                  selected?.id === d.id ? "border-[#f17463] bg-[rgba(241,116,99,0.08)]" : "border-[var(--dash-border)] hover:bg-[var(--dash-hover)]"
                }`}
              >
                <div className="font-bold text-[var(--dash-text)]">{d.name}</div>
                <div className="text-[10px] text-[var(--dash-muted)] mt-0.5">
                  {d._count?.cases ?? 0} cases · {d._count?.runs ?? 0} runs
                </div>
              </button>
            ))
          )}
        </div>

        {/* Selected dataset */}
        <div className="lg:col-span-3 flex flex-col gap-6">
          {datasetLoading ? (
            <div className="dash-card rounded-2xl p-10 flex items-center justify-center gap-2 text-xs text-[var(--dash-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading dataset…
            </div>
          ) : !selected ? (
            <div className="dash-card rounded-2xl p-10 text-center text-xs text-[var(--dash-muted)]">Select or create a dataset.</div>
          ) : (
            <>
              {/* Run form */}
              <div className="dash-card rounded-2xl p-4 flex flex-wrap items-end gap-3">
                <Field label="Prompt">
                  <select value={promptId} onChange={(e) => setPromptId(e.target.value)} className="eval-select">
                    {prompts.length === 0 && <option value="">No prompts — create one in Prompts</option>}
                    {prompts.map((p) => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </select>
                </Field>
                <Field label="Version">
                  <select value={versionId} onChange={(e) => setVersionId(e.target.value)} className="eval-select">
                    {versions.map((v) => (
                      <option key={v.id} value={v.id}>v{v.version} · {v.model} · {v.title}</option>
                    ))}
                  </select>
                </Field>
                <Field label="Scorer">
                  <select value={scorer} onChange={(e) => setScorer(e.target.value)} className="eval-select" title={SCORERS.find((s) => s.id === scorer)?.hint}>
                    {SCORERS.map((s) => (
                      <option key={s.id} value={s.id}>{s.label}</option>
                    ))}
                  </select>
                </Field>
                {scorer !== "exact_match" && (
                  <Field label="Judge model">
                    <input value={judgeModel} onChange={(e) => setJudgeModel(e.target.value)} className="eval-select" placeholder="default | groq:<model>" />
                  </Field>
                )}
                <button
                  onClick={startRun}
                  disabled={!versionId || starting}
                  className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white text-black text-xs font-bold disabled:opacity-40"
                >
                  <Play className="h-3.5 w-3.5 fill-black" /> {starting ? "Starting…" : "Run eval"}
                </button>
                <span className="text-[10px] text-[var(--dash-muted)] basis-full">
                  {SCORERS.find((s) => s.id === scorer)?.hint}. Costs {scorer === "exact_match" ? 1 : 2} credit(s) per case.
                </span>
              </div>

              {/* Runs */}
              <div className="dash-card rounded-2xl p-4 overflow-x-auto">
                <div className="flex items-center justify-between mb-3">
                  <h3 className="text-sm font-bold text-[var(--dash-text)]">Runs on “{selected.name}”</h3>
                  <button
                    onClick={compare}
                    disabled={picked.length !== 2 || comparing}
                    title={picked.length !== 2 ? "Tick two completed runs to compare them" : undefined}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--dash-border)] text-[11px] font-bold text-[var(--dash-text)] disabled:opacity-40"
                  >
                    {comparing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowLeftRight className="h-3.5 w-3.5" />} Compare selected ({picked.length}/2)
                  </button>
                </div>
                {runs.length === 0 ? (
                  <p className="text-[11px] text-[var(--dash-muted)]">No runs yet. Pick a prompt version and a scorer above, then press Run eval.</p>
                ) : (
                  <table className="w-full text-[11px] text-left">
                    <thead className="text-[var(--dash-muted2)]">
                      <tr>
                        <th className="p-1.5"></th>
                        <th className="p-1.5">Version</th>
                        <th className="p-1.5">Scorer</th>
                        <th className="p-1.5">Status</th>
                        <th className="p-1.5">Score</th>
                        <th className="p-1.5">Pass rate</th>
                        <th className="p-1.5">p50 / p95</th>
                        <th className="p-1.5">Tokens</th>
                        <th className="p-1.5">Cost</th>
                      </tr>
                    </thead>
                    <tbody className="text-[var(--dash-text)]">
                      {runs.map((r) => (
                        <tr key={r.id} className="border-t border-[var(--dash-border)]">
                          <td className="p-1.5">
                            <input type="checkbox" checked={picked.includes(r.id)} disabled={r.status !== "COMPLETED"} onChange={() => togglePick(r.id)} />
                          </td>
                          <td className="p-1.5 font-bold">
                            {versionLabel(r)}
                            <div className="text-[9.5px] text-[var(--dash-muted)] font-normal">{r.model}</div>
                          </td>
                          <td className="p-1.5">{r.scorer}</td>
                          <td className="p-1.5"><StatusBadge status={r.status} /></td>
                          <td className="p-1.5 font-mono">
                            {num(r.mean_score)}
                            {r.status === "COMPLETED" && r.errored_cases > 0 && (
                              <div className="text-[9.5px] text-red-400" title="The model gave no answer after retries">
                                {r.errored_cases} no answer
                              </div>
                            )}
                            {r.status === "COMPLETED" && r.scored_cases + r.errored_cases < r.total_cases && (
                              <div className="text-[9.5px] text-amber-400">{r.total_cases - r.scored_cases - r.errored_cases} unscored</div>
                            )}
                          </td>
                          <td className="p-1.5 font-mono">{pct(r.pass_rate)}</td>
                          <td className="p-1.5 font-mono">{ms(r.p50_latency_ms)} / {ms(r.p95_latency_ms)}</td>
                          <td className="p-1.5 font-mono">
                            {r.prompt_tokens + r.completion_tokens}
                            {r.usage_estimated && <div className="text-[9.5px] text-[var(--dash-muted)]">estimated</div>}
                          </td>
                          <td className="p-1.5 font-mono">
                            {usd(r.cost_usd)}
                            {r.judge_cost_usd > 0 && <div className="text-[9.5px] text-[var(--dash-muted)]">+{usd(r.judge_cost_usd)} judge</div>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {runs.some((r) => r.error) && (
                  <p className="mt-2 text-[10px] text-red-400">{runs.find((r) => r.error)?.error}</p>
                )}
              </div>

              {comparison ? (
                <ComparisonView comparison={comparison} cases={shownCases} onlyChanged={onlyChanged} setOnlyChanged={setOnlyChanged} />
              ) : (
                <div className="dash-card rounded-2xl p-4">
                  <h3 className="text-sm font-bold text-[var(--dash-text)] mb-2">Cases ({selected.cases?.length ?? 0})</h3>
                  <div className="flex flex-col gap-1.5 max-h-80 overflow-y-auto">
                    {(selected.cases ?? []).map((c) => (
                      <div key={c.id} className="grid grid-cols-2 gap-3 p-2 rounded-lg bg-[var(--dash-hover)] text-[11px]">
                        <span className="text-[var(--dash-text)] whitespace-pre-wrap">{c.input}</span>
                        <span className="text-[var(--dash-muted)] whitespace-pre-wrap">
                          {c.expected ?? (c.criteria ? c.criteria.map((k) => `• ${k}`).join("\n") : "—")}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      <style>{`.eval-select{background:transparent;border:1px solid var(--dash-border);border-radius:0.5rem;padding:0.45rem;font-size:11px;color:var(--dash-text);min-width:9rem}`}</style>
    </div>
  );
}

const Field = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <label className="flex flex-col gap-1">
    <span className="text-[10px] font-bold text-[var(--dash-muted2)] uppercase tracking-wider">{label}</span>
    {children}
  </label>
);

function ComparisonView({
  comparison,
  cases,
  onlyChanged,
  setOnlyChanged,
}: {
  comparison: Comparison;
  cases: Comparison["cases"];
  onlyChanged: boolean;
  setOnlyChanged: (v: boolean) => void;
}) {
  const { a, b } = comparison;
  const metrics: [string, (r: EvalRun) => string][] = [
    ["Mean score", (r) => num(r.mean_score)],
    ["Pass rate", (r) => pct(r.pass_rate)],
    ["Scored cases", (r) => `${r.scored_cases}/${r.total_cases}`],
    ["No answer", (r) => String(r.errored_cases)],
    ["p50 latency", (r) => ms(r.p50_latency_ms)],
    ["p95 latency", (r) => ms(r.p95_latency_ms)],
    ["Tokens", (r) => `${r.prompt_tokens + r.completion_tokens}${r.usage_estimated ? " (est.)" : ""}`],
    ["Cost", (r) => usd(r.cost_usd)],
    ["Model", (r) => r.model],
  ];
  return (
    <div className="dash-card rounded-2xl p-4 flex flex-col gap-4">
      <h3 className="text-sm font-bold text-[var(--dash-text)]">
        {versionLabel(a)} → {versionLabel(b)}
      </h3>
      <table className="text-[11px] w-full max-w-xl">
        <thead className="text-[var(--dash-muted2)]">
          <tr>
            <th className="text-left p-1"></th>
            <th className="text-left p-1">{versionLabel(a)}</th>
            <th className="text-left p-1">{versionLabel(b)}</th>
          </tr>
        </thead>
        <tbody className="text-[var(--dash-text)] font-mono">
          {metrics.map(([label, f]) => (
            <tr key={label} className="border-t border-[var(--dash-border)]">
              <td className="p-1 font-sans text-[var(--dash-muted)]">{label}</td>
              <td className="p-1">{f(a)}</td>
              <td className="p-1">{f(b)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <label className="flex items-center gap-2 text-[11px] text-[var(--dash-muted)]">
        <input type="checkbox" checked={onlyChanged} onChange={(e) => setOnlyChanged(e.target.checked)} />
        Only cases whose pass/fail changed ({comparison.cases.filter((c) => c.changed).length})
      </label>

      <div className="flex flex-col gap-2">
        {cases.map(({ case: c, a: ra, b: rb, changed }) => (
          <div key={c.id} className={`p-3 rounded-xl border text-[11px] ${changed ? "border-amber-500/40" : "border-[var(--dash-border)]"}`}>
            <div className="text-[var(--dash-text)] font-bold whitespace-pre-wrap">{c.input}</div>
            {c.expected && <div className="text-[var(--dash-muted)] mt-0.5">Expected: {c.expected}</div>}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mt-2">
              <ResultCell result={ra} />
              <ResultCell result={rb} diffAgainst={ra?.output ?? null} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ResultCell({ result, diffAgainst }: { result: EvalResult | null; diffAgainst?: string | null }) {
  if (!result) return <div className="text-[var(--dash-muted)]">No result</div>;
  const verdict =
    result.passed === null ? (
      <span className="text-[var(--dash-muted)]">unscored</span>
    ) : result.passed ? (
      <span className="text-emerald-400">pass</span>
    ) : (
      <span className="text-red-400">fail</span>
    );
  const parts = diffAgainst != null && result.output != null ? wordDiff(diffAgainst, result.output) : null;
  return (
    <div className="flex flex-col gap-1 p-2 rounded-lg bg-[var(--dash-hover)]">
      <div className="flex gap-2 font-mono text-[10px]">
        {verdict}
        <span>score {num(result.score)}</span>
        <span>{ms(result.latency_ms)}</span>
      </div>
      <div className="whitespace-pre-wrap font-mono text-[10.5px] text-[var(--dash-text)]">
        {parts
          ? parts.map((p, i) =>
              p.kind === "same" ? (
                <span key={i}>{p.text}</span>
              ) : p.kind === "add" ? (
                <span key={i} className="bg-emerald-500/20 text-emerald-300">{p.text}</span>
              ) : (
                <span key={i} className="bg-red-500/20 text-red-300 line-through">{p.text}</span>
              )
            )
          : result.output ?? "—"}
      </div>
      {result.error && <div className="text-red-400 text-[10px]">{result.error}</div>}
      {result.judge_reasoning && <div className="text-[var(--dash-muted)] text-[10px]">{result.judge_reasoning}</div>}
    </div>
  );
}
