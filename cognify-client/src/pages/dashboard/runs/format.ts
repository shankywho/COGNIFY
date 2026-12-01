import { useEffect, useState } from "react";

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

/** Message from an API error response, or the fallback. */
export function errorMessage(err: unknown, fallback: string): string {
  const message = (err as { response?: { data?: { message?: unknown } } })?.response?.data?.message;
  return typeof message === "string" && message ? message : fallback;
}
