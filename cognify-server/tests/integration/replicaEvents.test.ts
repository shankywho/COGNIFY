import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { io as connect, Socket } from "socket.io-client";
import { redis } from "../../src/config/redis";
import { initRunEventsSubscriber, runEventsService } from "../../src/services/realtime/runEvents.service";
import { closeConnections } from "./helpers";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Regression: with two API replicas, each one broadcast every run event through
// the Redis adapter, so a client received it once per replica.
describe("run events with several API replicas", () => {
  const cleanup: (() => void)[] = [];
  after(async () => {
    cleanup.forEach((fn) => fn());
    await closeConnections();
  });

  async function replica() {
    const server = http.createServer();
    const io = new Server(server);
    const pub = redis.duplicate();
    const sub = redis.duplicate();
    // Own key: pub/sub ignores Redis DB numbers, so a dev server on the same
    // Redis would otherwise take part in the broadcasts.
    io.adapter(createAdapter(pub, sub, { key: "it-replicas" }));
    // Stand-in for the authorized join done by chat.socket.
    io.on("connection", (socket) => socket.join(["run:r1", "workspace:w1"]));
    const events = initRunEventsSubscriber(io);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanup.push(() => {
      io.close();
      pub.disconnect();
      sub.disconnect();
      events.disconnect();
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  test("each client receives an event exactly once", async () => {
    const urls = [await replica(), await replica()];
    const received = [0, 0];
    const clients: Socket[] = urls.map((url, i) => {
      const client = connect(url, { transports: ["websocket"] });
      client.on("run:started", () => received[i]++);
      cleanup.unshift(() => client.disconnect());
      return client;
    });
    await Promise.all(clients.map((c) => new Promise<void>((r) => c.on("connect", r))));
    await wait(300); // subscribers ready

    await runEventsService.publish({ type: "run:started", runId: "r1", workflowId: "wf1", workspaceId: "w1", status: "RUNNING" });
    await wait(500);
    assert.deepEqual(received, [1, 1]);
  });
});
