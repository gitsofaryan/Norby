"use client";

import { useState, useEffect, useRef } from "react";
import { backoffDelay, shouldRetryAfterAuthFailure } from "@/lib/socket-reconnect";
import { getPuterSessionToken, refreshPuterSession } from "@/lib/puter";

/** How long a socket may stay open without the server accepting its ticket. */
const SOCKET_AUTH_TIMEOUT_MS = 10_000;

interface UseSocketProps {
  userId: string;
  handle: string;
  vibeEmoji: string;
  avatarUrl: string;
  location: { lat: number; lng: number } | null;
  profile: any;
  localBlocks: string[];
  isBroadcastingAudio?: boolean;
  onSync: (data: any) => void;
  onLocationUpdate: (data: any) => void;
  onHotspotsList: (data: any) => void;
  onHotspotCreated: (data: any) => void;
  onJoinRequestReceived: (data: any) => void;
  onJoinResponse: (data: any) => void;
  onRoomSync: (data: any) => void;
  onNewMessage: (data: any) => void;
  onWaveReceived: (data: any) => void;
  onUserDisconnected: (data: any) => void;
  onChatRequestReceived?: (data: any) => void;
  onChatRequestResponded?: (data: any) => void;
  onNewDirectMessage?: (data: any) => void;
  onDMHistory?: (data: any) => void;
  onTypingIndicator?: (data: any) => void;
  onChatsList?: (data: any) => void;
  onRtcOffer?: (data: any) => void;
  onRtcAnswer?: (data: any) => void;
  onRtcIceCandidate?: (data: any) => void;
  onCallRequest?: (data: any) => void;
  onCallResponse?: (data: any) => void;
  onCallEnd?: (data: any) => void;
}

export function useSocket({
  userId,
  handle,
  vibeEmoji,
  avatarUrl,
  location,
  profile,
  localBlocks,
  isBroadcastingAudio,
  onSync,
  onLocationUpdate,
  onHotspotsList,
  onHotspotCreated,
  onJoinRequestReceived,
  onJoinResponse,
  onRoomSync,
  onNewMessage,
  onWaveReceived,
  onUserDisconnected,
  onChatRequestReceived,
  onChatRequestResponded,
  onNewDirectMessage,
  onDMHistory,
  onTypingIndicator,
  onChatsList,
  onRtcOffer,
  onRtcAnswer,
  onRtcIceCandidate,
  onCallRequest,
  onCallResponse,
  onCallEnd,
}: UseSocketProps) {
  const [socketReady, setSocketReady] = useState(false);
  const [connectionState, setConnectionState] = useState<
    "connecting" | "connected" | "disconnected" | "reconnecting"
  >("disconnected");
  const [offlineMessages, setOfflineMessagesState] = useState<any[]>([]);
  const socketRef = useRef<WebSocket | null>(null);
  const offlineMessagesRef = useRef<any[]>([]);
  const outgoingQueueRef = useRef<any[]>([]);
  const lastSentTimeRef = useRef<number>(0);
  const [connectionFailed, setConnectionFailed] = useState(false);

  // Store all callbacks in a ref to avoid closure issues during WebSocket reconnection cycles
  const callbacksRef = useRef({
    onSync,
    onLocationUpdate,
    onHotspotsList,
    onHotspotCreated,
    onJoinRequestReceived,
    onJoinResponse,
    onRoomSync,
    onNewMessage,
    onWaveReceived,
    onUserDisconnected,
    onChatRequestReceived,
    onChatRequestResponded,
    onNewDirectMessage,
    onDMHistory,
    onTypingIndicator,
    onChatsList,
    onRtcOffer,
    onRtcAnswer,
    onRtcIceCandidate,
    onCallRequest,
    onCallResponse,
    onCallEnd,
  });

  useEffect(() => {
    callbacksRef.current = {
      onSync,
      onLocationUpdate,
      onHotspotsList,
      onHotspotCreated,
      onJoinRequestReceived,
      onJoinResponse,
      onRoomSync,
      onNewMessage,
      onWaveReceived,
      onUserDisconnected,
      onChatRequestReceived,
      onChatRequestResponded,
      onNewDirectMessage,
      onDMHistory,
      onTypingIndicator,
      onChatsList,
      onRtcOffer,
      onRtcAnswer,
      onRtcIceCandidate,
      onCallRequest,
      onCallResponse,
      onCallEnd,
    };
  });

  const latestValuesRef = useRef({
    userId,
    handle,
    vibeEmoji,
    avatarUrl,
    location,
    profile,
    localBlocks,
    isBroadcastingAudio,
  });

  useEffect(() => {
    latestValuesRef.current = {
      userId,
      handle,
      vibeEmoji,
      avatarUrl,
      location,
      profile,
      localBlocks,
      isBroadcastingAudio,
    };
  });

  /**
   * Live-position cadence: a moving user is republished roughly once a second
   * (2m of movement is enough), an idle one every 10s just to stay fresh.
   */
  const LOCATION_MIN_INTERVAL_MS = 900;
  const LOCATION_MOVE_THRESHOLD_M = 2;
  const LOCATION_IDLE_INTERVAL_MS = 10_000;

  // Track whether profile data has changed since last full send
  const profileDirtyRef = useRef(true); // Start dirty to force full initial send
  const lastSentLocationRef = useRef<{ lat: number; lng: number } | null>(null);

  const sendLocationUpdate = (forceFull = false) => {
    const ws = socketRef.current;
    const vals = latestValuesRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !vals.location) return;

    const now = Date.now();
    const lastSentLoc = lastSentLocationRef.current;
    const timeSinceLastUpdate = now - (lastSentTimeRef.current || 0);
    let movedSignificantly = true;

    if (lastSentLoc) {
      // rough distance calculation (simplistic pythagorean on lat/lng)
      const dLat = (vals.location.lat - lastSentLoc.lat) * 111000; // ~meters
      const dLng =
        (vals.location.lng - lastSentLoc.lng) *
        111000 *
        Math.cos(vals.location.lat * (Math.PI / 180));
      const distance = Math.sqrt(dLat * dLat + dLng * dLng);
      movedSignificantly = distance > LOCATION_MOVE_THRESHOLD_M;
    }

    // Hard floor keeps a jittery GPS fix from flooding the socket; above it,
    // any real movement is pushed immediately (the server relays it on its own
    // 500ms budget), while a stationary user heartbeats every 10s.
    if (!forceFull && !profileDirtyRef.current) {
      if (timeSinceLastUpdate < LOCATION_MIN_INTERVAL_MS) return;
      if (!movedSignificantly && timeSinceLastUpdate < LOCATION_IDLE_INTERVAL_MS) {
        return;
      }
    }

    lastSentTimeRef.current = now;

    // Send full payload only when profile data is dirty or forced
    if (profileDirtyRef.current || forceFull) {
      profileDirtyRef.current = false;
      lastSentLocationRef.current = {
        lat: vals.location.lat,
        lng: vals.location.lng,
      };
      // Values are clamped to the server's schema limits: a single oversized
      // field makes the server reject the whole update, which leaves this user
      // unregistered and invisible on everyone else's map.
      const strings = (list: unknown, max: number) =>
        Array.isArray(list)
          ? list
              .filter((v): v is string => typeof v === "string")
              .map((v) => v.slice(0, 50))
              .slice(0, max)
          : [];
      const range = (value: unknown) =>
        typeof value === "number" && Number.isFinite(value)
          ? Math.max(10, Math.min(50, value))
          : 15;
      const age = vals.profile?.age;
      ws.send(
        JSON.stringify({
          type: "location_update",
          user_id: vals.userId,
          username: vals.handle,
          vibeEmoji: vals.vibeEmoji,
          avatar_url: vals.avatarUrl,
          lat: vals.location.lat,
          lng: vals.location.lng,
          bio: String(vals.profile?.bio || "").slice(0, 200),
          projectDescription: String(
            vals.profile?.projectDescription || "",
          ).slice(0, 200),
          openTo: strings(vals.profile?.openTo, 9),
          selectedTags: strings(vals.profile?.selectedTags, 6),
          gender: String(vals.profile?.gender || ""),
          age: typeof age === "number" || typeof age === "string" ? age : "",
          blockedUsers: [
            ...(vals.profile?.blockedUsers || []),
            ...vals.localBlocks,
          ].filter((v) => typeof v === "string"),
          radarRange: range(vals.profile?.radarRange),
          hotspotRange: range(vals.profile?.hotspotRange),
          is_broadcasting_audio: !!vals.isBroadcastingAudio,
          isGhostMode: !!vals.profile?.isGhostMode,
        }),
      );
    } else {
      // Lightweight ping — just location coordinates
      lastSentLocationRef.current = {
        lat: vals.location.lat,
        lng: vals.location.lng,
      };
      ws.send(
        JSON.stringify({
          type: "location_update",
          user_id: vals.userId,
          username: vals.handle,
          avatar_url: vals.avatarUrl,
          vibeEmoji: vals.vibeEmoji,
          lat: vals.location.lat,
          lng: vals.location.lng,
          is_broadcasting_audio: !!vals.isBroadcastingAudio,
          isGhostMode: !!vals.profile?.isGhostMode,
        }),
      );
    }
  };

  // Send a helper to set offline messages
  const setOfflineMessages = (msgs: any[]) => {
    offlineMessagesRef.current = msgs;
    setOfflineMessagesState(msgs);
  };

  // Connect and reconnect management
  useEffect(() => {
    // Wait for both a location and a resolved identity; connecting with a
    // placeholder id and then reconnecting under the real one leaves a ghost
    // session behind and races the real registration.
    if (!location || !userId) return;

    let mounted = true;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let authTimer: ReturnType<typeof setTimeout> | null = null;
    let retryCount = 0;
    let authFailures = 0;
    let stopped = false;
    let closedByAuth = false;

    const resolveSocketUrl = (): string => {
      const configured = process.env.NEXT_PUBLIC_WS_URL;
      if (configured) return configured;

      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      if (
        window.location.hostname === "localhost" ||
        window.location.hostname === "127.0.0.1"
      ) {
        return `ws://localhost:3001`;
      }

      // Auto-map dev server port 3000 to socket server port 3001 when accessed on LAN IP
      const host = window.location.host;
      const portIndex = host.indexOf(":");
      if (portIndex !== -1) {
        return `${proto}//${host.substring(0, portIndex)}:3001`;
      }
      return `${proto}//${host}`;
    };
    const wsUrl = resolveSocketUrl();
    /**
     * Asks our own origin for a fresh, single-use ticket, presenting the Puter
     * session when there is one. The server derives the identity from that
     * session, so the ticket always names the person this browser is signed in
     * as. A 401/403 means the session is the problem, not the network.
     */
    async function requestTicket(): Promise<string | null> {
      const token = getPuterSessionToken();
      const response = await fetch("/api/ws-ticket", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          userId: latestValuesRef.current.userId,
          username: latestValuesRef.current.handle,
        }),
      });
      if (response.status === 401 || response.status === 403) return null;
      if (!response.ok) {
        throw new Error(`Ticket request failed: ${response.status}`);
      }
      const data = await response.json();
      return typeof data?.ticket === "string" ? data.ticket : null;
    }

    /**
     * The socket is only usable after `auth_ok`, so registration and every
     * queued message wait for it. Sending first just earns "Authentication
     * required" errors and a second registration.
     */
    function flushAfterAuth(socket: WebSocket) {
      profileDirtyRef.current = true;
      sendLocationUpdate(true);
      socket.send(
        JSON.stringify({ type: "request_chats", user_id: userId }),
      );

      if (outgoingQueueRef.current.length > 0) {
        console.log(
          `[norby] Socket opened. Flushing ${outgoingQueueRef.current.length} queued outgoing messages...`,
        );
        outgoingQueueRef.current.forEach((data) => {
          if (
            data.type === "location_update" ||
            data.type === "request_chats" ||
            data.type === "request_sync"
          )
            return;
          socket.send(JSON.stringify(data));
        });
        outgoingQueueRef.current = [];
      }

      if (offlineMessagesRef.current.length > 0) {
        console.log(
          `[norby] Offline outbox has ${offlineMessagesRef.current.length} messages. Flushing...`,
        );
        offlineMessagesRef.current.forEach((item) => {
          socket.send(
            JSON.stringify({
              type: "send_message",
              roomId: item.roomId,
              text: item.msg.text,
              sender_id: item.msg.sender_id,
              sender_username: item.msg.sender_username,
              sender_avatar: item.msg.sender_avatar,
            }),
          );
        });
        setOfflineMessages([]);
      }
    }

    /**
     * Exponential backoff with jitter. Authentication failures get their own,
     * much smaller budget: a stale ticket is not fixed by waiting, so after
     * refreshing the session twice the client stops instead of looping.
     */
    function scheduleRetry(authFailure: boolean) {
      if (!mounted || stopped) return;
      if (retryTimer) clearTimeout(retryTimer);

      if (authFailure) {
        authFailures += 1;
        if (!shouldRetryAfterAuthFailure(authFailures)) {
          stopped = true;
          setConnectionFailed(true);
          console.warn(
            "[norby] Socket authentication failed. Not reconnecting until the session changes.",
          );
          return;
        }
        console.warn(
          "[norby] Socket authentication failed. Refreshing the session, then retrying.",
        );
      }

      const delay = backoffDelay(retryCount);
      retryCount += 1;
      setConnectionState("reconnecting");
      console.log(
        `[norby] Socket reconnecting in ${delay}ms (attempt ${retryCount})`,
      );
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void connect();
      }, delay);
    }

    async function connect() {
      if (!mounted || stopped) return;
      // Never stack sockets: a second CONNECTING/OPEN socket would register the
      // same user twice and both would receive traffic.
      if (
        ws &&
        (ws.readyState === WebSocket.OPEN ||
          ws.readyState === WebSocket.CONNECTING)
      ) {
        return;
      }

      setConnectionState(retryCount > 0 ? "reconnecting" : "connecting");

      let ticket: string | null = null;
      try {
        ticket = await requestTicket();
      } catch (error) {
        console.error("[norby] Could not obtain a session ticket:", error);
      }

      if (!mounted || stopped) return;

      if (!ticket) {
        // Refresh the Puter session once and ask for a brand new ticket. A
        // socket is never opened with a ticket that was not issued.
        const refreshed = await refreshPuterSession();
        if (refreshed && mounted && !stopped) {
          try {
            ticket = await requestTicket();
          } catch (error) {
            console.error("[norby] Could not obtain a session ticket:", error);
          }
        }
      }

      if (!mounted || stopped) return;

      if (!ticket) {
        scheduleRetry(true);
        return;
      }

      console.log(
        `[norby] Connecting to WebSocket: ${wsUrl} (Retry count: ${retryCount})`,
      );
      const socket = new WebSocket(wsUrl);
      ws = socket;
      socketRef.current = socket;
      closedByAuth = false;
      let authenticated = false;

      socket.onopen = () => {
        if (!mounted) return;
        socket.send(JSON.stringify({ type: "auth", token: ticket }));
        authTimer = setTimeout(() => {
          authTimer = null;
          if (!mounted || authenticated) return;
          console.warn("[norby] Socket did not authenticate in time.");
          closedByAuth = true;
          socket.close(4001, "Auth timeout");
        }, SOCKET_AUTH_TIMEOUT_MS);
      };

      socket.onmessage = (ev) => {
        if (!mounted) return;
        try {
          const msg = JSON.parse(ev.data);

          switch (msg.type) {
            case "auth_ok":
              authenticated = true;
              if (authTimer) {
                clearTimeout(authTimer);
                authTimer = null;
              }
              authFailures = 0;
              retryCount = 0;
              setConnectionFailed(false);
              setConnectionState("connected");
              setSocketReady(true);
              flushAfterAuth(socket);
              break;
            case "auth_error":
              console.warn("[norby] Socket auth failed:", msg.message);
              setConnectionFailed(true);
              closedByAuth = true;
              socket.close();
              break;
            case "sync":
              callbacksRef.current.onSync(msg);
              break;
            case "location_update":
              callbacksRef.current.onLocationUpdate(msg);
              break;
            case "hotspots_list":
              callbacksRef.current.onHotspotsList(msg);
              break;
            case "hotspot_created":
              callbacksRef.current.onHotspotCreated(msg);
              break;
            case "join_request_received":
              callbacksRef.current.onJoinRequestReceived(msg);
              break;
            case "join_response":
              callbacksRef.current.onJoinResponse(msg);
              break;
            case "room_sync":
              callbacksRef.current.onRoomSync(msg);
              break;
            case "new_message":
              callbacksRef.current.onNewMessage(msg);
              break;
            case "wave_received":
              callbacksRef.current.onWaveReceived(msg);
              break;
            case "user_disconnected":
              callbacksRef.current.onUserDisconnected(msg);
              break;
            case "chat_request_received":
              callbacksRef.current.onChatRequestReceived?.(msg);
              break;
            case "chat_request_responded":
              callbacksRef.current.onChatRequestResponded?.(msg);
              break;
            case "new_direct_message":
              callbacksRef.current.onNewDirectMessage?.(msg);
              break;
            case "dm_history":
              callbacksRef.current.onDMHistory?.(msg);
              break;
            case "direct_message_typing":
              callbacksRef.current.onTypingIndicator?.(msg);
              break;
            case "chats_list":
              callbacksRef.current.onChatsList?.(msg);
              break;
            case "rtc_offer":
              callbacksRef.current.onRtcOffer?.(msg);
              break;
            case "rtc_answer":
              callbacksRef.current.onRtcAnswer?.(msg);
              break;
            case "rtc_ice_candidate":
              callbacksRef.current.onRtcIceCandidate?.(msg);
              break;
            case "call_request":
              callbacksRef.current.onCallRequest?.(msg);
              break;
            case "call_response":
              callbacksRef.current.onCallResponse?.(msg);
              break;
            case "call_end":
              callbacksRef.current.onCallEnd?.(msg);
              break;
            default:
              break;
          }
        } catch (e) {
          console.error("[norby] Msg parse error:", e);
        }
      };

      socket.onerror = () => {
        console.warn(`[norby] WebSocket connection error on URL: ${wsUrl}`);
      };

      socket.onclose = (event) => {
        if (authTimer) {
          clearTimeout(authTimer);
          authTimer = null;
        }
        if (socketRef.current === socket) socketRef.current = null;
        if (ws === socket) ws = null;
        if (!mounted) return;

        setSocketReady(false);
        setConnectionState("disconnected");

        // 1008: the server rejected the ticket; 4001: we closed an unauthenticated
        // socket ourselves. Neither is fixed by an ordinary reconnect.
        const authFailure =
          closedByAuth || event.code === 1008 || event.code === 4001;
        closedByAuth = false;
        scheduleRetry(authFailure);
      };
    }

    void connect();

    const handleUnload = () => {
      if (ws) ws.close();
    };
    window.addEventListener("beforeunload", handleUnload);

    return () => {
      mounted = false;
      window.removeEventListener("beforeunload", handleUnload);
      if (retryTimer) clearTimeout(retryTimer);
      if (authTimer) clearTimeout(authTimer);
      if (ws) ws.close();
    };
  }, [!!location, userId]);


  // Periodic location heartbeat and sync to keep session alive and handle server recycles
  useEffect(() => {
    if (!socketReady) return;
    const interval = setInterval(() => {
      sendLocationUpdate();
    }, 30000);
    return () => clearInterval(interval);
  }, [socketReady]);

  // Location-only sync (lightweight)
  useEffect(() => {
    sendLocationUpdate();
  }, [location?.lat, location?.lng, socketReady]);

  // Profile data changes mark dirty and trigger full send
  useEffect(() => {
    profileDirtyRef.current = true;
    sendLocationUpdate(true);
  }, [
    handle,
    vibeEmoji,
    avatarUrl,
    profile?.bio,
    profile?.projectDescription,
    profile?.openTo,
    profile?.selectedTags,
    profile?.gender,
    profile?.age,
    profile?.blockedUsers,
    localBlocks,
    profile?.radarRange,
    profile?.hotspotRange,
    profile?.isGhostMode,
    isBroadcastingAudio,
  ]);

  // Helper send methods
  const send = (data: any) => {
    const ws = socketRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
      return true;
    }
    // BUG-04: Queue outgoing messages during reconnection window
    console.log(
      `[norby] Socket not open. Queueing outgoing message of type: ${data?.type}`,
    );
    outgoingQueueRef.current.push(data);
    return false;
  };

  const requestSync = () => {
    return send({ type: "request_sync", user_id: userId });
  };

  const sendWave = (targetUserId: string) => {
    return send({
      type: "send_wave",
      target_user_id: targetUserId,
      sender_id: userId,
      sender_username: handle,
    });
  };

  const createHotspot = (
    title: string,
    customRange: number,
    osmPlace?: any,
    category?: string,
  ) => {
    if (!location) return false;
    return send({
      type: "create_hotspot",
      user_id: userId,
      username: handle,
      avatar_url: avatarUrl,
      vibeEmoji: vibeEmoji,
      title: title.trim(),
      category: category || "other",
      lat: location.lat,
      lng: location.lng,
      host_bio: profile?.bio || "",
      host_tags: profile?.selectedTags || [],
      host_gender: profile?.gender || "",
      host_age: profile?.age || undefined,
      hotspotRange: customRange,
      osm_place_id: osmPlace?.id,
      osm_place_name: osmPlace?.tags?.name,
    });
  };

  const requestJoin = (roomId: string) => {
    return send({
      type: "request_join",
      roomId,
      user_id: userId,
      username: handle,
      avatar_url: avatarUrl,
    });
  };

  const respondRequest = (
    roomId: string,
    guestId: string,
    status: "accepted" | "declined",
  ) => {
    return send({
      type: "respond_join",
      roomId,
      guestId,
      status,
    });
  };

  const leaveHotspot = (roomId: string) => {
    return send({
      type: "leave_hotspot",
      roomId,
      user_id: userId,
    });
  };

  const sendMessage = (
    roomId: string,
    text: string,
    onOptimisticAdd?: (msg: any) => void,
  ) => {
    const ws = socketRef.current;
    const isSocketConnected = ws && ws.readyState === WebSocket.OPEN;
    const trimmedText = text.trim();

    if (!isSocketConnected) {
      // Local optimistic message object
      const offlineMsg = {
        id: `msg_offline_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        sender_id: userId,
        sender_username: handle,
        sender_avatar: avatarUrl,
        text: trimmedText,
        timestamp: Date.now(),
        isOffline: true,
      };

      // Buffer inside Ref queue and update React state
      const queueItem = { roomId, msg: offlineMsg };
      const newOffline = [...offlineMessagesRef.current, queueItem];
      setOfflineMessages(newOffline);

      if (onOptimisticAdd) {
        onOptimisticAdd(offlineMsg);
      }
      return false;
    }

    ws.send(
      JSON.stringify({
        type: "send_message",
        roomId,
        text: trimmedText,
        sender_id: userId,
        sender_username: handle,
        sender_avatar: avatarUrl,
      }),
    );
    return true;
  };

  const sendChatRequest = (targetUserId: string) => {
    return send({
      type: "send_chat_request",
      target_user_id: targetUserId,
    });
  };

  const respondChatRequest = (
    senderId: string,
    status: "accepted" | "rejected",
  ) => {
    return send({
      type: "respond_chat_request",
      sender_id: senderId,
      status,
    });
  };

  const sendDirectMessage = (recipientId: string, text: string) => {
    return send({
      type: "send_direct_message",
      recipient_id: recipientId,
      text: text.trim(),
    });
  };

  const sendTypingState = (recipientId: string, isTyping: boolean) => {
    return send({
      type: "direct_message_typing",
      recipient_id: recipientId,
      is_typing: isTyping,
    });
  };

  const requestChats = () => {
    return send({
      type: "request_chats",
    });
  };

  const sendRtcOffer = (targetUserId: string, offer: any) => {
    return send({
      type: "rtc_offer",
      target_user_id: targetUserId,
      sender_id: userId,
      offer,
    });
  };

  const sendRtcAnswer = (targetUserId: string, answer: any) => {
    return send({
      type: "rtc_answer",
      target_user_id: targetUserId,
      sender_id: userId,
      answer,
    });
  };

  const sendRtcIceCandidate = (targetUserId: string, candidate: any) => {
    return send({
      type: "rtc_ice_candidate",
      target_user_id: targetUserId,
      sender_id: userId,
      candidate,
    });
  };

  const sendCallRequest = (targetUserId: string) => {
    return send({
      type: "call_request",
      target_user_id: targetUserId,
      caller_id: userId,
      caller_username: handle,
      caller_avatar: avatarUrl,
    });
  };

  const respondCallRequest = (
    targetUserId: string,
    responderId: string,
    status: "accepted" | "rejected",
  ) => {
    return send({
      type: "call_response",
      target_user_id: targetUserId,
      responder_id: responderId,
      status,
    });
  };

  const sendCallEnd = (targetUserId: string) => {
    return send({
      type: "call_end",
      target_user_id: targetUserId,
      sender_id: userId,
    });
  };

  const sendReport = (targetUserId: string, reason: string, note?: string) => {
    return send({
      type: "report_user",
      target_user_id: targetUserId,
      reason,
      note: note || "",
    });
  };

  return {
    socketReady,
    connectionState,
    offlineMessages,
    connectionFailed,
    requestSync,
    sendWave,
    createHotspot,
    requestJoin,
    respondRequest,
    leaveHotspot,
    sendMessage,
    sendChatRequest,
    respondChatRequest,
    sendDirectMessage,
    sendTypingState,
    requestChats,
    sendRtcOffer,
    sendRtcAnswer,
    sendRtcIceCandidate,
    sendCallRequest,
    respondCallRequest,
    sendCallEnd,
    sendReport,
  };
}
