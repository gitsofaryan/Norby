import { createServer } from "http";
import { WebSocketServer, WebSocket } from "ws";
import { createClient } from "redis";
import { z } from "zod";
import * as client from "prom-client";
import crypto from "crypto";
import { verifyWsTicket } from "../lib/ws-auth";
import {
  clampRange,
  filterHotspotsForViewer,
  filterUsersForViewer,
  haversineKm,
  sanitizeInput,
  toPublicHotspot,
  toPublicUser,
  withinKm,
} from "./privacy";

export { sanitizeInput };

// ── Metrics Configuration ────────────────────────────────────────────────────
client.collectDefaultMetrics({ prefix: "norby_socket_" });

const metricMessagesReceived = new client.Counter({
  name: "norby_socket_messages_received_total",
  help: "Total number of WebSocket messages received",
  labelNames: ["type"],
});

const metricMessagesSent = new client.Counter({
  name: "norby_socket_messages_sent_total",
  help: "Total number of WebSocket messages sent",
  labelNames: ["type"],
});

const metricSyncDuration = new client.Histogram({
  name: "norby_socket_sync_duration_seconds",
  help: "Time taken to execute full synchronization logic",
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2],
});

const metricRedisCommands = new client.Histogram({
  name: "norby_socket_redis_command_duration_seconds",
  help: "Time taken to execute Redis commands",
  labelNames: ["command"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5],
});

// Global crash guards — never let the server process die
process.on("uncaughtException", (err) => {
  logEvent("uncaught_exception", { error: err.message, stack: err.stack });
});
process.on("unhandledRejection", (reason) => {
  logEvent("unhandled_rejection", { reason: String(reason) });
});

// ── Structured Logging Helper ────────────────────────────────────────────────
function logEvent(action: string, metadata: Record<string, any> = {}) {
  const logObj = {
    timestamp: new Date().toISOString(),
    action,
    ...metadata,
  };
  console.log(JSON.stringify(logObj));
}

/**
 * True when either side has blocked the other. Reads the live profiles so a
 * block is enforced on the server instead of only being filtered by clients.
 */
async function blockedBetween(
  userId: string,
  targetId: string,
): Promise<boolean> {
  if (!userId || !targetId || userId === targetId) return false;

  // The authoritative check: block lists the server itself has seen.
  if (
    blocksLocal.get(userId)?.has(targetId) ||
    blocksLocal.get(targetId)?.has(userId)
  ) {
    return true;
  }

  let aBlocks: string[] =
    Array.from(clientsLocal.values()).find((u) => u.user_id === userId)
      ?.blockedUsers || [];
  let bBlocks: string[] =
    Array.from(clientsLocal.values()).find((u) => u.user_id === targetId)
      ?.blockedUsers || [];

  if (useRedis && redisPub) {
    try {
      const raw = await redisPub.hmGet("norby:active_users", [
        userId,
        targetId,
      ]);
      const a = raw?.[0] ? JSON.parse(raw[0]) : null;
      const b = raw?.[1] ? JSON.parse(raw[1]) : null;
      if (Array.isArray(a?.blockedUsers)) aBlocks = a.blockedUsers;
      if (Array.isArray(b?.blockedUsers)) bBlocks = b.blockedUsers;
    } catch {
      // Fall back to whatever the local connection registry knows.
    }
  }

  return aBlocks.includes(targetId) || bBlocks.includes(userId);
}

async function userExists(userId: string): Promise<boolean> {
  if (useRedis && redisPub) {
    const exists = await redisPub.hExists("norby:active_users", userId);
    return !!exists;
  }
  return Array.from(clientsLocal.values()).some((u) => u.user_id === userId);
}

/**
 * True when the two users have an accepted chat request in either direction.
 * Direct messages are only allowed between connected people.
 */
async function connectionAccepted(a: string, b: string): Promise<boolean> {
  if (!a || !b || a === b) return false;

  const matches = (request: ChatRequest) =>
    request.status === "accepted" &&
    ((request.sender_id === a && request.target_id === b) ||
      (request.sender_id === b && request.target_id === a));

  if (useRedis && redisPub) {
    try {
      const raw = await redisPub.zRange(`norby:chat_reqs:${a}`, 0, -1);
      for (const entry of raw) {
        try {
          if (matches(JSON.parse(entry) as ChatRequest)) return true;
        } catch {
          // Ignore a malformed historical entry.
        }
      }
      return false;
    } catch {
      // Fall back to the local registry below.
    }
  }

  for (const request of chatRequestsLocal.values()) {
    if (matches(request)) return true;
  }
  return false;
}

const PORT = process.env.PORT ? parseInt(process.env.PORT) : 3001;
const REDIS_URL = process.env.REDIS_URL;

interface ClientInfo {
  user_id: string;
  username: string;
  avatar_url: string;
  vibeEmoji: string;
  lat: number;
  lng: number;
  last_seen: number;
  bio?: string;
  projectDescription?: string;
  openTo?: string[];
  selectedTags?: string[];
  gender?: string;
  age?: number;
  blockedUsers?: string[];
  radarRange?: number;
  hotspotRange?: number;
  is_broadcasting_audio?: boolean;
  isGhostMode?: boolean;
}

interface Message {
  id: string;
  sender_id: string;
  sender_username: string;
  sender_avatar: string;
  text: string;
  timestamp: number;
}

interface JoinRequest {
  user_id: string;
  username: string;
  avatar_url: string;
  status: "pending" | "accepted" | "declined";
}

interface Hotspot {
  id: string;
  host_id: string;
  host_username: string;
  host_avatar: string;
  title: string;
  category?: string;
  vibeEmoji: string;
  lat: number;
  lng: number;
  created_at: number;
  expires_at: number;
  requests: JoinRequest[];
  messages: Message[];
  host_bio?: string;
  host_tags?: string[];
  host_gender?: string;
  host_age?: number;
  hotspotRange?: number;
  osm_place_id?: number;
  osm_place_name?: string;
}

interface DirectMessage {
  id: string;
  sender_id: string;
  sender_username: string;
  sender_avatar: string;
  recipient_id: string;
  text: string;
  timestamp: number;
}

interface ChatRequest {
  sender_id: string;
  sender_username: string;
  sender_avatar: string;
  target_id: string;
  status: "pending" | "accepted" | "rejected";
  timestamp: number;
}

// ── Zod Message Validation Schemas ───────────────────────────────────────────
const LocationUpdateSchema = z.object({
  type: z.literal("location_update"),
  user_id: z.string(),
  username: z.string(),
  avatar_url: z.string().optional(),
  vibeEmoji: z.string().optional(),
  lat: z.number(),
  lng: z.number(),
  bio: z.string().max(200).optional().nullable(),
  projectDescription: z.string().max(200).optional().nullable(),
  openTo: z.array(z.string().max(50)).max(9).optional().nullable(),
  selectedTags: z.array(z.string().max(50)).max(6).optional().nullable(),
  gender: z.string().optional().nullable(),
  age: z
    .union([z.number(), z.string(), z.literal("")])
    .optional()
    .nullable(),
  blockedUsers: z.array(z.string()).optional().nullable(),
  radarRange: z.number().min(10).max(50).optional().nullable(),
  hotspotRange: z.number().min(10).max(50).optional().nullable(),
  is_broadcasting_audio: z.boolean().optional().nullable(),
  isGhostMode: z.boolean().optional().nullable(),
});

const CreateHotspotSchema = z.object({
  type: z.literal("create_hotspot"),
  user_id: z.string(),
  username: z.string(),
  avatar_url: z.string(),
  vibeEmoji: z.string(),
  title: z.string().min(1).max(100),
  category: z.string().max(50).optional().nullable(),
  lat: z.number(),
  lng: z.number(),
  host_bio: z.string().max(200).optional().nullable(),
  host_tags: z.array(z.string().max(50)).max(6).optional().nullable(),
  host_gender: z.string().optional().nullable(),
  host_age: z
    .union([z.number(), z.string(), z.literal("")])
    .optional()
    .nullable(),
  hotspotRange: z.number().min(10).max(50).optional().nullable(),
  osm_place_id: z.number().optional().nullable(),
  osm_place_name: z.string().optional().nullable(),
});

const RequestJoinSchema = z.object({
  type: z.literal("request_join"),
  roomId: z.string(),
  user_id: z.string(),
  username: z.string(),
  avatar_url: z.string(),
});

const RespondJoinSchema = z.object({
  type: z.literal("respond_join"),
  roomId: z.string(),
  guestId: z.string(),
  status: z.enum(["accepted", "declined"]),
});

const SendMessageSchema = z.object({
  type: z.literal("send_message"),
  roomId: z.string(),
  text: z.string().min(1).max(500),
  sender_id: z.string(),
  sender_username: z.string(),
  sender_avatar: z.string(),
});

const LeaveHotspotSchema = z.object({
  type: z.literal("leave_hotspot"),
  roomId: z.string(),
  user_id: z.string(),
});

const SendWaveSchema = z.object({
  type: z.literal("send_wave"),
  target_user_id: z.string(),
  sender_id: z.string(),
  sender_username: z.string(),
});

const SendChatRequestSchema = z.object({
  type: z.literal("send_chat_request"),
  target_user_id: z.string(),
});

const RespondChatRequestSchema = z.object({
  type: z.literal("respond_chat_request"),
  sender_id: z.string(),
  status: z.enum(["accepted", "rejected"]),
});

const SendDirectMessageSchema = z.object({
  type: z.literal("send_direct_message"),
  recipient_id: z.string(),
  text: z.string().min(1).max(500),
});

const DirectMessageTypingSchema = z.object({
  type: z.literal("direct_message_typing"),
  recipient_id: z.string(),
  is_typing: z.boolean(),
});

const RequestChatsSchema = z.object({
  type: z.literal("request_chats"),
  user_id: z.string().optional(),
});

const AuthSchema = z.object({
  type: z.literal("auth"),
  token: z.string().min(10).max(4096),
});

const ReportUserSchema = z.object({
  type: z.literal("report_user"),
  target_user_id: z.string().min(1).max(64),
  reason: z.enum([
    "harassment",
    "spam",
    "impersonation",
    "underage",
    "inappropriate",
    "other",
  ]),
  note: z.string().max(500).optional().nullable(),
});

// ── Call Signaling Schemas ──
const CallRequestSchema = z.object({
  type: z.literal("call_request"),
  target_user_id: z.string(),
  caller_id: z.string(),
  caller_username: z.string(),
  caller_avatar: z.string().optional().nullable(),
});

const CallResponseSchema = z.object({
  type: z.literal("call_response"),
  target_user_id: z.string(),
  responder_id: z.string(),
  status: z.enum(["accepted", "rejected"]),
});

const CallEndSchema = z.object({
  type: z.literal("call_end"),
  target_user_id: z.string(),
  // Relayed back to the peer so it knows which remote stream to tear down.
  sender_id: z.string().optional(),
});

// ── WebRTC Signaling Schemas ──
const RTCOfferSchema = z.object({
  type: z.literal("rtc_offer"),
  target_user_id: z.string(),
  sender_id: z.string(),
  offer: z.any(),
});

const RTCAnswerSchema = z.object({
  type: z.literal("rtc_answer"),
  target_user_id: z.string(),
  sender_id: z.string(),
  answer: z.any(),
});

const RTCICECandidateSchema = z.object({
  type: z.literal("rtc_ice_candidate"),
  target_user_id: z.string(),
  sender_id: z.string(),
  candidate: z.any(),
});

const IncomingMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("request_sync"), user_id: z.string().optional() }),
  LocationUpdateSchema,
  CreateHotspotSchema,
  RequestJoinSchema,
  RespondJoinSchema,
  SendMessageSchema,
  LeaveHotspotSchema,
  SendWaveSchema,
  SendChatRequestSchema,
  RespondChatRequestSchema,
  SendDirectMessageSchema,
  DirectMessageTypingSchema,
  RequestChatsSchema,
  AuthSchema,
  ReportUserSchema,
  RTCOfferSchema,
  RTCAnswerSchema,
  RTCICECandidateSchema,
  CallRequestSchema,
  CallResponseSchema,
  CallEndSchema,
]);

// ── In-Memory Fallback State (used if Redis is inactive/not configured) ──────
const clientsLocal = new Map<WebSocket, ClientInfo>();
const hotspotsLocal = new Map<string, Hotspot>();
const lastBroadcastTime = new Map<string, number>(); // userId -> timestamp for throttle
const lastSyncTime = new Map<WebSocket, number>(); // ws -> timestamp for sync throttle
const rateLimits = new Map<
  WebSocket,
  { count: number; signalCount: number; resetAt: number }
>();

// Chat state (local fallback)
const chatRequestsLocal = new Map<string, ChatRequest>(); // key: "senderId:targetId"
const directMessagesLocal = new Map<string, DirectMessage[]>(); // key: "sortedUserA:sortedUserB"

// Server-owned block lists, derived from the profile payload but never trusted
// as the only copy at decision time. Cleared when a user disconnects.
const blocksLocal = new Map<string, Set<string>>();

// Per-socket snapshot used to send only what changed since the last sync.
type SyncState = {
  users: Map<string, string>;
  hotspots: string;
  lat: number;
  lng: number;
  range: number;
  at: number;
};

// Short-lived single-use ticket registry: jti -> expiry (ms).
const usedTickets = new Map<string, number>();

// Reports are kept in memory for the local fallback (and mirrored to Redis when
// available). A durable moderation store replaces this when reporting goes live.
interface UserReport {
  id: string;
  reporter_id: string;
  target_id: string;
  reason: string;
  note: string;
  created_at: number;
}
const reportsLocal: UserReport[] = [];

// ── Redis Clients ────────────────────────────────────────────────────────────
let redisPub: ReturnType<typeof createClient> | null = null;
let redisSub: ReturnType<typeof createClient> | null = null;
let useRedis = false;

// ── Clean Expired Data Loop (1 min) ──────────────────────────────────────────
setInterval(async () => {
  const now = Date.now();
  const dayAgo = now - 24 * 60 * 60 * 1000;

  if (useRedis && redisPub) {
    try {
      // Hotspots cleanup via ZSET sweep instead of hGetAll
      const expiredTimer = metricRedisCommands.startTimer({
        command: "ZRANGEBYSCORE",
      });
      const expiredIds = await redisPub.zRangeByScore(
        "norby:hotspot_expirations",
        0,
        now,
      );
      expiredTimer();

      if (expiredIds.length > 0) {
        const pipeline = redisPub.multi();
        expiredIds.forEach((id) => {
          pipeline.hDel("norby:hotspots", id);
          pipeline.zRem("norby:hotspot_locations", id);
          pipeline.zRem("norby:hotspot_expirations", id);
        });
        await pipeline.exec();

        expiredIds.forEach((id) => logEvent("hotspot_expired", { id }));
        publishHotspotUpdate();
      }

      // Chat requests cleanup is now handled lazily per-user in sendChatsSync!
    } catch (e: any) {
      logEvent("redis_cleanup_error", { error: e.message });
    }
  } else {
    // In-memory fallback cleanup
    let changed = false;
    for (const [id, hotspot] of hotspotsLocal.entries()) {
      if (hotspot.expires_at < now) {
        hotspotsLocal.delete(id);
        changed = true;
        logEvent("local_hotspot_expired", { id });
      }
    }
    if (changed) {
      broadcastHotspotList(Array.from(hotspotsLocal.values()));
    }

    // Prune local expired chat requests
    for (const [key, req] of chatRequestsLocal.entries()) {
      if (req.timestamp < dayAgo) {
        chatRequestsLocal.delete(key);
        logEvent("local_chat_request_expired", { key });
      }
    }

    // Prune local expired direct messages
    for (const [convoId, msgs] of directMessagesLocal.entries()) {
      const filtered = msgs.filter((m) => m.timestamp > dayAgo);
      if (filtered.length !== msgs.length) {
        if (filtered.length === 0) {
          directMessagesLocal.delete(convoId);
        } else {
          directMessagesLocal.set(convoId, filtered);
        }
        logEvent("local_dms_expired", {
          convoId,
          deleted_count: msgs.length - filtered.length,
        });
      }
    }
  }
}, 60 * 1000);

// Health check + static endpoint server
const server = createServer(async (req, res) => {
  if (req.url === "/health") {
    const health = {
      status: "ok",
      timestamp: new Date().toISOString(),
      redis: {
        enabled: useRedis,
        connected: useRedis && redisPub?.isOpen ? "connected" : "disconnected",
      },
      clients: wss.clients.size,
    };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(health));
    return;
  }

  if (req.url === "/metrics") {
    res.writeHead(200, { "Content-Type": client.register.contentType });
    res.end(await client.register.metrics());
    return;
  }

  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Norby WebSocket server is running.");
});

const wss = new WebSocketServer({
  server,
  // Sync payloads are large, highly repetitive JSON (names, avatars, bios).
  // Reusing the deflate context makes them cheap to compress and cuts the bytes
  // a phone downloads every few seconds by roughly an order of magnitude.
  perMessageDeflate: {
    threshold: 512,
    concurrencyLimit: 10,
    clientNoContextTakeover: true,
    serverNoContextTakeover: false,
  },
});

// ── Local Broadcast ──────────────────────────────────────────────────────────
function broadcastLocal(msg: object) {
  const payload = JSON.stringify(msg);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
      metricMessagesSent.inc({ type: "local_broadcast" });
    }
  });
}

/** Block lists of every currently connected user, keyed by user id. */
function localBlockLists(): Map<string, string[]> {
  const lists = new Map<string, string[]>();
  for (const info of clientsLocal.values()) {
    if (info.blockedUsers?.length) lists.set(info.user_id, info.blockedUsers);
  }
  return lists;
}

/**
 * Sends the hotspot list to every client with that client's own view of it.
 * A global broadcast used to hand every exact hotspot coordinate, guest roster
 * and private chat log to every connected socket, including users with no
 * location and users far outside the radar range.
 */
function broadcastHotspotList(hotspots: Hotspot[]) {
  const hostBlockedUsers = localBlockLists();
  wss.clients.forEach((client) => {
    if (client.readyState !== WebSocket.OPEN) return;
    const viewer = clientsLocal.get(client);
    const visible = viewer
      ? filterHotspotsForViewer(hotspots, viewer, { hostBlockedUsers }).map(
          (hotspot) => toPublicHotspot(hotspot, viewer.user_id),
        )
      : [];
    client.send(JSON.stringify({ type: "hotspots_list", hotspots: visible }));
    metricMessagesSent.inc({ type: "hotspots_list" });
  });
}

// ── Find Local Socket by User ID ─────────────────────────────────────────────
function findLocalSocketByUserId(userId: string): WebSocket | null {
  for (const [ws, info] of clientsLocal.entries()) {
    if (info.user_id === userId && ws.readyState === WebSocket.OPEN) {
      return ws;
    }
  }
  return null;
}

// ── Chat Synchronization Helpers ─────────────────────────────────────────────
async function sendChatsSync(ws: WebSocket, userId: string) {
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  let allRequests: ChatRequest[] = [];

  if (useRedis && redisPub) {
    try {
      const metricEnd = metricRedisCommands.startTimer({
        command: "ZREMRANGEBYSCORE",
      });
      await redisPub.zRemRangeByScore(`norby:chat_reqs:${userId}`, 0, dayAgo);
      metricEnd();

      const fetchEnd = metricRedisCommands.startTimer({ command: "ZRANGE" });
      const raw = await redisPub.zRange(`norby:chat_reqs:${userId}`, 0, -1);
      fetchEnd();

      allRequests = raw.map((r) => JSON.parse(r));
    } catch (e: any) {
      logEvent("redis_sync_chats_error", { error: e.message });
    }
  } else {
    // Local fallback
    for (const [key, req] of chatRequestsLocal.entries()) {
      if (req.timestamp < dayAgo) {
        chatRequestsLocal.delete(key);
      } else if (req.sender_id === userId || req.target_id === userId) {
        allRequests.push(req);
      }
    }
  }

  // Ensure uniqueness in case of overlapping records
  const uniqueRequests = Array.from(
    new Map(
      allRequests.map((r) => [`${r.sender_id}:${r.target_id}`, r]),
    ).values(),
  );

  ws.send(
    JSON.stringify({
      type: "chats_list",
      requests: uniqueRequests,
    }),
  );
  metricMessagesSent.inc({ type: "chats_list" });
}

async function triggerChatsSync(userId: string) {
  const localSocket = findLocalSocketByUserId(userId);
  if (localSocket) {
    await sendChatsSync(localSocket, userId);
  }

  if (useRedis && redisPub) {
    try {
      await redisPub.publish(
        "norby:direct_notifications",
        JSON.stringify({
          target_user_id: userId,
          payload: {
            type: "chats_sync_needed",
          },
        }),
      );
    } catch (e: any) {
      logEvent("redis_trigger_chats_sync_failed", { error: e.message });
    }
  }
}

// ── Redis Communication Helpers ──────────────────────────────────────────────
async function publishHotspotUpdate() {
  if (redisPub) {
    try {
      const all = await redisPub.hGetAll("norby:hotspots");
      const list = Object.values(all).map((h) => JSON.parse(h));
      await redisPub.publish(
        "norby:hotspots_updates",
        JSON.stringify({
          type: "hotspots_list",
          hotspots: list,
        }),
      );
    } catch (e: any) {
      logEvent("redis_publish_hotspots_error", { error: e.message });
    }
  }
}

// ── Secure Sync & Broadcast Helpers ──────────────────────────────────────────
function getDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number) {
  // Cheap pre-filter. Must exceed the max radar range (50km ≈ 0.45° lat).
  if (Math.abs(lat1 - lat2) > 0.5 || Math.abs(lon1 - lon2) > 0.5) {
    return 999999;
  }

  const R = 6371; // Radius of the earth in km
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) *
      Math.cos(lat2 * (Math.PI / 180)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c; // Distance in km
}

async function sendSync(ws: WebSocket) {
  const endTimer = metricSyncDuration.startTimer();
  const clientInfo = clientsLocal.get(ws);
  if (!clientInfo) {
    endTimer();
    return;
  }

  if (clientInfo.lat === 0 && clientInfo.lng === 0) {
    // BUG-19: Skip geo operations when coordinates are 0,0
    (ws as any).syncState = undefined;
    ws.send(
      JSON.stringify({
        type: "sync",
        users: [],
        hotspots: [],
      }),
    );
    endTimer();
    return;
  }

  let allUsers: ClientInfo[] = [];
  let allHotspots: Hotspot[] = [];

  if (useRedis && redisPub) {
    try {
      await redisPub.set(
        `norby:user_session:${clientInfo.user_id}`,
        (ws as any).socketId || "default",
        { EX: 45 },
      );

      const maxRange = Math.max(10, Math.min(50, clientInfo.radarRange || 15));

      // Geo-spatial query for active users
      const nearbyUserIds = await redisPub.geoSearch(
        "norby:user_locations",
        { latitude: clientInfo.lat, longitude: clientInfo.lng },
        { radius: maxRange, unit: "km" },
      );

      if (nearbyUserIds && nearbyUserIds.length > 0) {
        const rawUsers = (await redisPub.hmGet(
          "norby:active_users",
          nearbyUserIds,
        )) as any[];

        const now = Date.now();
        allUsers = rawUsers
          .filter(Boolean)
          .map((u: any) => JSON.parse(u))
          .filter((user) => {
            const isAlive = now - (user.last_seen || 0) <= 45000;
            return isAlive;
          });
      }

      // Geo-spatial query for nearby hotspots
      const nearbyHotspotIds = await redisPub.geoSearch(
        "norby:hotspot_locations",
        { latitude: clientInfo.lat, longitude: clientInfo.lng },
        { radius: maxRange, unit: "km" },
      );

      const validHotspots: Hotspot[] = [];
      const expiredHotspotIds: string[] = [];

      if (nearbyHotspotIds && nearbyHotspotIds.length > 0) {
        const fetchTimer = metricRedisCommands.startTimer({ command: "HMGET" });
        const rawHotspots = await redisPub.hmGet(
          "norby:hotspots",
          nearbyHotspotIds,
        );
        fetchTimer();

        rawHotspots.forEach((raw, i) => {
          if (!raw) return;
          try {
            const h: Hotspot = JSON.parse(raw as string);
            if (h.expires_at > Date.now()) {
              validHotspots.push(h);
            } else {
              expiredHotspotIds.push(nearbyHotspotIds[i]);
            }
          } catch {
            expiredHotspotIds.push(nearbyHotspotIds[i]);
          }
        });
      }

      // Purge expired hotspots lazily found during GEOSEARCH
      if (expiredHotspotIds.length > 0) {
        logEvent("redis_purge_expired_hotspots", {
          count: expiredHotspotIds.length,
        });
        const purgePipeline = redisPub.multi();
        expiredHotspotIds.forEach((rid) => {
          purgePipeline.zRem("norby:hotspot_locations", rid);
          purgePipeline.hDel("norby:hotspots", rid);
          purgePipeline.zRem("norby:hotspot_expirations", rid);
        });
        await purgePipeline.exec();
      }

      allHotspots = validHotspots;
    } catch (e: any) {
      logEvent("redis_geo_sync_failed", { error: e.message });
    }
  } else {
    allUsers = Array.from(clientsLocal.values());
    allHotspots = Array.from(hotspotsLocal.values());
  }

  // Filter active users: omit blocks, ghost mode and radar ranges
  const activeUsers = filterUsersForViewer(allUsers, clientInfo).map(
    toPublicUser,
  );

  // Filter hotspots by host blocks, expiry and the viewer's radar range, then
  // project them so non-members never receive the private chat log or roster.
  const activeHotspots = filterHotspotsForViewer(allHotspots, clientInfo).map(
    (hotspot) => toPublicHotspot(hotspot, clientInfo.user_id),
  );

  // ── Incremental sync ─────────────────────────────────────────────────────
  // Sending the whole neighbourhood every 3 seconds costs bandwidth and battery,
  // and its size grows with crowd density ( ~585 B/user ). After the first full
  // snapshot only changed users, departed ids and changed hotspots are sent.
  // A full snapshot is forced when the viewer moves, changes radar range, or
  // every 30s as a correction.
  const now = Date.now();
  const previous = (ws as any).syncState as SyncState | undefined;
  const range = clampRange(clientInfo.radarRange);
  const viewerMoved =
    !previous ||
    previous.range !== range ||
    !withinKm(previous.lat, previous.lng, clientInfo.lat, clientInfo.lng, 0.2);

  if (viewerMoved || now - previous!.at > 30000) {
    const snapshot = new Map<string, string>();
    for (const user of activeUsers) {
      snapshot.set(user.user_id, JSON.stringify(user));
    }
    (ws as any).syncState = {
      users: snapshot,
      hotspots: JSON.stringify(activeHotspots),
      lat: clientInfo.lat,
      lng: clientInfo.lng,
      range,
      at: now,
    } satisfies SyncState;

    ws.send(
      JSON.stringify({
        type: "sync",
        users: activeUsers,
        hotspots: activeHotspots,
        full: true,
      }),
    );
    return;
  }

  const state = previous!;
  const changed: typeof activeUsers = [];
  const seen = new Set<string>();
  for (const user of activeUsers) {
    seen.add(user.user_id);
    const fingerprint = JSON.stringify(user);
    if (state.users.get(user.user_id) !== fingerprint) {
      changed.push(user);
      state.users.set(user.user_id, fingerprint);
    }
  }

  const removed: string[] = [];
  for (const id of state.users.keys()) {
    if (!seen.has(id)) {
      removed.push(id);
      state.users.delete(id);
    }
  }

  const hotspotsJson = JSON.stringify(activeHotspots);
  const hotspotsChanged = hotspotsJson !== state.hotspots;
  if (hotspotsChanged) state.hotspots = hotspotsJson;
  state.at = now;

  if (changed.length === 0 && removed.length === 0 && !hotspotsChanged) {
    // A tiny heartbeat keeps the client's "nearby" state fresh without a body.
    ws.send(JSON.stringify({ type: "sync", delta: true, unchanged: true }));
    return;
  }

  ws.send(
    JSON.stringify({
      type: "sync",
      delta: true,
      users: changed,
      removed,
      ...(hotspotsChanged ? { hotspots: activeHotspots } : {}),
    }),
  );
}

function broadcastLocationUpdate(data: ClientInfo, senderWs?: WebSocket) {
  if (data.isGhostMode) return; // BUG-09: Do not broadcast location of ghost mode users

  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      if (senderWs && client === senderWs) return;

      const recipientInfo = clientsLocal.get(client);
      if (recipientInfo) {
        if (recipientInfo.user_id === data.user_id) return;

        const iBlockedU = (data.blockedUsers || []).includes(
          recipientInfo.user_id,
        );
        const uBlockedMe = (recipientInfo.blockedUsers || []).includes(
          data.user_id,
        );
        if (iBlockedU || uBlockedMe) return;

        // If recipient has no valid coordinates yet, don't leak other locations to them
        if (
          recipientInfo.lat === 0 ||
          recipientInfo.lng === 0 ||
          !recipientInfo.lat ||
          !recipientInfo.lng
        ) {
          return;
        }

        const maxRange = clampRange(recipientInfo.radarRange);
        if (
          !withinKm(
            recipientInfo.lat,
            recipientInfo.lng,
            data.lat,
            data.lng,
            maxRange,
          )
        ) {
          return;
        }
      }
      client.send(
        JSON.stringify({
          type: "location_update",
          data: toPublicUser(data),
        }),
      );
    }
  });
}

// ── Connection Handler ───────────────────────────────────────────────────────
wss.on("connection", async (ws: any) => {
  ws.socketId = crypto.randomUUID();
  logEvent("client_connected", {
    connected_clients: wss.clients.size,
    socket_id: ws.socketId,
  });
  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", async (raw: any) => {
    // ── Connection-level Rate Limiting ───────────────────────────────────────
    // WebRTC signaling (especially trickled ICE candidates) arrives in bursts
    // that easily exceed 20/sec; dropping any of them breaks call setup, so
    // signaling gets a much higher ceiling than regular app messages.
    const rawText = raw.toString();
    const isSignaling = /"type"\s*:\s*"(rtc_offer|rtc_answer|rtc_ice_candidate|call_request|call_response|call_end)"/.test(
      rawText,
    );
    const now = Date.now();
    let limit = rateLimits.get(ws);
    if (!limit || now > limit.resetAt) {
      limit = { count: 0, signalCount: 0, resetAt: now + 1000 };
      rateLimits.set(ws, limit);
    }
    const used = isSignaling ? ++limit.signalCount : ++limit.count;
    const max = isSignaling ? 200 : 20;
    if (used > max) {
      const info = clientsLocal.get(ws);
      logEvent("rate_limit_exceeded", {
        user_id: info?.user_id,
        username: info?.username,
        signaling: isSignaling,
      });
      ws.send(
        JSON.stringify({
          type: "error",
          message: `Rate limit exceeded (max ${max} messages/second)`,
        }),
      );
      return;
    }

    try {
      const parsedData = JSON.parse(rawText);

      // ── Zod Message Validation ─────────────────────────────────────────────
      const validation = IncomingMessageSchema.safeParse(parsedData);
      if (!validation.success) {
        logEvent("message_validation_failed", {
          error: validation.error.format(),
          rawData: parsedData,
        });
        ws.send(
          JSON.stringify({
            type: "error",
            message: "Message validation failed",
          }),
        );
        return;
      }

      const data = validation.data;
      metricMessagesReceived.inc({ type: data.type });

      // ── Session token gate ────────────────────────────────────────────────
      if (data.type === "auth") {
        const result = verifyWsTicket(data.token);
        if (!result.ok) {
          logEvent("auth_rejected", { reason: result.reason, socket_id: ws.socketId });
          ws.send(
            JSON.stringify({
              type: "auth_error",
              message:
                result.reason === "expired"
                  ? "Session token expired. Reconnecting."
                  : "Invalid session token.",
            }),
          );
          ws.close(1008, "Unauthorized");
          return;
        }

        if (usedTickets.has(result.payload.jti)) {
          logEvent("auth_replay_rejected", { socket_id: ws.socketId });
          ws.send(
            JSON.stringify({ type: "auth_error", message: "Session token already used." }),
          );
          ws.close(1008, "Unauthorized");
          return;
        }

        // A socket is bound to exactly one identity for its lifetime.
        const existingAuth = (ws as any).authUser;
        if (existingAuth && existingAuth.sub !== result.payload.sub) {
          ws.send(
            JSON.stringify({ type: "auth_error", message: "This connection is already authenticated." }),
          );
          ws.close(1008, "Unauthorized");
          return;
        }

        usedTickets.set(result.payload.jti, result.payload.exp);
        if (usedTickets.size > 5000) {
          const now = Date.now();
          usedTickets.forEach((exp, jti) => {
            if (exp <= now) usedTickets.delete(jti);
          });
        }

        (ws as any).authUser = result.payload;
        logEvent("client_authenticated", {
          user_id: result.payload.sub,
          socket_id: ws.socketId,
        });
        ws.send(
          JSON.stringify({ type: "auth_ok", user_id: result.payload.sub }),
        );
        return;
      }

      const authUser = (ws as any).authUser as
        | { sub: string; name: string }
        | undefined;
      if (!authUser) {
        logEvent("unauthenticated_action_rejected", { type: data.type });
        ws.send(
          JSON.stringify({ type: "error", message: "Authentication required" }),
        );
        return;
      }

      // Identity verification: Ensure client registers location first and verify matching user_id/sender_id
      const boundClient = clientsLocal.get(ws);
      if (boundClient) {
        // Every message that names its own sender must agree with the identity
        // this socket registered. Call signalling used to slip through because
        // it names the sender as caller_id / responder_id instead.
        const incomingUserId =
          data.type === "respond_chat_request"
            ? null
            : (data as any).user_id ||
              (data as any).sender_id ||
              (data as any).caller_id ||
              (data as any).responder_id;

        if (incomingUserId && incomingUserId !== authUser.sub) {
          logEvent("identity_mismatch_rejected", {
            bound_id: authUser.sub,
            incoming_id: incomingUserId,
            type: data.type,
          });
          ws.send(
            JSON.stringify({
              type: "error",
              message: "Identity mismatch",
            }),
          );
          return;
        }
      } else if (data.type !== "location_update") {
        logEvent("unregistered_client_action_rejected", { type: data.type });
        ws.send(
          JSON.stringify({
            type: "error",
            message: "Client must register location first",
          }),
        );
        return;
      }

      if (data.type === "request_sync") {
        await sendSync(ws);
        return;
      }

      if (data.type === "location_update") {
        const existing = clientsLocal.get(ws);
        const info: ClientInfo = {
          user_id: data.user_id,
          username: data.username,
          avatar_url: data.avatar_url || existing?.avatar_url || "",
          vibeEmoji: data.vibeEmoji || existing?.vibeEmoji || "☕",
          lat: data.lat,
          lng: data.lng,
          last_seen: Date.now(),
          bio:
            data.bio !== undefined
              ? sanitizeInput(data.bio)
              : existing?.bio || "",
          projectDescription:
            data.projectDescription !== undefined
              ? sanitizeInput(data.projectDescription)
              : existing?.projectDescription || "",
          openTo:
            data.openTo !== undefined
              ? (data.openTo || [])
                  .slice(0, 9)
                  .map((value: string) => sanitizeInput(value))
              : existing?.openTo || [],
          selectedTags:
            data.selectedTags !== undefined
              ? data.selectedTags || []
              : existing?.selectedTags || [],
          gender:
            data.gender !== undefined
              ? data.gender || ""
              : existing?.gender || "",
          age: typeof data.age === "number" ? data.age : existing?.age,
          blockedUsers:
            data.blockedUsers !== undefined
              ? data.blockedUsers || []
              : existing?.blockedUsers || [],
          radarRange:
            typeof data.radarRange === "number"
              ? Math.max(10, Math.min(50, data.radarRange))
              : existing?.radarRange || 15,
          hotspotRange:
            typeof data.hotspotRange === "number"
              ? Math.max(10, Math.min(50, data.hotspotRange))
              : existing?.hotspotRange || 15,
          is_broadcasting_audio:
            data.is_broadcasting_audio !== undefined
              ? !!data.is_broadcasting_audio
              : existing?.is_broadcasting_audio || false,
          isGhostMode:
            data.isGhostMode !== undefined
              ? !!data.isGhostMode
              : existing?.isGhostMode || false,
        };

        clientsLocal.set(ws, info);

        // Keep the server's own copy of the block list so decisions do not
        // depend on the payload of a later message.
        if (Array.isArray(info.blockedUsers)) {
          blocksLocal.set(info.user_id, new Set(info.blockedUsers));
        }

        // Kick on Block relationship sync (BUG-08 optimization: run only when blocks list changes)
        const infoBlocks = info.blockedUsers || [];
        const existingBlocks = existing?.blockedUsers || [];
        const blocksChanged =
          JSON.stringify([...infoBlocks].sort()) !==
          JSON.stringify([...existingBlocks].sort());

        if (infoBlocks.length > 0 && blocksChanged) {
          if (useRedis && redisPub) {
            try {
              const rawHotspots = await redisPub.hGetAll("norby:hotspots");
              for (const [rid, rawH] of Object.entries(rawHotspots)) {
                const hotspot: Hotspot = JSON.parse(rawH);
                const isHostBlocker = hotspot.host_id === info.user_id;
                let changed = false;

                if (isHostBlocker) {
                  const initialLen = hotspot.requests.length;
                  hotspot.requests = hotspot.requests.filter(
                    (r) => !infoBlocks.includes(r.user_id),
                  );
                  if (hotspot.requests.length !== initialLen) changed = true;
                } else {
                  const isGuestBlocked = infoBlocks.includes(hotspot.host_id);
                  if (isGuestBlocked) {
                    const initialLen = hotspot.requests.length;
                    hotspot.requests = hotspot.requests.filter(
                      (r) => r.user_id !== info.user_id,
                    );
                    if (hotspot.requests.length !== initialLen) changed = true;
                  }
                }

                if (changed) {
                  await redisPub.hSet(
                    "norby:hotspots",
                    rid,
                    JSON.stringify(hotspot),
                  );
                  await redisPub.publish(
                    "norby:chat_messages",
                    JSON.stringify({
                      roomId: rid,
                      rosterUpdateOnly: true,
                      hotspot,
                    }),
                  );
                }
              }
            } catch (e: any) {
              logEvent("kick_on_block_failed", { error: e.message });
            }
          } else {
            // Local fallback
            for (const [rid, hotspot] of hotspotsLocal.entries()) {
              const isHostBlocker = hotspot.host_id === info.user_id;
              let changed = false;
              if (isHostBlocker) {
                const initialLen = hotspot.requests.length;
                hotspot.requests = hotspot.requests.filter(
                  (r) => !infoBlocks.includes(r.user_id),
                );
                if (hotspot.requests.length !== initialLen) changed = true;
              } else {
                const isGuestBlocked = infoBlocks.includes(hotspot.host_id);
                if (isGuestBlocked) {
                  const initialLen = hotspot.requests.length;
                  hotspot.requests = hotspot.requests.filter(
                    (r) => r.user_id !== info.user_id,
                  );
                  if (hotspot.requests.length !== initialLen) changed = true;
                }
              }

              if (changed) {
                const localUids = hotspot.requests
                  .filter((r) => r.status === "accepted")
                  .map((r) => r.user_id);
                localUids.push(hotspot.host_id);
                localUids.forEach((uid) => {
                  const cs = findLocalSocketByUserId(uid);
                  if (cs)
                    cs.send(
                      JSON.stringify({
                        type: "room_sync",
                        roomId: rid,
                        hotspot,
                      }),
                    );
                });
              }
            }
          }
        }

        if (useRedis && redisPub) {
          await redisPub.hSet(
            "norby:active_users",
            info.user_id,
            JSON.stringify(info),
          );

          await redisPub.geoAdd("norby:user_locations", {
            longitude: info.lng,
            latitude: info.lat,
            member: info.user_id,
          });

          await redisPub.set(
            `norby:user_session:${info.user_id}`,
            ws.socketId || "default",
            {
              EX: 45,
            },
          );

          const nowBroadcast = Date.now();
          const lastTime = lastBroadcastTime.get(info.user_id) || 0;
          if (nowBroadcast - lastTime >= 2000) {
            lastBroadcastTime.set(info.user_id, nowBroadcast);
            await redisPub.publish(
              "norby:location_updates",
              JSON.stringify({
                type: "location_update",
                data: info,
              }),
            );
          }
        } else {
          // Local fallback — also throttle
          const nowBroadcast = Date.now();
          const lastTime = lastBroadcastTime.get(info.user_id) || 0;
          if (nowBroadcast - lastTime >= 2000) {
            lastBroadcastTime.set(info.user_id, nowBroadcast);
            broadcastLocationUpdate(info, ws);
          }
        }

        // Throttled sync: max 1 full sync per 3 seconds per client to prevent Redis hammering
        const nowSync = Date.now();
        const lastSync = lastSyncTime.get(ws) || 0;
        if (nowSync - lastSync >= 3000) {
          lastSyncTime.set(ws, nowSync);
          await sendSync(ws);
        }
      } else if (data.type === "create_hotspot") {
        const roomId = `room_${Math.random().toString(36).substring(2, 8)}`;
        const hostId = data.user_id;

        const newHotspot: Hotspot = {
          id: roomId,
          host_id: hostId,
          host_username: data.username,
          host_avatar: data.avatar_url || "",
          title: sanitizeInput(data.title),
          category: data.category ? sanitizeInput(data.category) : "community",
          vibeEmoji: data.vibeEmoji || "☕",
          lat: data.lat,
          lng: data.lng,
          created_at: Date.now(),
          expires_at: Date.now() + 60 * 60 * 1000,
          requests: [
            {
              user_id: hostId,
              username: data.username,
              avatar_url: data.avatar_url || "",
              status: "accepted",
            },
          ],
          messages: [],
          host_bio: sanitizeInput(data.host_bio),
          host_tags: data.host_tags || [],
          host_gender: data.host_gender || "",
          host_age:
            typeof data.host_age === "number" ? data.host_age : undefined,
          hotspotRange:
            typeof data.hotspotRange === "number"
              ? data.hotspotRange
              : undefined,
          osm_place_id:
            typeof data.osm_place_id === "number"
              ? data.osm_place_id
              : undefined,
          osm_place_name:
            typeof data.osm_place_name === "string"
              ? data.osm_place_name
              : undefined,
        };

        logEvent("hotspot_created", {
          roomId,
          host_id: hostId,
          title: newHotspot.title,
        });

        if (useRedis && redisPub) {
          await redisPub.hSet(
            "norby:hotspots",
            roomId,
            JSON.stringify(newHotspot),
          );

          await redisPub.geoAdd("norby:hotspot_locations", {
            longitude: newHotspot.lng,
            latitude: newHotspot.lat,
            member: roomId,
          });

          await redisPub.zAdd("norby:hotspot_expirations", {
            score: newHotspot.expires_at,
            value: roomId,
          });

          await publishHotspotUpdate();

          ws.send(
            JSON.stringify({
              type: "hotspot_created",
              roomId,
              hotspot: newHotspot,
            }),
          );
        } else {
          hotspotsLocal.set(roomId, newHotspot);
          broadcastHotspotList(Array.from(hotspotsLocal.values()));
          ws.send(
            JSON.stringify({
              type: "hotspot_created",
              roomId,
              hotspot: newHotspot,
            }),
          );
        }
      } else if (data.type === "request_join") {
        const { roomId, user_id, username, avatar_url } = data;
        logEvent("join_requested", { roomId, user_id, username });

        if (useRedis && redisPub) {
          const rawHotspot = await redisPub.hGet("norby:hotspots", roomId);
          if (!rawHotspot) return;
          const hotspot: Hotspot = JSON.parse(rawHotspot);

          if (hotspot.expires_at <= Date.now()) return;
          if (await blockedBetween(user_id, hotspot.host_id)) return;

          let request = hotspot.requests.find((r) => r.user_id === user_id);
          if (request) {
            // Re-requesting must never downgrade an existing membership.
            if (request.status !== "accepted") request.status = "pending";
          } else {
            request = {
              user_id,
              username,
              avatar_url: avatar_url || "",
              status: "pending",
            };
            hotspot.requests.push(request);
          }

          await redisPub.hSet(
            "norby:hotspots",
            roomId,
            JSON.stringify(hotspot),
          );
          await publishHotspotUpdate();

          await redisPub.publish(
            "norby:direct_notifications",
            JSON.stringify({
              target_user_id: hotspot.host_id,
              payload: {
                type: "join_request_received",
                roomId,
                username,
                request,
                hotspot,
              },
            }),
          );

          ws.send(
            JSON.stringify({
              type: "request_status",
              roomId,
              status: "pending",
            }),
          );
        } else {
          const hotspot = hotspotsLocal.get(roomId);
          if (!hotspot) return;

          if (hotspot.expires_at <= Date.now()) return;
          if (await blockedBetween(user_id, hotspot.host_id)) return;

          let request = hotspot.requests.find((r) => r.user_id === user_id);
          if (request) {
            // Re-requesting must never downgrade an existing membership.
            if (request.status !== "accepted") request.status = "pending";
          } else {
            request = {
              user_id,
              username,
              avatar_url: avatar_url || "",
              status: "pending",
            };
            hotspot.requests.push(request);
          }

          broadcastHotspotList(Array.from(hotspotsLocal.values()));

          const hostSocket = findLocalSocketByUserId(hotspot.host_id);
          if (hostSocket) {
            hostSocket.send(
              JSON.stringify({
                type: "join_request_received",
                roomId,
                username,
                request,
                hotspot,
              }),
            );
          }
          ws.send(
            JSON.stringify({
              type: "request_status",
              roomId,
              status: "pending",
            }),
          );
        }
      } else if (data.type === "respond_join") {
        const { roomId, guestId, status } = data;
        const responderInfo = clientsLocal.get(ws);
        if (!responderInfo) return;
        logEvent("join_responded", { roomId, guestId, status });

        if (useRedis && redisPub) {
          const rawHotspot = await redisPub.hGet("norby:hotspots", roomId);
          if (!rawHotspot) return;
          const hotspot: Hotspot = JSON.parse(rawHotspot);

          // BUG-12: Add host authorization check
          if (hotspot.host_id !== responderInfo.user_id) {
            logEvent("unauthorized_join_response_attempt", {
              roomId,
              host_id: hotspot.host_id,
              attempted_by: responderInfo.user_id,
            });
            return;
          }

          const request = hotspot.requests.find((r) => r.user_id === guestId);
          if (request) {
            request.status = status;
            await redisPub.hSet(
              "norby:hotspots",
              roomId,
              JSON.stringify(hotspot),
            );
            await publishHotspotUpdate();

            await redisPub.publish(
              "norby:direct_notifications",
              JSON.stringify({
                target_user_id: guestId,
                payload: {
                  type: "join_response",
                  roomId,
                  status,
                  hotspot,
                },
              }),
            );

            if (status === "accepted") {
              await redisPub.publish(
                "norby:direct_notifications",
                JSON.stringify({
                  target_user_id: guestId,
                  payload: {
                    type: "room_sync",
                    roomId,
                    hotspot,
                  },
                }),
              );
            }

            ws.send(JSON.stringify({ type: "room_sync", roomId, hotspot }));
          }
        } else {
          const hotspot = hotspotsLocal.get(roomId);
          if (!hotspot) return;

          // BUG-12: Add host authorization check for local fallback
          if (hotspot.host_id !== responderInfo.user_id) {
            logEvent("unauthorized_join_response_attempt_local", {
              roomId,
              host_id: hotspot.host_id,
              attempted_by: responderInfo.user_id,
            });
            return;
          }

          const request = hotspot.requests.find((r) => r.user_id === guestId);
          if (request) {
            request.status = status;
            broadcastHotspotList(Array.from(hotspotsLocal.values()));

            const guestSocket = findLocalSocketByUserId(guestId);
            if (guestSocket) {
              guestSocket.send(
                JSON.stringify({
                  type: "join_response",
                  roomId,
                  status,
                  hotspot,
                }),
              );
              if (status === "accepted") {
                guestSocket.send(
                  JSON.stringify({ type: "room_sync", roomId, hotspot }),
                );
              }
            }
            ws.send(JSON.stringify({ type: "room_sync", roomId, hotspot }));
          }
        }
      } else if (data.type === "send_message") {
        const { roomId, text, sender_id, sender_username, sender_avatar } =
          data;
        const sanitizedText = sanitizeInput(text);
        logEvent("message_sent", { roomId, sender_id, sender_username });

        if (useRedis && redisPub) {
          const rawHotspot = await redisPub.hGet("norby:hotspots", roomId);
          if (!rawHotspot) return;
          const hotspot: Hotspot = JSON.parse(rawHotspot);
          if (hotspot.expires_at <= Date.now()) return;

          const member = hotspot.requests.find(
            (r) => r.user_id === sender_id && r.status === "accepted",
          );
          const isHost = hotspot.host_id === sender_id;

          if (member || isHost) {
            const newMessage: Message = {
              id: `msg_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
              sender_id,
              sender_username,
              sender_avatar: sender_avatar || "",
              text: sanitizedText,
              timestamp: Date.now(),
            };

            hotspot.messages.push(newMessage);
            if (hotspot.messages.length > 100) {
              hotspot.messages = hotspot.messages.slice(-100);
            }
            await redisPub.hSet(
              "norby:hotspots",
              roomId,
              JSON.stringify(hotspot),
            );

            await redisPub.publish(
              "norby:chat_messages",
              JSON.stringify({
                roomId,
                message: newMessage,
                members: hotspot.requests
                  .filter((r) => r.status === "accepted")
                  .map((r) => r.user_id),
                host_id: hotspot.host_id,
              }),
            );
          }
        } else {
          const hotspot = hotspotsLocal.get(roomId);
          if (!hotspot) return;
          if (hotspot.expires_at <= Date.now()) return;

          const member = hotspot.requests.find(
            (r) => r.user_id === sender_id && r.status === "accepted",
          );
          const isHost = hotspot.host_id === sender_id;

          if (member || isHost) {
            const newMessage: Message = {
              id: `msg_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
              sender_id,
              sender_username,
              sender_avatar: sender_avatar || "",
              text: sanitizedText,
              timestamp: Date.now(),
            };

            hotspot.messages.push(newMessage);
            if (hotspot.messages.length > 100) {
              hotspot.messages = hotspot.messages.slice(-100);
            }

            const recipientIds = hotspot.requests
              .filter((r) => r.status === "accepted")
              .map((r) => r.user_id);
            if (!recipientIds.includes(hotspot.host_id)) {
              recipientIds.push(hotspot.host_id);
            }

            recipientIds.forEach((uid) => {
              const clientSocket = findLocalSocketByUserId(uid);
              if (clientSocket) {
                clientSocket.send(
                  JSON.stringify({
                    type: "new_message",
                    roomId,
                    message: newMessage,
                  }),
                );
              }
            });
          }
        }
      } else if (data.type === "leave_hotspot") {
        const { roomId, user_id } = data;
        logEvent("hotspot_left", { roomId, user_id });

        if (useRedis && redisPub) {
          const rawHotspot = await redisPub.hGet("norby:hotspots", roomId);
          if (!rawHotspot) return;
          const hotspot: Hotspot = JSON.parse(rawHotspot);

          if (hotspot.host_id === user_id) {
            await redisPub.hDel("norby:hotspots", roomId);
            await redisPub.zRem("norby:hotspot_locations", roomId);
            await redisPub.zRem("norby:hotspot_expirations", roomId);
            await publishHotspotUpdate();
          } else {
            hotspot.requests = hotspot.requests.filter(
              (r) => r.user_id !== user_id,
            );
            await redisPub.hSet(
              "norby:hotspots",
              roomId,
              JSON.stringify(hotspot),
            );
            await publishHotspotUpdate();

            await redisPub.publish(
              "norby:chat_messages",
              JSON.stringify({
                roomId,
                rosterUpdateOnly: true,
                hotspot,
              }),
            );
          }
        } else {
          const hotspot = hotspotsLocal.get(roomId);
          if (!hotspot) return;

          if (hotspot.host_id === user_id) {
            hotspotsLocal.delete(roomId);
            broadcastHotspotList(Array.from(hotspotsLocal.values()));
          } else {
            hotspot.requests = hotspot.requests.filter(
              (r) => r.user_id !== user_id,
            );
            broadcastHotspotList(Array.from(hotspotsLocal.values()));

            const localUids = hotspot.requests
              .filter((r) => r.status === "accepted")
              .map((r) => r.user_id);
            localUids.push(hotspot.host_id);
            localUids.forEach((uid) => {
              const cs = findLocalSocketByUserId(uid);
              if (cs)
                cs.send(JSON.stringify({ type: "room_sync", roomId, hotspot }));
            });
          }
        }
      } else if (data.type === "send_wave") {
        const { target_user_id, sender_id, sender_username } = data;

        // Validate target user existence and block state before delivering.
        const exists = await userExists(target_user_id);
        if (!exists || (await blockedBetween(sender_id, target_user_id))) {
          logEvent("wave_rejected_target_missing", {
            target_user_id,
            sender_id,
          });
          ws.send(
            JSON.stringify({
              type: "error",
              message: "Target user is offline or does not exist.",
            }),
          );
          return;
        }

        logEvent("wave_sent", { target_user_id, sender_id, sender_username });
        console.log(
          `[socket_server] Wave sent from @${sender_username} (${sender_id}) targeting: ${target_user_id}`,
        );

        if (useRedis && redisPub) {
          console.log(
            `[socket_server] Publishing wave to Redis for: ${target_user_id}`,
          );
          await redisPub.publish(
            "norby:direct_notifications",
            JSON.stringify({
              target_user_id,
              payload: {
                type: "wave_received",
                sender_id,
                sender_username,
              },
            }),
          );
        } else {
          const targetSocket = findLocalSocketByUserId(target_user_id);
          if (targetSocket) {
            console.log(
              `[socket_server] Wave forwarded to active socket for target user ID: ${target_user_id}`,
            );
            targetSocket.send(
              JSON.stringify({
                type: "wave_received",
                sender_id,
                sender_username,
              }),
            );
          } else {
            console.warn(
              `[socket_server] Wave target socket NOT found for user ID: ${target_user_id}`,
            );
          }
        }
      } else if (data.type === "send_chat_request") {
        const { target_user_id } = data;
        const senderInfo = clientsLocal.get(ws);
        if (!senderInfo) return;

        // Validate target user existence and block state before delivering.
        const exists = await userExists(target_user_id);
        if (
          !exists ||
          (await blockedBetween(senderInfo.user_id, target_user_id))
        ) {
          logEvent("chat_request_rejected_target_missing", {
            target_user_id,
            sender_id: senderInfo.user_id,
          });
          ws.send(
            JSON.stringify({
              type: "error",
              message: "Target user is offline or does not exist.",
            }),
          );
          return;
        }

        const reqKey = `${senderInfo.user_id}:${target_user_id}`;

        // Prevent duplicate pending chat requests (anti-spam)
        let existingRequest: ChatRequest | null = null;
        if (useRedis && redisPub) {
          const raw = await redisPub.zRange(
            `norby:chat_reqs:${senderInfo.user_id}`,
            0,
            -1,
          );
          const parsed = raw.map((r) => JSON.parse(r) as ChatRequest);
          existingRequest =
            parsed.find((r) => `${r.sender_id}:${r.target_id}` === reqKey) ||
            null;
        } else {
          existingRequest = chatRequestsLocal.get(reqKey) || null;
        }

        if (existingRequest && existingRequest.status === "pending") {
          logEvent("chat_request_spam_prevented", {
            sender_id: senderInfo.user_id,
            target_id: target_user_id,
          });
          ws.send(
            JSON.stringify({
              type: "error",
              message: "A pending chat request already exists.",
            }),
          );
          return;
        }

        const newRequest: ChatRequest = {
          sender_id: senderInfo.user_id,
          sender_username: senderInfo.username,
          sender_avatar: senderInfo.avatar_url,
          target_id: target_user_id,
          status: "pending",
          timestamp: Date.now(),
        };

        logEvent("chat_request_sent", {
          sender_id: senderInfo.user_id,
          target_id: target_user_id,
        });

        if (useRedis && redisPub) {
          const payload = JSON.stringify(newRequest);
          await redisPub.zAdd(`norby:chat_reqs:${senderInfo.user_id}`, {
            score: newRequest.timestamp,
            value: payload,
          });
          await redisPub.zAdd(`norby:chat_reqs:${target_user_id}`, {
            score: newRequest.timestamp,
            value: payload,
          });
          await redisPub.publish(
            "norby:direct_notifications",
            JSON.stringify({
              target_user_id,
              payload: {
                type: "chat_request_received",
                request: newRequest,
              },
            }),
          );
        } else {
          chatRequestsLocal.set(reqKey, newRequest);
          const targetSocket = findLocalSocketByUserId(target_user_id);
          if (targetSocket) {
            targetSocket.send(
              JSON.stringify({
                type: "chat_request_received",
                request: newRequest,
              }),
            );
          }
        }

        await sendChatsSync(ws, senderInfo.user_id);
      } else if (data.type === "respond_chat_request") {
        const { sender_id, status } = data;
        const responderInfo = clientsLocal.get(ws);
        if (!responderInfo) return;

        const reqKey = `${sender_id}:${responderInfo.user_id}`;
        let request: ChatRequest | null = null;
        let oldPayload: string | null = null;

        if (useRedis && redisPub) {
          // Since we changed to ZSET, we fetch all from responder and find the specific one
          const raw = await redisPub.zRange(
            `norby:chat_reqs:${responderInfo.user_id}`,
            0,
            -1,
          );
          for (const r of raw) {
            const parsed = JSON.parse(r) as ChatRequest;
            if (`${parsed.sender_id}:${parsed.target_id}` === reqKey) {
              request = parsed;
              oldPayload = r;
              break;
            }
          }
        } else {
          request = chatRequestsLocal.get(reqKey) || null;
        }

        if (!request) return;

        request.status = status;
        logEvent("chat_request_responded", {
          sender_id,
          target_id: responderInfo.user_id,
          status,
        });

        if (useRedis && redisPub) {
          const payload = JSON.stringify(request);

          // Remove old versions from both sets before adding updated one to ensure score/value replaces old state
          if (oldPayload) {
            await redisPub.zRem(`norby:chat_reqs:${sender_id}`, oldPayload);
            await redisPub.zRem(
              `norby:chat_reqs:${responderInfo.user_id}`,
              oldPayload,
            );
          }

          await redisPub.zAdd(`norby:chat_reqs:${sender_id}`, {
            score: request.timestamp,
            value: payload,
          });
          await redisPub.zAdd(`norby:chat_reqs:${responderInfo.user_id}`, {
            score: request.timestamp,
            value: payload,
          });
          await redisPub.publish(
            "norby:direct_notifications",
            JSON.stringify({
              target_user_id: sender_id,
              payload: {
                type: "chat_request_responded",
                request,
              },
            }),
          );
          await redisPub.publish(
            "norby:direct_notifications",
            JSON.stringify({
              target_user_id: responderInfo.user_id,
              payload: {
                type: "chat_request_responded",
                request,
              },
            }),
          );
        } else {
          chatRequestsLocal.set(reqKey, request);
          const senderSocket = findLocalSocketByUserId(sender_id);
          if (senderSocket) {
            senderSocket.send(
              JSON.stringify({
                type: "chat_request_responded",
                request,
              }),
            );
          }
          ws.send(
            JSON.stringify({
              type: "chat_request_responded",
              request,
            }),
          );
        }

        await sendChatsSync(ws, responderInfo.user_id);
        const senderSocket = findLocalSocketByUserId(sender_id);
        if (senderSocket) {
          await sendChatsSync(senderSocket, sender_id);
        }
        await triggerChatsSync(sender_id);
        await triggerChatsSync(responderInfo.user_id);
      } else if (data.type === "send_direct_message") {
        const { recipient_id, text } = data;
        const senderInfo = clientsLocal.get(ws);
        if (!senderInfo) return;

        // Validate target user existence and block state before relaying.
        const exists = await userExists(recipient_id);
        if (
          !exists ||
          (await blockedBetween(senderInfo.user_id, recipient_id))
        ) {
          logEvent("direct_message_rejected_target_missing", {
            recipient_id,
            sender_id: senderInfo.user_id,
          });
          ws.send(
            JSON.stringify({
              type: "error",
              message: "Target user is offline or does not exist.",
            }),
          );
          return;
        }

        // Direct messages require an accepted chat request. This used to be
        // left to the clients, so any socket could DM any user id it knew.
        if (!(await connectionAccepted(senderInfo.user_id, recipient_id))) {
          logEvent("direct_message_rejected_not_connected", {
            sender_id: senderInfo.user_id,
            recipient_id,
          });
          ws.send(
            JSON.stringify({
              type: "error",
              message:
                "You need an accepted chat request before messaging this person.",
            }),
          );
          return;
        }

        const msgId = `dm_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        const directMsg: DirectMessage = {
          id: msgId,
          sender_id: senderInfo.user_id,
          sender_username: senderInfo.username,
          sender_avatar: senderInfo.avatar_url,
          recipient_id,
          text: sanitizeInput(text),
          timestamp: Date.now(),
        };

        const convoId = [senderInfo.user_id, recipient_id].sort().join(":");
        logEvent("direct_message_sent", {
          convoId,
          sender_id: senderInfo.user_id,
        });

        if (useRedis && redisPub) {
          await redisPub.zAdd(`norby:dm_history:${convoId}`, {
            score: directMsg.timestamp,
            value: JSON.stringify(directMsg),
          });
          await redisPub.expire(`norby:dm_history:${convoId}`, 24 * 60 * 60);

          await redisPub.publish(
            "norby:direct_notifications",
            JSON.stringify({
              target_user_id: recipient_id,
              payload: {
                type: "new_direct_message",
                message: directMsg,
              },
            }),
          );
        } else {
          const list = directMessagesLocal.get(convoId) || [];
          list.push(directMsg);
          directMessagesLocal.set(convoId, list);

          const recipientSocket = findLocalSocketByUserId(recipient_id);
          if (recipientSocket) {
            recipientSocket.send(
              JSON.stringify({
                type: "new_direct_message",
                message: directMsg,
              }),
            );
          }
        }

        ws.send(
          JSON.stringify({
            type: "new_direct_message",
            message: directMsg,
          }),
        );
      } else if (data.type === "direct_message_typing") {
        const { recipient_id, is_typing } = data;
        const senderInfo = clientsLocal.get(ws);
        if (!senderInfo) return;
        if (await blockedBetween(senderInfo.user_id, recipient_id)) return;
        if (!(await connectionAccepted(senderInfo.user_id, recipient_id))) return;

        if (useRedis && redisPub) {
          await redisPub.publish(
            "norby:direct_notifications",
            JSON.stringify({
              target_user_id: recipient_id,
              payload: {
                type: "direct_message_typing",
                sender_id: senderInfo.user_id,
                is_typing,
              },
            }),
          );
        } else {
          const recipientSocket = findLocalSocketByUserId(recipient_id);
          if (recipientSocket) {
            recipientSocket.send(
              JSON.stringify({
                type: "direct_message_typing",
                sender_id: senderInfo.user_id,
                is_typing,
              }),
            );
          }
        }
      } else if (data.type === "report_user") {
        const report: UserReport = {
          id: `rep_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
          reporter_id: authUser.sub,
          target_id: data.target_user_id,
          reason: data.reason,
          note: sanitizeInput(data.note || ""),
          created_at: Date.now(),
        };

        reportsLocal.push(report);
        if (reportsLocal.length > 2000) reportsLocal.shift();

        logEvent("report_received", {
          report_id: report.id,
          reporter_id: report.reporter_id,
          target_id: report.target_id,
          reason: report.reason,
        });

        if (useRedis && redisPub) {
          try {
            await redisPub.rPush("norby:reports", JSON.stringify(report));
          } catch (e: any) {
            logEvent("report_persist_failed", { error: e.message });
          }
        }

        ws.send(
          JSON.stringify({ type: "report_received", reportId: report.id }),
        );
      } else if (data.type === "request_chats") {
        const userId = clientsLocal.get(ws)?.user_id;
        if (userId) {
          await sendChatsSync(ws, userId);
        }
      } else if (
        data.type === "rtc_offer" ||
        data.type === "rtc_answer" ||
        data.type === "rtc_ice_candidate" ||
        data.type === "call_request" ||
        data.type === "call_response" ||
        data.type === "call_end"
      ) {
        const { target_user_id } = data;
        const senderInfo = clientsLocal.get(ws);

        // Validate target user existence and block state before signaling.
        //
        // Stamp the verified sender identity so the receiver always knows which
        // peer connection the message belongs to (call_end previously arrived
        // without sender_id, leaving the old RTCPeerConnection open).
        const relayed: Record<string, unknown> = { ...data };
        if (senderInfo?.user_id) relayed.sender_id = senderInfo.user_id;

        // BUG-20: Validate target user existence
        const exists = await userExists(target_user_id);
        if (
          !exists ||
          (senderInfo && (await blockedBetween(senderInfo.user_id, target_user_id)))
        ) {
          logEvent("rtc_signal_rejected_target_missing", {
            type: data.type,
            target_user_id,
            sender_id: senderInfo?.user_id,
          });
          ws.send(
            JSON.stringify({
              type: "error",
              message: "Target user is offline or does not exist.",
            }),
          );
          return;
        }

        console.log(
          `[socket_server] Signaling message type: ${data.type} targeting user ID: ${target_user_id}`,
        );
        if (useRedis && redisPub) {
          console.log(
            `[socket_server] Publishing to Redis for target user ID: ${target_user_id}`,
          );
          await redisPub.publish(
            "norby:direct_notifications",
            JSON.stringify({
              target_user_id,
              payload: relayed,
            }),
          );
        } else {
          const targetSocket = findLocalSocketByUserId(target_user_id);
          if (targetSocket) {
            console.log(
              `[socket_server] Found local socket for target user ID: ${target_user_id}, sending message.`,
            );
            targetSocket.send(JSON.stringify(relayed));
          } else {
            const activeUserIds = Array.from(clientsLocal.values()).map(
              (info) => info.user_id,
            );
            console.warn(
              `[socket_server] Target socket NOT found for user ID: ${target_user_id}. Active users:`,
              activeUserIds,
            );
          }
        }
      }
    } catch (e: any) {
      logEvent("message_handle_exception", {
        error: e.message,
        stack: e.stack,
      });
    }
  });

  ws.on("close", async () => {
    rateLimits.delete(ws);
    lastSyncTime.delete(ws);
    const info = clientsLocal.get(ws);
    if (info) {
      logEvent("client_disconnected_scheduled", {
        user_id: info.user_id,
        username: info.username,
        socket_id: ws.socketId,
      });
      clientsLocal.delete(ws);
      lastBroadcastTime.delete(info.user_id);

      // Schedule session cleanup after a grace period of 15 seconds.
      // This prevents blinking off-and-on when reloading the page or recovering from brief network drops.
      setTimeout(async () => {
        // Only clean up session if no other active local sockets for this user ID remain open.
        let hasOtherLocal = false;
        for (const [otherWs, otherInfo] of clientsLocal.entries()) {
          if (
            otherInfo.user_id === info.user_id &&
            otherWs.readyState === WebSocket.OPEN
          ) {
            hasOtherLocal = true;
            break;
          }
        }

        if (useRedis && redisPub) {
          try {
            const activeSocketId = await redisPub.get(
              `norby:user_session:${info.user_id}`,
            );
            // Delete session from Redis only if this socket is the one currently stored in Redis (no newer reconnection overtook it)
            // and no other local socket is active.
            if (
              !hasOtherLocal &&
              (!activeSocketId || activeSocketId === ws.socketId)
            ) {
              await redisPub.hDel("norby:active_users", info.user_id);
              await redisPub.zRem("norby:user_locations", info.user_id);
              await redisPub.del(`norby:user_session:${info.user_id}`);
              await redisPub.publish(
                "norby:location_updates",
                JSON.stringify({
                  type: "user_disconnected",
                  user_id: info.user_id,
                }),
              );
              logEvent("client_session_deleted", {
                user_id: info.user_id,
                socket_id: ws.socketId,
              });
            } else {
              logEvent("client_session_retained", {
                user_id: info.user_id,
                socket_id: ws.socketId,
                active_socket_id: activeSocketId,
                has_other_local: hasOtherLocal,
              });
            }
          } catch (e: any) {
            logEvent("redis_cleanup_exception", { error: e.message });
          }
        } else {
          if (!hasOtherLocal) {
            broadcastLocal({
              type: "user_disconnected",
              user_id: info.user_id,
            });
            logEvent("local_client_session_deleted", {
              user_id: info.user_id,
              socket_id: ws.socketId,
            });
          } else {
            logEvent("local_client_session_retained", {
              user_id: info.user_id,
              socket_id: ws.socketId,
            });
          }
        }
      }, 15000); // 15 seconds grace period
    }
  });
});

// ── Redis Connection Initialization ──────────────────────────────────────────
async function initRedis() {
  if (!REDIS_URL) {
    logEvent("redis_skipped", {
      reason: "No REDIS_URL provided. Operating in single-instance mode.",
    });
    return;
  }

  try {
    logEvent("redis_connecting", { url: REDIS_URL });
    redisPub = createClient({ url: REDIS_URL });
    redisSub = createClient({ url: REDIS_URL });

    redisPub.on("error", (err) =>
      logEvent("redis_pub_error", { error: err.message }),
    );
    redisSub.on("error", (err) =>
      logEvent("redis_sub_error", { error: err.message }),
    );

    await redisPub.connect();
    await redisSub.connect();

    useRedis = true;
    logEvent("redis_connected");

    await redisSub.subscribe("norby:location_updates", (message) => {
      try {
        const payload = JSON.parse(message);
        if (payload.type === "location_update") {
          broadcastLocationUpdate(payload.data);
        } else {
          broadcastLocal(payload);
        }
      } catch (err: any) {
        logEvent("redis_subscriber_error", {
          channel: "norby:location_updates",
          error: err.message,
        });
      }
    });

    await redisSub.subscribe("norby:hotspots_updates", (message) => {
      try {
        const payload = JSON.parse(message);
        if (payload.type === "hotspots_list" && Array.isArray(payload.hotspots)) {
          broadcastHotspotList(payload.hotspots);
        }
      } catch (err: any) {
        logEvent("redis_subscriber_error", {
          channel: "norby:hotspots_updates",
          error: err.message,
        });
      }
    });

    await redisSub.subscribe("norby:chat_messages", (message) => {
      try {
        const payload = JSON.parse(message);
        if (payload.rosterUpdateOnly) {
          const recipientIds = payload.hotspot.requests
            .filter((r: any) => r.status === "accepted")
            .map((r: any) => r.user_id);
          recipientIds.push(payload.hotspot.host_id);

          recipientIds.forEach((uid: string) => {
            const localSocket = findLocalSocketByUserId(uid);
            if (localSocket) {
              localSocket.send(
                JSON.stringify({
                  type: "room_sync",
                  roomId: payload.roomId,
                  hotspot: payload.hotspot,
                }),
              );
            }
          });
        } else {
          const recipientIds: string[] = payload.members;
          if (!recipientIds.includes(payload.host_id)) {
            recipientIds.push(payload.host_id);
          }

          recipientIds.forEach((uid) => {
            const localSocket = findLocalSocketByUserId(uid);
            if (localSocket) {
              localSocket.send(
                JSON.stringify({
                  type: "new_message",
                  roomId: payload.roomId,
                  message: payload.message,
                }),
              );
            }
          });
        }
      } catch (err: any) {
        logEvent("redis_subscriber_error", {
          channel: "norby:chat_messages",
          error: err.message,
        });
      }
    });

    await redisSub.subscribe("norby:direct_notifications", (message) => {
      try {
        const { target_user_id, payload } = JSON.parse(message);
        const localSocket = findLocalSocketByUserId(target_user_id);
        if (localSocket) {
          if (payload.type === "chats_sync_needed") {
            sendChatsSync(localSocket, target_user_id);
          } else {
            localSocket.send(JSON.stringify(payload));
          }
        }
      } catch (err: any) {
        logEvent("redis_subscriber_error", {
          channel: "norby:direct_notifications",
          error: err.message,
        });
      }
    });

    // Background Redis Sweeper: cleans zombie coordinates & profiles once every 60s
    setInterval(async () => {
      try {
        if (!useRedis || !redisPub) return;
        const allUserIds = await redisPub.zRange("norby:user_locations", 0, -1);
        if (allUserIds && allUserIds.length > 0) {
          const now = Date.now();
          const pipeline = redisPub.multi();

          const rawUsers = await redisPub.hmGet(
            "norby:active_users",
            allUserIds,
          );

          allUserIds.forEach((uid, idx) => {
            const raw = rawUsers[idx];
            let isZombie = true;
            if (raw) {
              try {
                const u = JSON.parse(raw);
                if (now - (u.last_seen || 0) <= 45000) {
                  isZombie = false;
                }
              } catch (e) {}
            }

            if (isZombie) {
              pipeline.zRem("norby:user_locations", uid);
              pipeline.hDel("norby:active_users", uid);
              pipeline.del(`norby:user_session:${uid}`);
              pipeline.publish(
                "norby:location_updates",
                JSON.stringify({
                  type: "user_disconnected",
                  user_id: uid,
                }),
              );
            }
          });

          await pipeline.exec();
        }
      } catch (e: any) {
        logEvent("background_redis_cleanup_failed", { error: e.message });
      }
    }, 30000);
  } catch (err: any) {
    logEvent("redis_init_failed", { error: err.message });
    useRedis = false;
    redisPub = null;
    redisSub = null;
  }
}

// Heartbeat check every 20 seconds to clean up dead connections faster
setInterval(() => {
  wss.clients.forEach((ws: any) => {
    if (ws.isAlive === false) {
      logEvent("terminating_dead_client");
      ws.terminate();
      return;
    }
    ws.isAlive = false;
    ws.ping();
  });
}, 20000);

// ── Graceful Shutdown Handler ────────────────────────────────────────────────
const shutdown = async () => {
  logEvent("server_shutdown_triggered");

  // Gracefully drain connections
  const drainMessage = JSON.stringify({
    type: "server_draining",
    message: "Server is restarting, please reconnect",
  });

  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(drainMessage);
      client.close(1012, "Service Restart"); // 1012 is standard for "Service Restart"
    }
  });

  wss.close(() => {
    logEvent("ws_server_closed");
  });

  server.close(() => {
    logEvent("http_server_closed");
  });

  if (redisPub) {
    await redisPub.quit();
    logEvent("redis_pub_connection_closed");
  }
  if (redisSub) {
    await redisSub.quit();
    logEvent("redis_sub_connection_closed");
  }

  logEvent("server_shutdown_complete");
  process.exit(0);
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

export let activeServer: any = null;

export async function startServer(port = PORT) {
  try {
    await initRedis();
    return new Promise<void>((resolve, reject) => {
      activeServer = server.listen(port, () => {
        logEvent("server_running", {
          port,
          environment: process.env.NODE_ENV || "development",
          redis_enabled: useRedis,
        });
        resolve();
      });
      activeServer.on("error", (err: any) => {
        logEvent("server_error", { error: err.message, code: err.code });
        reject(err);
      });
    });
  } catch (err: any) {
    logEvent("redis_init_failed", { error: err.message, stack: err.stack });
    console.error("Failed to initialize Redis. Starting in fallback mode...");
    return new Promise<void>((resolve, reject) => {
      activeServer = server.listen(port, () => {
        logEvent("server_running_fallback", {
          port,
          redis_enabled: false,
        });
        resolve();
      });
      activeServer.on("error", (err: any) => {
        reject(err);
      });
    });
  }
}

export async function stopServer() {
  if (activeServer) {
    await new Promise<void>((resolve) => activeServer.close(() => resolve()));
    activeServer = null;
  }
  if (redisPub) {
    try {
      await redisPub.quit();
    } catch (e) {}
  }
  if (redisSub) {
    try {
      await redisSub.quit();
    } catch (e) {}
  }
}

// Auto-start only when run directly (not during vitest testing)
if (!process.env.VITEST) {
  startServer().catch((err) => {
    console.error("Failed to start socket server:", err);
    process.exit(1);
  });
}
