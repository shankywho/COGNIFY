import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { History, X } from "lucide-react";
import { api } from "../../../utils/api";
import { StatusBadge, LoadingState, ErrorState, EmptyState } from "./shared";
import { useActiveWorkspaceId, RUN_STATUSES, formatDuration, formatCost, formatTime, errorMessage } from "./format";

interface RunRow {
  id: string;
  status: string;
  trigger: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  totalTokens: number | null;
  totalCostUsd: number | null;
  error: string | null;
  workflow: { id: string; name: string };
  steps: Record<string, number>;
  stepTotal: number;
}

const PAGE_SIZE = 25;

/** Local date input value (YYYY-MM-DD) to an ISO bound for the API. */
const dayBound = (day: string, end: boolean) => (day ? new Date(`${day}T${end ? "23:59:59.999" : "00:00:00"}`).toISOString() : "");

function fetchRunsPage(workspaceId: string, params: URLSearchParams, cursor?: string) {
  const q = new URLSearchParams({ limit: String(PAGE_SIZE) });
  const status = params.get("status");
  const workflowId = params.get("workflowId");
  const from = params.get("from");
  const to = params.get("to");
  if (status) q.set("status", status);
  if (workflowId) q.set("workflowId", workflowId);
  if (from) q.set("from", dayBound(from, false));
  if (to) q.set("to", dayBound(to, true));
  if (cursor) q.set("cursor", cursor);
  return api.get(`/runs/workspace/${workspaceId}?${q}`);
}

/**
 * Keyed by workspace: switching workspace starts from an empty list and the
 * loading state, so runs (and the Load more cursor) of the previous workspace
 * are never shown or reused.
 */
export default function RunHistoryRoute() {
  const workspaceId = useActiveWorkspaceId();
  return <RunHistory key={workspaceId} workspaceId={workspaceId} />;
}

function RunHistory({ workspaceId }: { workspaceId: string }) {
  const navigate = useNavigate();
  // Filters live in the URL so a filtered view can be shared or reloaded.
  const [params, setParams] = useSearchParams();
  const statuses = (params.get("status") || "").split(",").filter(Boolean);
  const workflowId = params.get("workflowId") || "";
  const from = params.get("from") || "";
  const to = params.get("to") || "";

  const [workflows, setWorkflows] = useState<{ id: string; name: string }[]>([]);
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");

  const setFilter = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setLoading(true);
    setParams(next, { replace: true });
  };
  const clearFilters = () => {
    setLoading(true);
    setParams({}, { replace: true });
  };
  const toggleStatus = (s: string) =>
    setFilter("status", (statuses.includes(s) ? statuses.filter((x) => x !== s) : [...statuses, s]).join(","));
  const hasFilters = statuses.length > 0 || !!workflowId || !!from || !!to;

  // Bumped by "Try again" to refetch with the same filters.
  const [reloadKey, setReloadKey] = useState(0);

  // The current response wins: a slower response for older filters is dropped.
  useEffect(() => {
    if (!workspaceId) return;
    let current = true;
    fetchRunsPage(workspaceId, params)
      .then((res) => {
        if (!current) return;
        setRuns(res.data.runs);
        setNextCursor(res.data.nextCursor);
        setError("");
      })
      .catch((err) => current && setError(errorMessage(err, "Could not load runs.")))
      .finally(() => current && setLoading(false));
    return () => {
      current = false;
    };
  }, [workspaceId, params, reloadKey]);

  useEffect(() => {
    if (!workspaceId) return;
    api
      .get(`/workflows/${workspaceId}`)
      .then((res) => setWorkflows((res.data || []).map((w: { id: string; name: string }) => ({ id: w.id, name: w.name }))))
      .catch(() => setWorkflows([]));
  }, [workspaceId]);

  const loadMore = async () => {
    if (!nextCursor) return;
    setLoadingMore(true);
    try {
      const res = await fetchRunsPage(workspaceId, params, nextCursor);
      setRuns((prev) => [...prev, ...res.data.runs]);
      setNextCursor(res.data.nextCursor);
    } catch (err) {
      setError(errorMessage(err, "Could not load more runs."));
    } finally {
      setLoadingMore(false);
    }
  };

  if (!workspaceId) {
    return <EmptyState title="No workspace selected" hint="Pick a workspace in the header to see its runs." />;
  }

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h1 className="text-2xl font-extrabold text-[var(--dash-text)] tracking-tight flex items-center gap-2">
          <History className="h-6 w-6 text-[#f17463]" /> Run history
        </h1>
        <p className="text-xs text-[var(--dash-muted)] mt-2">Every workflow run in this workspace. Open a run to see each step.</p>
      </div>

      {/* Filters */}
      <div className="dash-card rounded-2xl p-4 flex flex-wrap items-end gap-4">
        <div className="flex flex-col gap-1.5">
          <span className="text-[10px] font-bold text-[var(--dash-muted2)] uppercase tracking-wider">Status</span>
          <div className="flex flex-wrap gap-1.5">
            {RUN_STATUSES.map((s) => (
              <button
                key={s}
                onClick={() => toggleStatus(s)}
                aria-pressed={statuses.includes(s)}
                className={`px-2.5 py-1 rounded-lg text-[10.5px] font-bold border transition-colors ${
                  statuses.includes(s)
                    ? "bg-[rgba(241,116,99,0.12)] border-[#f17463] text-[#f17463]"
                    : "border-[var(--dash-border)] text-[var(--dash-muted2)] hover:text-[var(--dash-text)]"
                }`}
              >
                {s}
              </button>
            ))}
          </div>
        </div>
        <label className="flex flex-col gap-1.5">
          <span className="text-[10px] font-bold text-[var(--dash-muted2)] uppercase tracking-wider">Workflow</span>
          <select
            value={workflowId}
            onChange={(e) => setFilter("workflowId", e.target.value)}
            className="bg-transparent border border-[var(--dash-border)] rounded-lg px-2 py-1.5 text-xs text-[var(--dash-text)] min-w-[12rem]"
          >
            <option value="">All workflows</option>
            {workflows.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-[10px] font-bold text-[var(--dash-muted2)] uppercase tracking-wider">From</span>
          <input type="date" value={from} max={to || undefined} onChange={(e) => setFilter("from", e.target.value)} className="bg-transparent border border-[var(--dash-border)] rounded-lg px-2 py-1 text-xs text-[var(--dash-text)]" />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-[10px] font-bold text-[var(--dash-muted2)] uppercase tracking-wider">To</span>
          <input type="date" value={to} min={from || undefined} onChange={(e) => setFilter("to", e.target.value)} className="bg-transparent border border-[var(--dash-border)] rounded-lg px-2 py-1 text-xs text-[var(--dash-text)]" />
        </label>
        {hasFilters && (
          <button onClick={clearFilters} className="flex items-center gap-1 text-xs font-bold text-[var(--dash-muted2)] hover:text-[var(--dash-text)] pb-1.5">
            <X className="h-3.5 w-3.5" /> Clear filters
          </button>
        )}
      </div>

      {error && (
        <ErrorState
          message={error}
          onRetry={() => {
            setLoading(true);
            setReloadKey((k) => k + 1);
          }}
        />
      )}

      <div className="dash-card rounded-2xl overflow-x-auto">
        {loading ? (
          <LoadingState label="Loading runs…" />
        ) : runs.length === 0 ? (
          hasFilters ? (
            <EmptyState title="No runs match these filters" action={<button onClick={clearFilters} className="text-xs font-bold text-[#f17463]">Clear filters</button>} />
          ) : (
            <EmptyState
              title="No runs yet"
              hint="Open a workflow and press Run. Every run, its steps and their outputs show up here."
              action={<Link to="/dashboard/workflows" className="text-xs font-bold text-[#f17463]">Go to workflows</Link>}
            />
          )
        ) : (
          <table className="w-full text-xs text-left">
            <thead className="text-[10px] uppercase tracking-wider text-[var(--dash-muted2)]">
              <tr>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Workflow</th>
                <th className="px-4 py-3">Trigger</th>
                <th className="px-4 py-3">Started</th>
                <th className="px-4 py-3">Duration</th>
                <th className="px-4 py-3">Steps</th>
                <th className="px-4 py-3">Tokens</th>
                <th className="px-4 py-3">Cost</th>
              </tr>
            </thead>
            <tbody className="text-[var(--dash-text)]">
              {runs.map((r) => {
                const done = (r.steps.COMPLETED ?? 0) + (r.steps.CACHED ?? 0) + (r.steps.SKIPPED ?? 0);
                return (
                  <tr
                    key={r.id}
                    onClick={() => navigate(`/dashboard/runs/${r.id}`)}
                    onKeyDown={(e) => e.key === "Enter" && navigate(`/dashboard/runs/${r.id}`)}
                    tabIndex={0}
                    className="border-t border-[var(--dash-border)] hover:bg-[var(--dash-hover)] cursor-pointer focus:outline-none focus:bg-[var(--dash-hover)]"
                  >
                    <td className="px-4 py-3">
                      <StatusBadge status={r.status} />
                    </td>
                    <td className="px-4 py-3 font-bold">
                      {r.workflow.name}
                      {r.error && <div className="text-[10px] font-normal text-red-400 truncate max-w-[16rem]" title={r.error}>{r.error}</div>}
                    </td>
                    <td className="px-4 py-3 text-[var(--dash-muted2)]">{r.trigger ?? "—"}</td>
                    <td className="px-4 py-3 text-[var(--dash-muted2)] whitespace-nowrap">{formatTime(r.startedAt ?? r.createdAt)}</td>
                    <td className="px-4 py-3 font-mono">{formatDuration(r.durationMs)}</td>
                    <td className="px-4 py-3 font-mono">
                      {done}/{r.stepTotal || "—"}
                      {r.steps.FAILED ? <span className="text-red-400"> · {r.steps.FAILED} failed</span> : null}
                    </td>
                    <td className="px-4 py-3 font-mono">{r.totalTokens ?? "—"}</td>
                    <td className="px-4 py-3 font-mono">{formatCost(r.totalCostUsd)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {nextCursor && !loading && (
        <button
          onClick={loadMore}
          disabled={loadingMore}
          className="self-center px-4 py-2 rounded-xl border border-[var(--dash-border)] text-xs font-bold text-[var(--dash-text)] hover:bg-[var(--dash-hover)] disabled:opacity-50"
        >
          {loadingMore ? "Loading…" : "Load more"}
        </button>
      )}
    </div>
  );
}
