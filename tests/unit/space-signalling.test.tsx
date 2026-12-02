// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWebRTC } from "../../src/hooks/useWebRTC";

/**
 * End-of-space regression suite.
 *
 * Drives two real `useWebRTC` instances — a host and a speaker who requested
 * and was approved to talk — through the same `rtc_offer` / `rtc_answer`
 * payloads the socket server relays. Before the fix, ending a space only tore
 * down the host's own state: the speaker kept `isBroadcastingAudio`, their mic
 * stayed open and every map kept rendering the red speaking ripple.
 */

type FakeTrack = { kind: string; enabled: boolean; stop: ReturnType<typeof vi.fn> };

type FakeStream = {
  tracks: FakeTrack[];
  getTracks: () => FakeTrack[];
  getAudioTracks: () => FakeTrack[];
};

function makeStream(): FakeStream {
  const tracks: FakeTrack[] = [{ kind: "audio", enabled: true, stop: vi.fn() }];
  return {
    tracks,
    getTracks: () => tracks,
    getAudioTracks: () => tracks,
  };
}

/** Every stream handed out by getUserMedia, in call order. */
let streams: FakeStream[] = [];
let mixStream: FakeStream;

class FakeAudioContext {
  state = "running";
  createMediaStreamDestination() {
    return { stream: mixStream, connect: vi.fn(), disconnect: vi.fn() };
  }
  createMediaStreamSource() {
    return { connect: vi.fn(), disconnect: vi.fn() };
  }
  resume() {
    return Promise.resolve();
  }
}

class FakeRTCPeerConnection {
  onicecandidate: ((event: any) => void) | null = null;
  ontrack: ((event: any) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  iceConnectionState = "new";
  remoteDescription: any = null;
  addTrack = vi.fn();
  close = vi.fn();
  addIceCandidate = vi.fn().mockResolvedValue(undefined);
  getSenders = vi.fn().mockReturnValue([]);
  setRemoteDescription = vi.fn(async (description: any) => {
    this.remoteDescription = description;
  });
  setLocalDescription = vi.fn().mockResolvedValue(undefined);
  createAnswer = vi.fn(async () => ({ type: "answer", sdp: "answer-sdp" }));
  createOffer = vi.fn(async () => ({ type: "offer", sdp: "offer-sdp" }));
}

class FakeRTCSessionDescription {
  constructor(public init: any) {}
}
class FakeRTCIceCandidate {
  constructor(public init: any) {}
}

type Peer = {
  handleRtcOffer: (msg: any) => unknown;
  handleRtcAnswer: (msg: any) => unknown;
};

/** A tiny in-memory replacement for the server's rtc_offer/rtc_answer relay. */
const peers = new Map<string, Peer>();

function propsFor(id: string) {
  return {
    myUserId: id,
    myUsername: id,
    myAvatarUrl: `https://example.test/${id}.png`,
    sendRtcOffer: (targetUserId: string, offer: any) => {
      peers.get(targetUserId)?.handleRtcOffer({ sender_id: id, offer });
    },
    sendRtcAnswer: (targetUserId: string, answer: any) => {
      peers.get(targetUserId)?.handleRtcAnswer({ sender_id: id, answer });
    },
    sendRtcIceCandidate: vi.fn(),
  };
}

function register(id: string, hook: any) {
  peers.set(id, {
    handleRtcOffer: (msg) => hook.current.handleRtcOffer(msg),
    handleRtcAnswer: (msg) => hook.current.handleRtcAnswer(msg),
  });
}

/** Flush the async signalling handlers (they await getUserMedia / SDP). */
async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  peers.clear();
  streams = [];
  mixStream = makeStream();
  vi.stubGlobal("alert", vi.fn());
  Object.defineProperty(window, "AudioContext", {
    configurable: true,
    writable: true,
    value: FakeAudioContext,
  });
  vi.stubGlobal("RTCPeerConnection", FakeRTCPeerConnection);
  vi.stubGlobal("RTCSessionDescription", FakeRTCSessionDescription);
  vi.stubGlobal("RTCIceCandidate", FakeRTCIceCandidate);
  vi.stubGlobal(
    "MediaStream",
    class {
      constructor(public tracks: any[] = []) {}
    },
  );
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => {
        const stream = makeStream();
        streams.push(stream);
        return stream;
      }),
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Hook = any;

/** Host with an open space, one approved speaker and one listener. */
async function startSpaceWithSpeaker(): Promise<{
  host: Hook;
  speaker: Hook;
  speakerStream: FakeStream;
}> {
  const host = renderHook(() => useWebRTC(propsFor("host")));
  const speaker = renderHook(() => useWebRTC(propsFor("speaker")));
  register("host", host.result);
  register("speaker", speaker.result);

  // getUserMedia #0 — the host opening the space.
  await act(async () => {
    await host.result.current.startBroadcast(true);
  });
  expect(host.result.current.isSpaceHost).toBe(true);

  // Speaker asks, host approves; the speaker's mic opens on approval.
  act(() => {
    speaker.result.current.requestToSpeak("host");
  });
  expect(host.result.current.speakRequests.map((r: any) => r.user_id)).toEqual([
    "speaker",
  ]);

  // getUserMedia #1 — the approved speaker.
  act(() => {
    host.result.current.approveSpeaker("speaker", "Sam");
  });
  await settle();

  expect(speaker.result.current.isBroadcastingAudio).toBe(true);
  expect(speaker.result.current.mySpeakStatus).toBe("speaker");
  const speakerStream = streams[1];
  expect(speakerStream).toBeDefined();

  // A listener joins the host so the listener list is non-empty too.
  await act(async () => {
    await host.result.current.handleRtcOffer({
      sender_id: "listener",
      offer: { type: "webrtc_recv_offer", sdp: "v=0", username: "Lee" },
    });
  });

  // ...and the speaker receives a pending request, so both of their lists are
  // populated when the space ends.
  act(() => {
    void speaker.result.current.handleRtcOffer({
      sender_id: "hopeful",
      offer: { type: "speak_request", username: "Hopeful" },
    });
  });

  expect(host.result.current.activeSpeakers.map((s: any) => s.user_id)).toEqual([
    "speaker",
  ]);
  expect(
    host.result.current.activeListeners.map((l: any) => l.user_id),
  ).toContain("listener");
  expect(speaker.result.current.speakRequests.map((r: any) => r.user_id)).toEqual([
    "hopeful",
  ]);

  return { host, speaker, speakerStream };
}

function expectTracksStopped(stream: FakeStream) {
  expect(stream.tracks.length).toBeGreaterThan(0);
  for (const track of stream.tracks) {
    expect(track.stop).toHaveBeenCalled();
  }
}

describe("audio space end signalling", () => {
  it("clears the speaker's live mic and broadcasting state when the host ends the space", async () => {
    const { host, speaker, speakerStream } = await startSpaceWithSpeaker();

    expect(speakerStream.tracks.map((t) => t.stop)).toHaveLength(1);
    expect(speakerStream.tracks[0].stop).not.toHaveBeenCalled();

    // Host hits "End audio space" (mic toggle / drawer button both call this).
    act(() => {
      host.result.current.endSpace();
    });
    await settle();

    // The speaker received `space_ended` and is no longer live.
    expect(speaker.result.current.isBroadcastingAudio).toBe(false);
    expect(speaker.result.current.isSpaceHost).toBe(false);
    expect(speaker.result.current.mySpeakStatus).toBe("listener");
    expect(speaker.result.current.isMutedByHost).toBe(false);

    // Their mic track was actually stopped, not just hidden in state.
    expectTracksStopped(speakerStream);

    // Lists reset on both sides.
    expect(speaker.result.current.speakRequests).toEqual([]);
    expect(speaker.result.current.activeSpeakers).toEqual([]);
    expect(speaker.result.current.activeListeners).toEqual([]);

    expect(host.result.current.isBroadcastingAudio).toBe(false);
    expect(host.result.current.activeSpeakers).toEqual([]);
    expect(host.result.current.activeListeners).toEqual([]);
    expect(host.result.current.speakRequests).toEqual([]);
  });

  it("clears a listener's space state too when the host ends the space", async () => {
    const host = renderHook(() => useWebRTC(propsFor("host")));
    const listener = renderHook(() => useWebRTC(propsFor("listener")));
    register("host", host.result);
    register("listener", listener.result);

    await act(async () => {
      await host.result.current.startBroadcast(true);
    });
    await act(async () => {
      await host.result.current.handleRtcOffer({
        sender_id: "listener",
        offer: { type: "webrtc_recv_offer", sdp: "v=0", username: "Lee" },
      });
    });
    act(() => {
      void listener.result.current.handleRtcOffer({
        sender_id: "someone",
        offer: { type: "speak_request", username: "Someone" },
      });
    });
    expect(host.result.current.activeListeners).toHaveLength(1);
    expect(listener.result.current.speakRequests).toHaveLength(1);

    act(() => {
      host.result.current.endSpace();
    });
    await settle();

    expect(host.result.current.activeListeners).toEqual([]);
    expect(listener.result.current.speakRequests).toEqual([]);
    expect(listener.result.current.isBroadcastingAudio).toBe(false);
  });

  it("ends the space when the host vanishes without an explicit end", async () => {
    const { host, speaker, speakerStream } = await startSpaceWithSpeaker();

    // Tab close / socket drop: the server tells everyone the host disconnected,
    // which MapProvider forwards to handleRemoteDisconnect.
    act(() => {
      speaker.result.current.handleRemoteDisconnect("host");
    });
    await settle();

    expect(speaker.result.current.isBroadcastingAudio).toBe(false);
    expect(speaker.result.current.mySpeakStatus).toBe("listener");
    expect(speaker.result.current.activeSpeakers).toEqual([]);
    expect(speaker.result.current.activeListeners).toEqual([]);
    expect(speaker.result.current.speakRequests).toEqual([]);
    expectTracksStopped(speakerStream);

    // The host hook is unaffected by a guest disconnecting.
    expect(host.result.current.isSpaceHost).toBe(true);
  });

  it("ignores a disconnect from someone who is not the space host", async () => {
    const { speaker } = await startSpaceWithSpeaker();

    act(() => {
      speaker.result.current.handleRemoteDisconnect("some-random-user");
    });
    await settle();

    expect(speaker.result.current.isBroadcastingAudio).toBe(true);
    expect(speaker.result.current.mySpeakStatus).toBe("speaker");
  });
});
