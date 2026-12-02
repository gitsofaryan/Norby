// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSocket } from "../../src/hooks/useSocket";

/**
 * The map ripple is driven by `is_broadcasting_audio` arriving in
 * `location_update` frames, so ending a space has to emit a frame that says
 * `false`. This drives the real hook and inspects what it puts on the wire.
 */

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: any) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public url: string) {
    sockets.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  frames(): any[] {
    return this.sent
      .map((raw) => {
        try {
          return JSON.parse(raw);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }
}

let sockets: FakeWebSocket[] = [];

function noop() {}

function baseProps(isBroadcastingAudio: boolean) {
  return {
    userId: "u1",
    handle: "Arien",
    vibeEmoji: "☕",
    avatarUrl: "https://example.test/a.png",
    location: { lat: 19.076, lng: 72.8777 },
    profile: {},
    localBlocks: [],
    isBroadcastingAudio,
    onSync: noop,
    onLocationUpdate: noop,
    onHotspotsList: noop,
    onHotspotCreated: noop,
    onJoinRequestReceived: noop,
    onJoinResponse: noop,
    onRoomSync: noop,
    onNewMessage: noop,
    onWaveReceived: noop,
    onUserDisconnected: noop,
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  sockets = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ ticket: "test-ticket" }),
    })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function locationFrames(socket: FakeWebSocket) {
  return socket.frames().filter((frame) => frame.type === "location_update");
}

describe("location_update after a space ends", () => {
  it("emits is_broadcasting_audio: false so no speaking ripple survives on the map", async () => {
    const { rerender, unmount } = renderHook(
      ({ broadcasting }) => useSocket(baseProps(broadcasting)),
      { initialProps: { broadcasting: true } },
    );

    // The hook now asks for a ticket before it opens a socket.
    await flush();
    expect(sockets).toHaveLength(1);
    const socket = sockets[0];

    act(() => {
      socket.open();
    });
    await flush();

    // Registration only happens once the server accepts the ticket, so the
    // first location frame follows `auth_ok` rather than the raw open event.
    act(() => {
      socket.onmessage?.({
        data: JSON.stringify({ type: "auth_ok", user_id: "u1" }),
      });
    });
    await flush();

    const before = locationFrames(socket);
    expect(before.length).toBeGreaterThan(0);
    expect(before.at(-1)?.is_broadcasting_audio).toBe(true);

    // The space ended and the hook re-renders with broadcasting off.
    rerender({ broadcasting: false });
    await flush();

    const after = locationFrames(socket);
    expect(after.length).toBeGreaterThan(before.length);
    expect(after.at(-1)?.is_broadcasting_audio).toBe(false);

    // A full payload is sent, not just coordinates, so every client can clear
    // the flag (and the marker ripple) it already holds for this user.
    expect(after.at(-1)?.user_id).toBe("u1");
    expect(after.at(-1)?.lat).toBeCloseTo(19.076);

    unmount();
  });
});
