import { useEffect, useState } from "react";
import { AlertCircle, Loader2 } from "lucide-react";

/** Workspace selected in the dashboard header (kept in localStorage by DashboardLayout). */
export function useActiveWorkspaceId(): string {
  const [id, setId] = useState(localStorage.getItem("activeWorkspaceId") || "");
  useEffect(() => {
    const onChange = () => setId(localStorage.getItem("activeWorkspaceId") || "");
    window.addEventListener("activeWorkspaceIdChanged", onChange);
    window.addEventListener("storage", onChange);
    return () => {
      window.removeEventListener("activeWorkspaceIdChanged", onChange);
      window.removeEventListener("storage", onChange);
    };
  }, []);
  return id;
}

export const RUN_STATUSES = ["PENDING", "RUNNING", "WAITING", "COMPLETED", "FAILED", "CANCELLED"] as const;
export const ACTIVE_RUN_STATUSES = ["PENDING", "RUNNING", "WAITING"];

const STATUS_STYLE: Record<string, string> = {
  COMPLETED: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
  FAILED: "bg-red-500/15 text-red-400 border-red-500/30",
  RUNNING: "bg-amber-500/15 text-amber-400 border-amber-500/30",
  PENDING: "bg-neutral-500/15 text-neutral-400 border-neutral-500/30",
  WAITING: "bg-sky-500/15 text-sky-400 border-sky-500/30",
  WAITING_APPROVAL: "bg-sky-500/15 text-sky-400 border-sky-500/30",
  CANCELLED: "bg-neutral-500/15 text-neutral-400 border-neutral-500/30",
  CACHED: "bg-violet-500/15 text-violet-400 border-violet-500/30",
  SKIPPED: "bg-neutral-500/10 text-neutral-500 border-neutral-500/20",
  NOT_STARTED: "bg-transparent text-[var(--dash-muted)] border-[var(--dash-border)]",
};

const STATUS_LABEL: Record<string, string> = {
  WAITING: "WAITING FOR APPROVAL",
  WAITING_APPROVAL: "AWAITING APPROVAL",
  NOT_STARTED: "NOT STARTED",
};

export const StatusBadge = ({ status }: { status: string }) => (
  <span
    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border whitespace-nowrap ${
      STATUS_STYLE[status] ?? STATUS_STYLE.PENDING
    } ${status === "RUNNING" ? "animate-pulse" : ""}`}
  >
    {STATUS_LABEL[status] ?? status}
  </span>
);

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

export function formatCost(usd: number | null | undefined): string {
  if (usd === null || usd === undefined) return "—";
  if (usd === 0) return "$0";
  return `$${usd.toFixed(usd < 0.01 ? 6 : 4)}`;
}

export const formatTime = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : "—");

export const LoadingState = ({ label = "Loading…" }: { label?: string }) => (
  <div className="flex items-center justify-center gap-2 py-16 text-xs text-[var(--dash-muted)]">
    <Loader2 className="h-4 w-4 animate-spin" /> {label}
  </div>
);

export const ErrorState = ({ message, onRetry }: { message: string; onRetry?: () => void }) => (
  <div className="flex items-center gap-3 p-4 rounded-xl border border-red-500/30 bg-red-500/10 text-red-400 text-xs">
    <AlertCircle className="h-4 w-4 shrink-0" />
    <span className="flex-1">{message}</span>
    {onRetry && (
      <button onClick={onRetry} className="px-3 py-1 rounded-lg border border-red-500/40 font-bold hover:bg-red-500/10">
        Try again
      </button>
    )}
  </div>
);

export const EmptyState = ({ title, hint, action }: { title: string; hint?: string; action?: React.ReactNode }) => (
  <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
    <p className="text-sm font-bold text-[var(--dash-text)]">{title}</p>
    {hint && <p className="text-xs text-[var(--dash-muted)] max-w-sm">{hint}</p>}
    {action}
  </div>
);

export const errorMessage = (err: any, fallback: string) => err?.response?.data?.message || fallback;
