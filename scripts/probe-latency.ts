/**
 * End-to-end location relay probe.
 *
 * Opens real WebSocket connections against a running socket server:
 *   - one sender, one receiver at the same spot
 *   - several "near" sockets inside the fan-out radius
 *   - several "far" sockets well outside it (they must stay silent)
 *
 * The sender emits one location ping per iteration and the receiver's
 * wall-clock delta is recorded, so the printed p50/p95/p99 include the real
 * throttle, JSON serialisation, a loopback hop and the server's fan-out work.
 * The observed fan-out is the number of sockets that actually received each
 * update.
 *
 * Usage:
 *   npm run probe:latency
 *   PROBE_WS_URL=ws://127.0.0.1:3001 PROBE_ITERATIONS=40 npm run probe:latency
 *
 * Requires the socket server to be running with the same NORBY_AUTH_SECRET
 * (the dev default is fine locally).
 */

import { WebSocket } from "ws";
import { signWsTicket } from "../src/lib/ws-auth";

const URL = process.env.PROBE_WS_URL || "ws://127.0.0.1:3001";
const ITERATIONS = Math.max(5, Number(process.env.PROBE_ITERATIONS || 40));
/**
 * Server relays at most one update per sender every 500 ms, so stay clear of
 * that window or the probe measures the throttle instead of the relay.
 */
const GAP_MS = Math.max(600, Number(process.env.PROBE_GAP_MS || 650));
const BASE = { lat: 19.076, lng: 72.8777 };
const NEAR_COUNT = 3;
const FAR_COUNT = 2;
/** ~222 km north: outside the 50 km fan-out radius. */
const FAR_OFFSET_LAT = 2;

type Probe = { id: string; ws: WebSocket; sentAt?: number };

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitFor(
  ws: WebSocket,
  predicate: (msg: any) => boolean,
  timeoutMs = 5000,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(new Error("Timed out waiting for a matching message"));
    }, timeoutMs);

    const onMessage = (raw: WebSocket.RawData) => {
      let message: any;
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

async function open(id: string, lat: number, lng: number): Promise<Probe> {
  const ws = new WebSocket(URL);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (error) => reject(error));
  });

  const authenticated = waitFor(ws, (m) => m.type === "auth_ok");
  ws.send(
    JSON.stringify({
      type: "auth",
      token: signWsTicket({ sub: id, name: id }),
    }),
  );
  await authenticated;

  ws.send(
    JSON.stringify({
      type: "location_update",
      user_id: id,
      username: id,
      lat,
      lng,
      radarRange: 50,
      isGhostMode: false,
    }),
  );

  return { id, ws };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return sorted[index];
}

async function main() {
  const sockets: Probe[] = [];
  const latencies: number[] = [];
  const fanouts: number[] = [];

  let current: {
    sentAt: number;
    receivedBy: Set<string>;
    receiverLatency: number | null;
  } | null = null;

  const track = (probe: Probe, isReceiver: boolean) => {
    probe.ws.on("message", (raw) => {
      let message: any;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (message.type !== "location_update") return;
      if (message.data?.user_id !== sender.id) return;
      if (!current) return;
      if (current.receivedBy.has(probe.id)) return;

      current.receivedBy.add(probe.id);
      if (isReceiver) {
        current.receiverLatency = performance.now() - current.sentAt;
      }
    });
  };

  const sender = await open("probe_sender", BASE.lat, BASE.lng);
  sockets.push(sender);

  const receiver = await open("probe_receiver", BASE.lat, BASE.lng);
  sockets.push(receiver);
  track(receiver, true);

  for (let i = 0; i < NEAR_COUNT; i += 1) {
    const near = await open(
      `probe_near_${i}`,
      BASE.lat + 0.002 * (i + 1),
      BASE.lng + 0.002 * (i + 1),
    );
    sockets.push(near);
    track(near, false);
  }

  for (let i = 0; i < FAR_COUNT; i += 1) {
    const far = await open(
      `probe_far_${i}`,
      BASE.lat + FAR_OFFSET_LAT + i,
      BASE.lng,
    );
    sockets.push(far);
    track(far, false);
  }

  // Let the server index every position, and let the sender's registration
  // update fall outside the 500 ms relay throttle, before measuring.
  await sleep(900);

  console.log(
    `[probe] ${URL} | iterations=${ITERATIONS} gap=${GAP_MS}ms | sockets=${sockets.length} (1 sender, 1 receiver, ${NEAR_COUNT} near, ${FAR_COUNT} far)`,
  );

  let timeouts = 0;

  for (let i = 0; i < ITERATIONS; i += 1) {
    const lat = BASE.lat + i * 0.00002;
    current = { sentAt: 0, receivedBy: new Set(), receiverLatency: null };

    const startedAt = performance.now();
    current.sentAt = startedAt;
    sender.ws.send(
      JSON.stringify({
        type: "location_update",
        user_id: sender.id,
        username: sender.id,
        lat,
        lng: BASE.lng,
        radarRange: 50,
        isGhostMode: false,
      }),
    );

    const deadline = Date.now() + 2000;
    while (
      current.receiverLatency === null &&
      Date.now() < deadline
    ) {
      await sleep(2);
    }

    if (current.receiverLatency === null) {
      timeouts += 1;
    } else {
      latencies.push(current.receiverLatency);
      fanouts.push(current.receivedBy.size);
    }

    const elapsed = performance.now() - startedAt;
    if (elapsed < GAP_MS) await sleep(GAP_MS - elapsed);
  }

  for (const probe of sockets) {
    probe.ws.terminate();
  }

  const p50 = percentile(latencies, 0.5);
  const p95 = percentile(latencies, 0.95);
  const p99 = percentile(latencies, 0.99);
  const max = latencies.length ? Math.max(...latencies) : 0;
  const fanoutMedian = percentile(fanouts, 0.5);
  const fanoutMax = fanouts.length ? Math.max(...fanouts) : 0;

  console.log(
    `[probe] latency (wall clock, sender -> receiver): p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms p99=${p99.toFixed(1)}ms max=${max.toFixed(1)}ms over ${latencies.length} samples`,
  );
  console.log(
    `[probe] fan-out: median=${fanoutMedian} max=${fanoutMax} of ${sockets.length - 1} other sockets (${NEAR_COUNT + 1} in radius, ${FAR_COUNT} out)`,
  );

  if (timeouts > 0) {
    console.error(`[probe] ${timeouts} update(s) never reached the receiver`);
  }
  if (fanoutMax > NEAR_COUNT + 1) {
    console.error(
      `[probe] fan-out exceeded the radius: ${fanoutMax} sockets received one update`,
    );
  }
  if (p95 > 250) {
    console.error(`[probe] p95 ${p95.toFixed(1)}ms is above the 250ms budget`);
  }

  const failed = timeouts > 0 || fanoutMax > NEAR_COUNT + 1 || p95 > 250;
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error("[probe] failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
