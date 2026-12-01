// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startServer, stopServer } from "../../src/server/socket-server";
import { signWsTicket } from "../../src/lib/ws-auth";

/**
 * Scalability harness.
 *
 * Opens one connection at a time ("one leg" at a time), authenticates and
 * registers each client, then measures:
 *   - how long a single client takes to get through auth and its first sync;
 *   - how long a simultaneous sync fan-out takes for the whole cohort;
 *   - how large the steady-state payload is once nothing moves.
 *
 * Tune the cohort with `NORBY_LOAD_CLIENTS`, e.g.
 *   NORBY_LOAD_CLIENTS=300 npm run test:load
 */

const PORT = 3007;
const CLIENTS = Math.min(
  500,
  Math.max(5, Number.parseInt(process.env.NORBY_LOAD_CLIENTS || "40", 10) || 40),
);
const BASE_LAT = 19.076;
const BASE_LNG = 72.8777;

type Message = Record<string, any>;

type Sample = {
  authMs: number;
  firstSyncMs: number;
  bytes: number;
  users: number;
};

function waitFor(
  ws: WebSocket,
  predicate: (message: Message) => boolean,
  timeoutMs = 10_000,
): Promise<Message> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(new Error("Timed out waiting for a matching message"));
    }, timeoutMs);

    const onMessage = (raw: WebSocket.RawData) => {
      let message: Message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!predicate(message)) return;
      clearTimeout(timer);
      ws.off("message", onMessage);
      resolve(message);
    };

    ws.on("message", onMessage);
  });
}

function connect(url: string, timeoutMs = 10_000): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error("Timed out opening a socket"));
    }, timeoutMs);
    ws.on("open", () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function percentile(values: number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))];
}

const sockets: WebSocket[] = [];
const samples: Sample[] = [];

describe("socket scalability", () => {
  beforeAll(async () => {
    await startServer(PORT);
  }, 30_000);

  afterAll(async () => {
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // Already gone.
      }
    }
    await stopServer();
  });

  it(
    `accepts ${CLIENTS} clients one at a time`,
    async () => {
      const url = `ws://127.0.0.1:${PORT}`;
      const startedAt = performance.now();

      for (let index = 0; index < CLIENTS; index++) {
        const userId = `load_${index}`;
        const connectStarted = performance.now();

        const ws = await connect(url);
        sockets.push(ws);

        const authenticated = waitFor(ws, (m) => m.type === "auth_ok");
        const firstSync = waitFor(ws, (m) => m.type === "sync" && m.full === true);

        ws.send(
          JSON.stringify({
            type: "auth",
            token: signWsTicket({ sub: userId, name: userId }),
          }),
        );
        await authenticated;
        const authMs = performance.now() - connectStarted;

        ws.send(
          JSON.stringify({
            type: "location_update",
            user_id: userId,
            username: userId,
            lat: BASE_LAT,
            lng: BASE_LNG,
          }),
        );

        const sync = await firstSync;
        samples.push({
          authMs,
          firstSyncMs: performance.now() - connectStarted,
          bytes: JSON.stringify(sync).length,
          users: sync.users.length,
        });
      }

      const totalMs = performance.now() - startedAt;
      const authP95 = percentile(samples.map((s) => s.authMs), 0.95);
      const syncP95 = percentile(samples.map((s) => s.firstSyncMs), 0.95);
      const usersP95 = percentile(samples.map((s) => s.users), 0.95);
      const bytesPerUser =
        samples.reduce((sum, s) => sum + s.bytes, 0) /
        Math.max(1, samples.reduce((sum, s) => sum + s.users, 0));

      console.log(
        `[load] ${CLIENTS} clients in ${totalMs.toFixed(0)}ms | auth p95 ${authP95.toFixed(
          0,
        )}ms | first sync p95 ${syncP95.toFixed(0)}ms | users p95 ${usersP95} | ${bytesPerUser.toFixed(
          0,
        )} B/user`,
      );

      expect(samples).toHaveLength(CLIENTS);
      // Every client must have completed the full handshake.
      expect(samples.every((s) => s.authMs > 0)).toBe(true);
      // The cohort is colocated, so the last client must see everyone before it.
      expect(Math.max(...samples.map((s) => s.users))).toBe(CLIENTS - 1);
      // Generous bounds: this is a correctness/regression gate, not a benchmark.
      expect(authP95).toBeLessThan(1500);
      expect(syncP95).toBeLessThan(3000);
      // The public projection must stay compact (~585 B/user measured before).
      expect(bytesPerUser).toBeLessThan(1200);
    },
    120_000,
  );

  it(
    "fans a sync out to every connected client promptly",
    async () => {
      expect(sockets).toHaveLength(CLIENTS);

      const pending = sockets.map((ws) =>
        waitFor(ws, (m) => m.type === "sync" && m.delta === true),
      );

      const startedAt = performance.now();
      for (const ws of sockets) {
        ws.send(JSON.stringify({ type: "request_sync" }));
      }

      const messages = await Promise.all(pending);
      const elapsed = performance.now() - startedAt;

      console.log(`[load] delta fan-out to ${CLIENTS} clients in ${elapsed.toFixed(0)}ms`);

      expect(messages).toHaveLength(CLIENTS);
      expect(elapsed).toBeLessThan(2000);
    },
    60_000,
  );

  it(
    "keeps steady-state syncs tiny",
    async () => {
      const pending = sockets.map((ws) =>
        waitFor(ws, (m) => m.type === "sync" && m.delta === true),
      );

      for (const ws of sockets) {
        ws.send(JSON.stringify({ type: "request_sync" }));
      }

      const messages = await Promise.all(pending);
      const largest = Math.max(...messages.map((m) => JSON.stringify(m).length));
      const unchanged = messages.filter((m) => m.unchanged === true).length;

      console.log(
        `[load] steady-state sync: largest ${largest} B, ${unchanged}/${CLIENTS} unchanged`,
      );

      // Nothing moved between the fan-out and this round, so every client
      // should be on the empty heartbeat path.
      expect(unchanged).toBe(CLIENTS);
      expect(largest).toBeLessThan(200);
    },
    60_000,
  );
});
