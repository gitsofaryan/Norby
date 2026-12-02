"use client";

import { useState, useRef, useCallback, useEffect } from "react";

interface UseWebRTCProps {
  myUserId: string;
  myUsername?: string;
  myAvatarUrl?: string;
  sendRtcOffer: (targetUserId: string, offer: any) => void;
  sendRtcAnswer: (targetUserId: string, answer: any) => void;
  sendRtcIceCandidate: (targetUserId: string, candidate: any) => void;
}

// STUN alone only works when both peers can reach each other directly. Calls
// between mobile/carrier/corporate networks need a TURN relay, configurable via
// NEXT_PUBLIC_TURN_URL (comma-separated), NEXT_PUBLIC_TURN_USERNAME and
// NEXT_PUBLIC_TURN_CREDENTIAL.
function getIceServers(): RTCIceServer[] {
  const servers: RTCIceServer[] = [
    { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
  ];
  const turnUrls = process.env.NEXT_PUBLIC_TURN_URL;
  if (turnUrls) {
    servers.push({
      urls: turnUrls.split(",").map((u) => u.trim()).filter(Boolean),
      username: process.env.NEXT_PUBLIC_TURN_USERNAME,
      credential: process.env.NEXT_PUBLIC_TURN_CREDENTIAL,
    });
  }
  return servers;
}

export interface SpeakRequest {
  user_id: string;
  username: string;
  avatar_url?: string;
}

export interface SpaceSpeaker {
  user_id: string;
  username: string;
  avatar_url?: string;
  isMuted: boolean;
}

export interface SpaceListener {
  user_id: string;
  username: string;
  avatar_url?: string;
}

export function useWebRTC({
  myUserId,
  myUsername = "Someone",
  myAvatarUrl,
  sendRtcOffer,
  sendRtcAnswer,
  sendRtcIceCandidate,
}: UseWebRTCProps) {
  const [isBroadcastingAudio, setIsBroadcastingAudio] = useState(false);
  const [isSpaceHost, setIsSpaceHost] = useState(false);
  const [incomingStreams, setIncomingStreams] = useState<Record<string, MediaStream>>({});
  
  // 1-to-1 Call Management
  const [activeCallUserId, setActiveCallUserId] = useState<string | null>(null);
  
  // Space Management states
  const [speakRequests, setSpeakRequests] = useState<SpeakRequest[]>([]);
  const [activeSpeakers, setActiveSpeakers] = useState<SpaceSpeaker[]>([]);
  const [activeListeners, setActiveListeners] = useState<SpaceListener[]>([]);
  const [mySpeakStatus, setMySpeakStatus] = useState<"listener" | "requesting" | "speaker">("listener");
  const [isMutedByHost, setIsMutedByHost] = useState(false);
  const [isLocalMicMuted, setIsLocalMicMuted] = useState(false);

  const localStreamRef = useRef<MediaStream | null>(null);
  // Host of the space this client joined, so a host disconnect can end it.
  const spaceHostIdRef = useRef<string | null>(null);
  const peerConnectionsRef = useRef<Record<string, RTCPeerConnection>>({});
  // ICE candidates that arrive before their peer connection exists or before
  // its remote description is set. Dropping them was a main cause of calls
  // that "connect" but never carry audio.
  const pendingCandidatesRef = useRef<Record<string, RTCIceCandidateInit[]>>({});
  const disconnectTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  
  // Web Audio API refs for P2P SFU Mixing
  const audioCtxRef = useRef<AudioContext | null>(null);
  const listenerMixNodeRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const hostSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const peerMixNodesRef = useRef<Record<string, MediaStreamAudioDestinationNode>>({});
  const sourceNodesRef = useRef<Record<string, MediaStreamAudioSourceNode>>({});

  const handlePeerDisconnect = useCallback((targetUserId: string) => {
    if (disconnectTimersRef.current[targetUserId]) {
      clearTimeout(disconnectTimersRef.current[targetUserId]);
      delete disconnectTimersRef.current[targetUserId];
    }
    delete pendingCandidatesRef.current[targetUserId];
    const pc = peerConnectionsRef.current[targetUserId];
    if (pc) {
      pc.oniceconnectionstatechange = null;
      pc.close();
      delete peerConnectionsRef.current[targetUserId];
    }
    setIncomingStreams((prev) => {
      const copy = { ...prev };
      delete copy[targetUserId];
      return copy;
    });
    
    if (sourceNodesRef.current[targetUserId]) {
      sourceNodesRef.current[targetUserId].disconnect();
      delete sourceNodesRef.current[targetUserId];
    }
    if (peerMixNodesRef.current[targetUserId]) {
      delete peerMixNodesRef.current[targetUserId];
    }

    setActiveListeners((prev) => prev.filter((l) => l.user_id !== targetUserId));
    setActiveSpeakers((prev) => prev.filter((s) => s.user_id !== targetUserId));
    setSpeakRequests((prev) => prev.filter((r) => r.user_id !== targetUserId));
    
    setActiveCallUserId((prev) => prev === targetUserId ? null : prev);
  }, []);

  const flushPendingCandidates = async (targetUserId: string, pc: RTCPeerConnection) => {
    const queued = pendingCandidatesRef.current[targetUserId];
    if (!queued || !pc.remoteDescription) return;
    delete pendingCandidatesRef.current[targetUserId];
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.error("[WebRTC] Error adding queued ICE candidate:", err);
      }
    }
  };

  const setRemoteAndFlush = async (
    targetUserId: string,
    pc: RTCPeerConnection,
    description: RTCSessionDescriptionInit,
  ) => {
    await pc.setRemoteDescription(new RTCSessionDescription(description));
    await flushPendingCandidates(targetUserId, pc);
  };

  const createPeerConnection = (targetUserId: string, isInitiator: boolean) => {
    // Never leave a stale connection behind for the same peer: reusing one from
    // a previous call (old remote description, stopped tracks) breaks redials.
    const existing = peerConnectionsRef.current[targetUserId];
    if (existing) {
      existing.oniceconnectionstatechange = null;
      existing.close();
    }
    if (disconnectTimersRef.current[targetUserId]) {
      clearTimeout(disconnectTimersRef.current[targetUserId]);
      delete disconnectTimersRef.current[targetUserId];
    }

    const pc = new RTCPeerConnection({ iceServers: getIceServers() });

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        sendRtcIceCandidate(targetUserId, event.candidate);
      }
    };

    pc.ontrack = (event) => {
      const stream = event.streams[0] || new MediaStream([event.track]);
      setIncomingStreams((prev) => ({
        ...prev,
        [targetUserId]: stream,
      }));

      // If we are Host and have audio mixing initialized
      if (audioCtxRef.current && listenerMixNodeRef.current) {
        const sourceNode = audioCtxRef.current.createMediaStreamSource(stream);
        sourceNodesRef.current[targetUserId] = sourceNode;
        
        // Add to main listener mix
        sourceNode.connect(listenerMixNodeRef.current);
        
        // Add to all other speakers' custom N-1 mix nodes
        Object.entries(peerMixNodesRef.current).forEach(([id, mixNode]) => {
          if (id !== targetUserId) {
            sourceNode.connect(mixNode);
          }
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState;
      if (state === "failed" || state === "closed") {
        handlePeerDisconnect(targetUserId);
      } else if (state === "disconnected") {
        // "disconnected" is often transient (network blip, Wi-Fi -> cellular);
        // give ICE a chance to recover before tearing the call down.
        if (disconnectTimersRef.current[targetUserId]) return;
        disconnectTimersRef.current[targetUserId] = setTimeout(() => {
          delete disconnectTimersRef.current[targetUserId];
          if (
            peerConnectionsRef.current[targetUserId] === pc &&
            pc.iceConnectionState !== "connected" &&
            pc.iceConnectionState !== "completed"
          ) {
            handlePeerDisconnect(targetUserId);
          }
        }, 8000);
      } else if (
        (state === "connected" || state === "completed") &&
        disconnectTimersRef.current[targetUserId]
      ) {
        clearTimeout(disconnectTimersRef.current[targetUserId]);
        delete disconnectTimersRef.current[targetUserId];
      }
    };

    peerConnectionsRef.current[targetUserId] = pc;
    return pc;
  };

  const startCall = async (targetUserId: string) => {
    try {
      if (!localStreamRef.current) {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        localStreamRef.current = stream;
      }
      setActiveCallUserId(targetUserId);

      const pc = createPeerConnection(targetUserId, true);
      
      localStreamRef.current.getTracks().forEach((track) => {
        pc.addTrack(track, localStreamRef.current!);
      });

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      sendRtcOffer(targetUserId, { type: offer.type, sdp: offer.sdp });
    } catch (err) {
      console.error("[WebRTC] Failed to start call:", err);
      alert("Microphone permission denied or not available.");
      setActiveCallUserId(null);
    }
  };

  const endCall = (targetUserId: string) => {
    handlePeerDisconnect(targetUserId);
    setActiveCallUserId(null);
    // If not in a space broadcast, stop local mic entirely
    if (!isBroadcastingAudio && localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
    }
  };

  const startBroadcast = async (isHost = false) => {
    try {
      if (localStreamRef.current) return;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      localStreamRef.current = stream;
      setIsBroadcastingAudio(true);
      setIsLocalMicMuted(false);
      
      if (isHost) {
        setIsSpaceHost(true);
        // Initialize SFU Mixing
        if (!audioCtxRef.current) {
          const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
          audioCtxRef.current = new AudioContextClass();
          listenerMixNodeRef.current = audioCtxRef.current.createMediaStreamDestination();
        }
        if (audioCtxRef.current && audioCtxRef.current.state === "suspended") {
          audioCtxRef.current.resume().catch(() => {});
        }
        hostSourceRef.current = audioCtxRef.current.createMediaStreamSource(stream);
        hostSourceRef.current.connect(listenerMixNodeRef.current!);
      }
    } catch (err) {
      console.error("[WebRTC] Failed to get local audio:", err);
      alert("Microphone permission denied or not available.");
      setMySpeakStatus("listener");
    }
  };

  const stopBroadcast = () => {
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach(track => track.stop());
      localStreamRef.current = null;
    }
    setIsBroadcastingAudio(false);
    setIsLocalMicMuted(false);
    setIsSpaceHost(false);
    
    Object.keys(peerConnectionsRef.current).forEach((targetUserId) => {
      const pc = peerConnectionsRef.current[targetUserId];
      if (pc) {
        pc.oniceconnectionstatechange = null;
        pc.close();
      }
      delete peerConnectionsRef.current[targetUserId];
    });

    setActiveSpeakers([]);
    setSpeakRequests([]);
    setActiveListeners([]);
    
    // Cleanup mixing
    Object.values(sourceNodesRef.current).forEach(n => n.disconnect());
    sourceNodesRef.current = {};
    peerMixNodesRef.current = {};
    if (hostSourceRef.current) {
      hostSourceRef.current.disconnect();
      hostSourceRef.current = null;
    }
  };

  /**
   * Host action: tell everyone in the space it is over before tearing down.
   * Without this an approved speaker keeps `is_broadcasting_audio` (and their
   * mic) on after the host leaves, so the red speaking ripple never clears.
   */
  const endSpace = () => {
    const participants = new Set<string>();
    activeListeners.forEach((l) => participants.add(l.user_id));
    activeSpeakers.forEach((s) => participants.add(s.user_id));
    speakRequests.forEach((r) => participants.add(r.user_id));
    participants.forEach((id) => sendRtcOffer(id, { type: "space_ended" }));
    stopBroadcast();
  };

  /**
   * The space host vanished (closed the tab or lost connection): anyone still
   * in that space drops speaker state, so no stale ripple or live mic remains.
   */
  const handleRemoteDisconnect = (userId: string) => {
    if (spaceHostIdRef.current !== userId) return;
    spaceHostIdRef.current = null;
    setMySpeakStatus("listener");
    setIsMutedByHost(false);
    setIsLocalMicMuted(false);
    stopBroadcast();
    setActiveSpeakers([]);
    setActiveListeners([]);
    setSpeakRequests([]);
  };

  const startListening = async (targetUserId: string) => {
    if (peerConnectionsRef.current[targetUserId]) return;
    
    const pc = createPeerConnection(targetUserId, true);
    pc.addTransceiver('audio', { direction: 'recvonly' });

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      sendRtcOffer(targetUserId, {
        type: "webrtc_recv_offer",
        sdp: offer.sdp,
        username: myUsername,
        avatar_url: myAvatarUrl,
      });
    } catch (err) {
      console.error("[WebRTC] Failed to create receive offer:", err);
    }
  };

  const stopListening = (targetUserId: string) => {
    delete pendingCandidatesRef.current[targetUserId];
    const pc = peerConnectionsRef.current[targetUserId];
    if (pc) {
      pc.oniceconnectionstatechange = null;
      pc.close();
      delete peerConnectionsRef.current[targetUserId];
    }
    setIncomingStreams((prev) => {
      const copy = { ...prev };
      delete copy[targetUserId];
      return copy;
    });
  };

  // Space Actions
  const requestToSpeak = (hostUserId: string) => {
    spaceHostIdRef.current = hostUserId;
    setMySpeakStatus("requesting");
    sendRtcOffer(hostUserId, {
      type: "speak_request",
      username: myUsername,
      avatar_url: myAvatarUrl || `https://api.dicebear.com/7.x/bottts/svg?seed=${myUsername}`,
    });
  };

  const cancelSpeakRequest = (hostUserId: string) => {
    setMySpeakStatus("listener");
    sendRtcOffer(hostUserId, { type: "speak_cancel" });
  };

  const approveSpeaker = (speakerUserId: string, username: string, avatarUrl?: string) => {
    setSpeakRequests((prev) => prev.filter((r) => r.user_id !== speakerUserId));
    setActiveListeners((prev) => prev.filter((l) => l.user_id !== speakerUserId));
    setActiveSpeakers((prev) => {
      if (prev.some((s) => s.user_id === speakerUserId)) return prev;
      return [...prev, { user_id: speakerUserId, username, avatar_url: avatarUrl, isMuted: false }];
    });
    sendRtcAnswer(speakerUserId, { type: "speak_approved" });
    // startListening is now triggered when the speaker sends "speaker_ready"
  };

  const declineSpeaker = (speakerUserId: string) => {
    setSpeakRequests((prev) => prev.filter((r) => r.user_id !== speakerUserId));
    sendRtcAnswer(speakerUserId, { type: "speak_declined" });
  };

  const muteSpeaker = (speakerUserId: string) => {
    setActiveSpeakers((prev) =>
      prev.map((s) => (s.user_id === speakerUserId ? { ...s, isMuted: true } : s))
    );
    sendRtcOffer(speakerUserId, { type: "speak_mute" });
  };

  const unmuteSpeaker = (speakerUserId: string) => {
    setActiveSpeakers((prev) =>
      prev.map((s) => (s.user_id === speakerUserId ? { ...s, isMuted: false } : s))
    );
    sendRtcOffer(speakerUserId, { type: "speak_unmute" });
  };

  const removeSpeaker = (speakerUserId: string) => {
    const speaker = activeSpeakers.find((s) => s.user_id === speakerUserId);
    setActiveSpeakers((prev) => prev.filter((s) => s.user_id !== speakerUserId));
    stopListening(speakerUserId);
    sendRtcOffer(speakerUserId, { type: "speak_removed" });

    // Put them back in listeners
    if (speaker) {
      setActiveListeners((prev) => {
        if (prev.some((l) => l.user_id === speakerUserId)) return prev;
        return [...prev, {
          user_id: speakerUserId,
          username: speaker.username,
          avatar_url: speaker.avatar_url
        }];
      });
    }
  };

  const toggleLocalMic = () => {
    if (localStreamRef.current) {
      const newState = !isLocalMicMuted;
      localStreamRef.current.getAudioTracks().forEach(track => {
        track.enabled = !newState;
      });
      setIsLocalMicMuted(newState);
    }
  };

  const leaveSpace = (hostUserId: string) => {
    spaceHostIdRef.current = null;
    setMySpeakStatus("listener");
    setIsMutedByHost(false);
    setIsLocalMicMuted(false);
    stopBroadcast();
    stopListening(hostUserId);
    activeSpeakers.forEach((s) => stopListening(s.user_id));
    setActiveSpeakers([]);
    setSpeakRequests([]);
    setActiveListeners([]);
    
    sendRtcOffer(hostUserId, { type: "space_listener_leave" });
  };

  // Signaling Handlers
  const handleRtcOffer = async (msg: any) => {
    const { sender_id, offer } = msg;
    if (!offer) return;

    // We must use refs or latest state for activeSpeakers since it's dynamic
    // but the best way inside useCallback is using the state passed via MapProvider if needed,
    // or just rely on peerMixNodes tracking for active speakers.
    
    if (offer.type === "speak_request") {
      setSpeakRequests((prev) => {
        if (prev.some((r) => r.user_id === sender_id)) return prev;
        return [...prev, { user_id: sender_id, username: offer.username, avatar_url: offer.avatar_url }];
      });
      return;
    }

    if (offer.type === "speak_cancel") {
      setSpeakRequests((prev) => prev.filter((r) => r.user_id !== sender_id));
      return;
    }

    if (offer.type === "speaker_ready") {
      startListening(sender_id);
      return;
    }

    if (offer.type === "space_listener_leave") {
      handlePeerDisconnect(sender_id);
      return;
    }

    if (offer.type === "space_ended") {
      // The host closed the space. Clear local speaker state so the microphone
      // is released and the map ripple stops for listeners and speakers alike.
      spaceHostIdRef.current = null;
      setMySpeakStatus("listener");
      setIsMutedByHost(false);
      setIsLocalMicMuted(false);
      stopBroadcast();
      stopListening(sender_id);
      setActiveSpeakers([]);
      setActiveListeners([]);
      setSpeakRequests([]);
      return;
    }

    if (offer.type === "speak_mute") {
      setIsMutedByHost(true);
      if (localStreamRef.current) {
        localStreamRef.current.getAudioTracks().forEach(track => track.enabled = false);
      }
      return;
    }

    if (offer.type === "speak_unmute") {
      setIsMutedByHost(false);
      if (localStreamRef.current) {
        localStreamRef.current.getAudioTracks().forEach(track => track.enabled = true);
      }
      return;
    }

    if (offer.type === "speak_removed") {
      setMySpeakStatus("listener");
      stopBroadcast();
      return;
    }

    // Handle traditional listen request (receiving audio only setup)
    if (offer.type === "webrtc_recv_offer") {
      if (!isBroadcastingAudio || !localStreamRef.current) return;

      setActiveListeners((prev) => {
        if (prev.some((l) => l.user_id === sender_id)) return prev;
        return [...prev, { user_id: sender_id, username: offer.username || "Listener", avatar_url: offer.avatar_url }];
      });

      const pc = peerConnectionsRef.current[sender_id] || createPeerConnection(sender_id, false);
      try {
        await setRemoteAndFlush(sender_id, pc, { type: "offer", sdp: offer.sdp });

        // Determine what stream to send back
        let outStream = localStreamRef.current;
        if (audioCtxRef.current && listenerMixNodeRef.current) {
          outStream = listenerMixNodeRef.current.stream;
        }

        outStream.getTracks().forEach((track) => {
          pc.addTrack(track, outStream);
        });
        
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        sendRtcAnswer(sender_id, { type: "answer", sdp: answer.sdp });
      } catch (err) {
        console.error("[WebRTC] Error handling receive-only offer:", err);
      }
      return;
    }

    // Handle Speaker Renegotiation (Listener -> Speaker upgrade)
    if (offer.type === "webrtc_speaker_offer") {
      const pc = peerConnectionsRef.current[sender_id];
      if (!pc) return; // Must have an existing connection to upgrade
      
      try {
        await setRemoteAndFlush(sender_id, pc, { type: "offer", sdp: offer.sdp });

        // Setup custom N-1 mix for this new speaker
        if (audioCtxRef.current && hostSourceRef.current) {
          const mixNode = audioCtxRef.current.createMediaStreamDestination();
          hostSourceRef.current.connect(mixNode);
          
          Object.entries(sourceNodesRef.current).forEach(([id, sourceNode]) => {
            if (id !== sender_id) {
              sourceNode.connect(mixNode);
            }
          });
          peerMixNodesRef.current[sender_id] = mixNode;
          
          // Replace track for this speaker with their custom mix
          const senders = pc.getSenders();
          if (senders.length > 0) {
            senders[0].replaceTrack(mixNode.stream.getAudioTracks()[0]);
          } else {
            mixNode.stream.getTracks().forEach(t => pc.addTrack(t, mixNode.stream));
          }
        }

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        sendRtcAnswer(sender_id, { type: "answer", sdp: answer.sdp });
      } catch (err) {
        console.error("[WebRTC] Error handling speaker offer upgrade:", err);
      }
      return;
    }

    // Handle traditional 1-to-1 WebRTC call offer
    if (offer.type === "offer") {
      try {
        if (!localStreamRef.current) {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
          localStreamRef.current = stream;
        }
        setActiveCallUserId(sender_id);

        // A fresh offer is always a new call: start from a clean connection.
        const pc = createPeerConnection(sender_id, false);
        localStreamRef.current.getTracks().forEach((track) => {
          pc.addTrack(track, localStreamRef.current!);
        });

        await setRemoteAndFlush(sender_id, pc, { type: "offer", sdp: offer.sdp });

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        sendRtcAnswer(sender_id, { type: "answer", sdp: answer.sdp });
      } catch (err) {
        console.error("[WebRTC] Error handling 1-to-1 call offer:", err);
      }
      return;
    }
  };

  const handleRtcAnswer = async (msg: any) => {
    const { sender_id, answer } = msg;
    if (!answer) return;

    if (answer.type === "speak_approved") {
      setMySpeakStatus("speaker");
      setIsMutedByHost(false);
      await startBroadcast(false);
      
      const pc = peerConnectionsRef.current[sender_id];
      if (pc && localStreamRef.current) {
        // Upgrade existing connection
        localStreamRef.current.getTracks().forEach(track => pc.addTrack(track, localStreamRef.current!));
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        sendRtcOffer(sender_id, { type: "webrtc_speaker_offer", sdp: offer.sdp });
      }
      return;
    }

    if (answer.type === "speak_declined") {
      setMySpeakStatus("listener");
      return;
    }

    if (answer.type === "answer") {
      const pc = peerConnectionsRef.current[sender_id];
      if (!pc) return;

      try {
        await setRemoteAndFlush(sender_id, pc, { type: "answer", sdp: answer.sdp });
      } catch (err) {
        console.error("[WebRTC] Error handling call answer:", err);
      }
    }
  };

  const handleRtcIceCandidate = async (msg: any) => {
    const { sender_id, candidate } = msg;
    if (!sender_id || !candidate) return;
    const pc = peerConnectionsRef.current[sender_id];
    if (!pc || !pc.remoteDescription) {
      // Buffer until the offer/answer for this peer has been applied.
      (pendingCandidatesRef.current[sender_id] ||= []).push(candidate);
      return;
    }

    try {
      await pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (err) {
      console.error("[WebRTC] Error adding ICE candidate:", err);
    }
  };

  useEffect(() => {
    const pcs = peerConnectionsRef.current;
    return () => {
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach(track => track.stop());
      }
      Object.values(pcs).forEach(pc => {
        pc.oniceconnectionstatechange = null;
        pc.close();
      });
      Object.values(disconnectTimersRef.current).forEach(clearTimeout);
    };
  }, []);

  return {
    isBroadcastingAudio,
    isSpaceHost,
    startBroadcast,
    stopBroadcast,
    endSpace,
    handleRemoteDisconnect,
    startListening,
    stopListening,
    incomingStreams,
    handleRtcOffer,
    handleRtcAnswer,
    handleRtcIceCandidate,
    // 1-to-1 WebRTC Call
    activeCallUserId,
    startCall,
    endCall,
    
    // Space states & methods
    speakRequests,
    activeSpeakers,
    activeListeners,
    mySpeakStatus,
    isMutedByHost,
    isLocalMicMuted,
    requestToSpeak,
    cancelSpeakRequest,
    approveSpeaker,
    declineSpeaker,
    muteSpeaker,
    unmuteSpeaker,
    removeSpeaker,
    toggleLocalMic,
    leaveSpace,
  };
}
