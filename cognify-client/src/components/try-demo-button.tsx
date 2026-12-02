import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Play } from "lucide-react";
import { Button } from "./button";
import { api } from "@/utils/api";
import { storeSession } from "@/lib/session";

/** Creates a throwaway guest account with sample workflows and opens the dashboard. */
export const TryDemoButton = ({ className, size = "lg" }: { className?: string; size?: "sm" | "lg" }) => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const navigate = useNavigate();

  const start = async () => {
    setLoading(true);
    setError("");
    try {
      const response = await api.post("/auth/guest");
      storeSession(response.data);
      navigate("/dashboard/workflows");
    } catch (err: any) {
      setError(
        err.response?.status === 429
          ? "Too many demo sessions from this network. Try again later."
          : "Could not start the demo. Please try again."
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <Button
        type="button"
        size={size}
        variant="secondary"
        onClick={start}
        disabled={loading}
        className={className}
        leftIcon={<Play className="size-3.5 fill-current" />}
      >
        {loading ? "Starting demo..." : "Try the live demo"}
      </Button>
      {error && <span className="text-xs text-red-400">{error}</span>}
    </div>
  );
};
