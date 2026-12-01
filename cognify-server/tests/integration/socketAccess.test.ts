import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { io as connect, Socket } from "socket.io-client";
import jwt from "jsonwebtoken";
import { env } from "../../src/config/env";
import { registerChatSocket } from "../../src/sockets/chat.socket";
import { resetState, createFixture, closeConnections, node, createRun } from "./helpers";

// Regression: any socket, even unauthenticated, could join any run or
// workspace room and receive its events (step inputs and outputs, chat).
describe("socket rooms require workspace access", () => {
  let server: http.Server;
  let ioServer: Server;
  let url: string;
  const sockets: Socket[] = [];

  before(async () => {
    await resetState();
    server = http.createServer();
    ioServer = new Server(server);
    ioServer.on("connection", (s) => registerChatSocket(ioServer, s));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    sockets.forEach((s) => s.disconnect());
    ioServer.close();
    await closeConnections();
  });

  const client = (userId?: string) => {
    const s = connect(url, { auth: userId ? { token: jwt.sign({ userId }, env.JWT_SECRET) } : {}, transports: ["websocket"] });
    sockets.push(s);
    return s;
  };
  const reply = (s: Socket, event: string, payload: unknown) =>
    new Promise<string>((resolve) => {
      setTimeout(() => resolve("no reply"), 3000);
      s.once("joined:run", () => resolve("joined"));
      s.once("joined", () => resolve("joined"));
      s.once("join-denied", () => resolve("denied"));
      s.emit(event, payload);
    });

  test("owner joins; other users and anonymous sockets are denied", async () => {
    const fx = await createFixture({ nodes: [node("t", "trigger")], edges: [] });
    const stranger = await createFixture({ nodes: [node("t", "trigger")], edges: [] });
    const run = await createRun(fx);

    assert.equal(await reply(client(fx.user.id), "join:run", { runId: run.id }), "joined");
    assert.equal(await reply(client(stranger.user.id), "join:run", { runId: run.id }), "denied");
    assert.equal(await reply(client(), "join:run", { runId: run.id }), "denied");
    assert.equal(await reply(client(fx.user.id), "join:run", { runId: "no-such-run" }), "denied");

    assert.equal(await reply(client(fx.user.id), "join-workspace", fx.workspace.id), "joined");
    assert.equal(await reply(client(stranger.user.id), "join-workspace", fx.workspace.id), "denied");
  });

  test("AI and agent messages refuse workspaces the user cannot access", async () => {
    const fx = await createFixture({ nodes: [node("t", "trigger")], edges: [] });
    const stranger = await createFixture({ nodes: [node("t", "trigger")], edges: [] });
    const s = client(stranger.user.id);
    const firstOf = (events: string[]) =>
      new Promise<string>((r) => {
        setTimeout(() => r("no error"), 3000);
        events.forEach((ev) => s.once(ev, (e: any) => r(ev.endsWith("error") ? e.message : ev)));
      });
    const aiErr = firstOf(["ai:error", "ai:start"]);
    s.emit("ai-message", { message: "show me their memory", workspaceId: fx.workspace.id });
    assert.equal(await aiErr, "Access denied to this workspace");
    const agentErr = firstOf(["agent:error", "agent:thinking"]);
    s.emit("agent-message", { message: "x", workspaceId: fx.workspace.id });
    assert.equal(await agentErr, "Access denied to this workspace");
  });
});
