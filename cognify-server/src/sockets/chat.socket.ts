import { Server, Socket } from "socket.io";
import { autonomousAgent } from "../services/ai/agents/autonomous.agent";
import { streamService } from "../services/ai/stream.service";
import { memoryService } from "../services/ai/memory.service";
import { usageService } from "../services/analytics/usage.service";
import { estimateTokens } from "../utils/cost";
import { logger } from "../config/logger";
import jwt from "jsonwebtoken";
import { env } from "../config/env";
import { prisma } from "../config/db";
import { hasWorkspaceAccess } from "../middleware/workspaceAccess.middleware";

function getUserIdFromSocket(socket: Socket): string | null {
  const token =
    socket.handshake.auth?.token ||
    socket.handshake.headers?.authorization?.replace("Bearer ", "");

  if (!token) return null;

  try {
    const payload = jwt.verify(token, env.JWT_SECRET) as { userId: string };
    return payload.userId;
  } catch {
    return null;
  }
}

export const registerChatSocket = (io: Server, socket: Socket) => {
  const userId = getUserIdFromSocket(socket);

  logger.info(`Socket connected: ${socket.id} | user: ${userId ?? "anon"}`);

  // Rooms carry workspace data (chat messages, step inputs and outputs), so
  // a socket may only join rooms of workspaces its user can access.
  const canAccess = async (workspaceId: string | null | undefined) =>
    !!userId && !!workspaceId && (await hasWorkspaceAccess(workspaceId, userId).catch(() => false));

  // Join workspace room
  socket.on("join-workspace", async (workspaceId: string) => {
    if (typeof workspaceId !== "string" || !(await canAccess(workspaceId))) {
      socket.emit("join-denied", { workspaceId });
      return;
    }
    socket.join(workspaceId);
    logger.info(`Socket ${socket.id} joined workspace ${workspaceId}`);
    socket.emit("joined", { workspaceId });
  });

  // Join workflow run room for live telemetry
  socket.on("join:run", async (data: { runId: string } | string) => {
    const runId = typeof data === "string" ? data : data?.runId;
    if (typeof runId !== "string" || !runId) return;
    const run = await prisma.workflowRun.findUnique({ where: { id: runId }, select: { workspaceId: true } }).catch(() => null);
    if (!(await canAccess(run?.workspaceId))) {
      socket.emit("join-denied", { runId });
      return;
    }
    socket.join(`run:${runId}`);
    logger.info(`Socket ${socket.id} joined telemetry room run:${runId}`);
    socket.emit("joined:run", { runId });
  });

  socket.on("leave:run", (data: { runId: string } | string) => {
    const runId = typeof data === "string" ? data : data?.runId;
    if (runId) {
      socket.leave(`run:${runId}`);
      logger.info(`Socket ${socket.id} left telemetry room run:${runId}`);
    }
  });

  // Send chat message (non-streaming, broadcasts to room)
  socket.on(
    "send-message",
    (data: { workspaceId: string; message: string; user: string }) => {
      // Only sockets that joined the room (access checked at join) may post to it.
      if (typeof data?.workspaceId !== "string" || !socket.rooms.has(data.workspaceId)) return;
      io.to(data.workspaceId).emit("receive-message", {
        message:    data.message,
        user:       data.user,
        created_at: new Date(),
      });
    }
  );

  // AI chat with streaming response
  socket.on(
    "ai-message",
    async (data: { message: string; workspaceId?: string; agentType?: string }) => {
      if (!userId) {
        socket.emit("ai:error", { message: "Authentication required" });
        return;
      }

      const { message, workspaceId } = data;
      if (workspaceId && !(await canAccess(workspaceId))) {
        socket.emit("ai:error", { message: "Access denied to this workspace" });
        return;
      }
      const start = Date.now();

      socket.emit("ai:start", { message });

      try {
        // Build context prompt with workspace memory
        let prompt = message;
        if (workspaceId) {
          const memories = await memoryService.getWorkspaceMemories(workspaceId);
          if (memories.length) {
            const ctx = memories
              .slice(0, 3)
              .map((m) => `- ${m.content}`)
              .join("\n");
            prompt = `Workspace context:\n${ctx}\n\nUser: ${message}`;
          }
        }

        // Stream response back to this socket
        const fullResponse = await streamService.streamToSocket(
          prompt,
          (event, data) => socket.emit(event, data)
        );

        const latency = Date.now() - start;

        // Log usage
        await usageService.logAIRequest({
          prompt:      message,
          response:    fullResponse,
          model:       "llama-3.3-70b-versatile",
          latency_ms:  latency,
          tokens_used: estimateTokens(message + fullResponse),
          user_id:     userId,
          workspace_id: workspaceId,
          agent_type:  "stream",
        });

        // Store user message in memory
        if (workspaceId) {
          await memoryService.storeMemory(workspaceId, message);
        }
      } catch (err: any) {
        logger.error("Socket AI error", { err });
        socket.emit("ai:error", { message: err.message });
      }
    }
  );

  // Agent run (non-streaming, full agent routing)
  socket.on(
    "agent-message",
    async (data: { message: string; workspaceId?: string }) => {
      if (!userId) {
        socket.emit("agent:error", { message: "Authentication required" });
        return;
      }

      if (data.workspaceId && !(await canAccess(data.workspaceId))) {
        socket.emit("agent:error", { message: "Access denied to this workspace" });
        return;
      }

      socket.emit("agent:thinking", { message: data.message });

      try {
        const result = await autonomousAgent.run(
          data.message,
          userId,
          data.workspaceId
        );

        socket.emit("agent:response", {
          response:   result.response,
          steps:      result.steps,
          agent_type: result.agentType,
        });
      } catch (err: any) {
        socket.emit("agent:error", { message: err.message });
      }
    }
  );

  socket.on("disconnect", () => {
    logger.info(`Socket disconnected: ${socket.id}`);
  });
};