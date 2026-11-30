type AuthResponse = { token?: string; user?: unknown };

/** Clears data left by a previous account, then stores the new token and user. */
export function storeSession(data: AuthResponse) {
  localStorage.removeItem("chat_sessions");
  localStorage.removeItem("activeSessionId");
  localStorage.removeItem("activeWorkspaceId");
  localStorage.removeItem("cognify_agents");
  Object.keys(localStorage).forEach((key) => {
    if (key.startsWith("messages_")) {
      localStorage.removeItem(key);
    }
  });

  if (data.token) {
    localStorage.setItem("token", data.token);
  }
  if (data.user) {
    localStorage.setItem("user", JSON.stringify(data.user));
  }
}
