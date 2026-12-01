import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, Ban, ChevronDown, ChevronRight, RotateCcw } from "lucide-react";
import { api } from "../../../utils/api";
import { getWorkflowSocket } from "../../../utils/socket";
import { StatusBadge, LoadingState, ErrorState } from "./shared";
import { ACTIVE_RUN_STATUSES, formatDuration, formatCost, formatTime, errorMessage } from "./format";

interface TimelineStep {
  nodeId: string;
  name: string;
  nodeType: string;
  status: string;
  attempt: number;
  latencyMs: number | null;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  costUsd: number | null;
  input: unknown;
  output: unknown;
  error: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

interface RunDetail {
  id: string;
  status: string;
  trigger: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  totalTokens: number | null;
  totalCostUsd: number | null;
  workflow: { id: string; name: string };
  timeline: TimelineStep[];
}

const RUN_EVENTS = ["run:started", "step:started", "step:completed", "step:failed", "step:waiting", "run:completed", "run:failed", "run:waiting", "run:cancelled"];

const Json = ({ value }: { value: unknown }) => (
  <pre className="mt-1 max-h-64 overflow-auto rounded-lg border border-[var(--dash-border)] bg-[var(--dash-bg)] p-2.5 text-[10.5px] font-mono text-[var(--dash-text)] whitespace-pre-wrap break-words select-text">
    {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
  </pre>
);

/** Keyed by runId so switching runs (e.g. after Retry) starts from fresh state. */
export default function RunViewRoute() {
  const { runId } = useParams<{ runId: string }>();
  return runId ? <RunView key={runId} runId={runId} /> : null;
}

type RunEvent = { runId?: string };

function RunView({ runId }: { runId: string }) {
  const navigate = useNavigate();
  const [run, setRun] = useState<RunDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [live, setLive] = useState<"connecting" | "live" | "denied">("connecting");
  const refetchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(
    () =>
      api
        .get(`/runs/${runId}`)
        .then((res) => {
          setRun(res.data);
          setError("");
        })
        .catch((err) => setError(errorMessage(err, "Could not load this run.")))
        .finally(() => setLoading(false)),
    [runId]
  );

  useEffect(() => {
    load();
  }, [load]);

  // Live updates: every run event triggers a (debounced) refetch, so the view
  // always shows what is persisted rather than reconstructing state from events.
  const isActive = !!run && ACTIVE_RUN_STATUSES.includes(run.status);
  useEffect(() => {
    if (!isActive) return;
    const socket = getWorkflowSocket();
    const onEvent = (e: RunEvent) => {
      if (e?.runId && e.runId !== runId) return;
      if (refetchTimer.current) clearTimeout(refetchTimer.current);
      refetchTimer.current = setTimeout(load, 150);
    };
    const onJoined = (e: RunEvent) => e?.runId === runId && setLive("live");
    const onDenied = (e: RunEvent) => e?.runId === runId && setLive("denied");
    RUN_EVENTS.forEach((ev) => socket.on(ev, onEvent));
    socket.on("joined:run", onJoined);
    socket.on("join-denied", onDenied);
    socket.emit("join:run", { runId });
    // Safety net if an event is missed (e.g. socket reconnect): poll slowly.
    const poll = setInterval(load, 5000);
    return () => {
      socket.emit("leave:run", { runId });
      RUN_EVENTS.forEach((ev) => socket.off(ev, onEvent));
      socket.off("joined:run", onJoined);
      socket.off("join-denied", onDenied);
      clearInterval(poll);
      if (refetchTimer.current) clearTimeout(refetchTimer.current);
    };
  }, [runId, isActive, load]);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setActionError("");
    try {
      await fn();
    } catch (err) {
      setActionError(errorMessage(err, "The action failed."));
    } finally {
      setBusy(false);
    }
  };

  const cancel = () =>
    act(async () => {
      await api.post(`/workflows/${run!.workflow.id}/runs/${run!.id}/cancel`);
      await load();
    });

  const retry = () =>
    act(async () => {
      const res = await api.post(`/workflows/${run!.workflow.id}/runs/${run!.id}/replay`, {});
      navigate(`/dashboard/runs/${res.data.newRunId}`);
    });

  const decide = (nodeId: string, decision: "approve" | "reject") =>
    act(async () => {
      await api.post(`/workflows/${run!.workflow.id}/runs/${run!.id}/steps/${nodeId}/${decision}`, {});
      await load();
    });

  if (loading) return <LoadingState label="Loading run…" />;
  if (error && !run) return <ErrorState message={error} onRetry={load} />;
  if (!run) return null;

  const totalMs = run.startedAt && run.completedAt ? new Date(run.completedAt).getTime() - new Date(run.startedAt).getTime() : null;
  const cached = run.timeline.filter((s) => s.status === "CACHED").length;

  return (
    <div className="flex flex-col gap-5">
      <Link to="/dashboard/runs" className="flex items-center gap-1 text-xs font-bold text-[var(--dash-muted2)] hover:text-[var(--dash-text)] w-max">
        <ArrowLeft className="h-3.5 w-3.5" /> Run history
      </Link>

      {/* Header */}
      <div className="dash-card rounded-2xl p-5 flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2.5">
            <h1 className="text-xl font-extrabold text-[var(--dash-text)]">{run.workflow.name}</h1>
            <StatusBadge status={run.status} />
            {isActive && live === "live" && <span className="text-[10px] font-bold text-emerald-400">● live</span>}
            {isActive && live === "denied" && <span className="text-[10px] text-[var(--dash-muted)]">live updates unavailable</span>}
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-[11px] text-[var(--dash-muted2)] font-mono">
            <span>run {run.id.slice(0, 8)}</span>
            <span>trigger {run.trigger ?? "—"}</span>
            <span>started {formatTime(run.startedAt ?? run.createdAt)}</span>
            <span>duration {formatDuration(totalMs)}</span>
            <span>tokens {run.totalTokens ?? "—"}</span>
            <span>cost {formatCost(run.totalCostUsd)}</span>
          </div>
          {cached > 0 && (
            <p className="text-[11px] text-violet-400">
              {cached} step{cached > 1 ? "s" : ""} reused from the earlier run (not executed or billed again).
            </p>
          )}
          {run.error && <p className="text-xs text-red-400">{run.error}</p>}
        </div>
        <div className="flex gap-2">
          {ACTIVE_RUN_STATUSES.includes(run.status) && (
            <button onClick={cancel} disabled={busy} className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-red-500/10 hover:bg-red-500/20 text-xs font-bold text-red-400 border border-red-500/30 disabled:opacity-50">
              <Ban className="h-4 w-4" /> Cancel run
            </button>
          )}
          {run.status === "FAILED" && (
            <button
              onClick={retry}
              disabled={busy}
              title="Start a new run from the failed step; completed steps are reused, not re-executed"
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-violet-500/10 hover:bg-violet-500/20 text-xs font-bold text-violet-400 border border-violet-500/30 disabled:opacity-50"
            >
              <RotateCcw className="h-4 w-4" /> {busy ? "Starting…" : "Retry from failed step"}
            </button>
          )}
        </div>
      </div>

      {actionError && <ErrorState message={actionError} />}
      {error && <ErrorState message={error} onRetry={load} />}

      {/* Timeline */}
      <ol className="dash-card rounded-2xl p-2">
        {run.timeline.map((s, i) => {
          const expanded = open[s.nodeId] ?? (s.status === "FAILED" || s.status === "WAITING_APPROVAL");
          const hasDetail = s.input !== null || s.output !== null || !!s.error;
          return (
            <li key={s.nodeId} className={`rounded-xl ${i > 0 ? "border-t border-[var(--dash-border)]" : ""}`}>
              <button
                onClick={() => hasDetail && setOpen((o) => ({ ...o, [s.nodeId]: !expanded }))}
                aria-expanded={hasDetail ? expanded : undefined}
                className={`w-full flex flex-wrap items-center gap-3 px-3 py-3 text-left ${hasDetail ? "hover:bg-[var(--dash-hover)] cursor-pointer" : "cursor-default"}`}
              >
                <span className="w-4 text-[var(--dash-muted)]">{hasDetail ? expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" /> : null}</span>
                <span className="w-5 text-right text-[10px] font-mono text-[var(--dash-muted)]">{i + 1}</span>
                <span className="flex flex-col min-w-[10rem] flex-1">
                  <span className="text-xs font-bold text-[var(--dash-text)]">{s.name}</span>
                  <span className="text-[10px] text-[var(--dash-muted)] uppercase tracking-wider">{s.nodeType}</span>
                </span>
                <StatusBadge status={s.status} />
                <span className="w-20 text-right text-[11px] font-mono text-[var(--dash-muted2)]">{formatDuration(s.latencyMs)}</span>
                <span className="w-16 text-right text-[10px] font-mono text-[var(--dash-muted)]">{s.attempt > 1 ? `attempt ${s.attempt}` : ""}</span>
                <span className="w-40 text-right text-[10px] font-mono text-[var(--dash-muted)] truncate">
                  {s.model ? `${s.model} · ${(s.promptTokens ?? 0) + (s.completionTokens ?? 0)} tok · ${formatCost(s.costUsd)}` : ""}
                </span>
              </button>

              {s.status === "WAITING_APPROVAL" && run.status !== "CANCELLED" && (
                <div className="flex gap-2 px-12 pb-3">
                  <button onClick={() => decide(s.nodeId, "approve")} disabled={busy} className="px-4 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-600 text-white text-xs font-bold disabled:opacity-50">
                    Approve
                  </button>
                  <button onClick={() => decide(s.nodeId, "reject")} disabled={busy} className="px-4 py-1.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-400 text-xs font-bold border border-red-500/30 disabled:opacity-50">
                    Reject
                  </button>
                </div>
              )}

              {expanded && hasDetail && (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 px-12 pb-4">
                  {s.error && (
                    <div className="lg:col-span-2 p-2.5 rounded-lg border border-red-500/30 bg-red-500/10 text-[11px] text-red-400 font-mono whitespace-pre-wrap">{s.error}</div>
                  )}
                  {s.input !== null && (
                    <div>
                      <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--dash-muted2)]">Input</span>
                      <Json value={(s.input as { input?: unknown } | null)?.input ?? s.input} />
                    </div>
                  )}
                  {s.output !== null && (
                    <div>
                      <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--dash-muted2)]">Output</span>
                      <Json value={s.output} />
                    </div>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
