import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import WebSocket from 'ws';
import { startServer, stopServer } from '../../src/server/socket-server';
import { signWsTicket } from '../../src/lib/ws-auth';

const PORT = 3005;

function connect(): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const client = new WebSocket(`ws://localhost:${PORT}`);
    client.on('open', () => resolve(client));
    client.on('error', reject);
  });
}

type Message = Record<string, any>;

/** Resolves with the first message (received after subscribing) that matches. */
function waitFor(
  ws: WebSocket,
  predicate: (msg: Message) => boolean,
  timeoutMs = 3000,
): Promise<Message> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('Timed out waiting for a matching message'));
    }, timeoutMs);

    const onMessage = (raw: WebSocket.RawData) => {
      let parsed: Message;
      try {
        parsed = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!predicate(parsed)) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(parsed);
    };

    ws.on('message', onMessage);
  });
}

describe('WebSocket Server Integration', () => {
  const openClients: WebSocket[] = [];

  /** Opens a socket and authenticates it as `userId` with a real ticket. */
  async function open(userId: string): Promise<WebSocket> {
    const ws = await connect();
    openClients.push(ws);
    const ready = waitFor(ws, (msg) => msg.type === 'auth_ok');
    ws.send(
      JSON.stringify({
        type: 'auth',
        token: signWsTicket({ sub: userId, name: userId }),
      }),
    );
    await ready;
    return ws;
  }

  async function register(
    ws: WebSocket,
    user: { id: string; lat?: number; lng?: number; blockedUsers?: string[] },
  ) {
    ws.send(
      JSON.stringify({
        type: 'location_update',
        user_id: user.id,
        username: user.id,
        lat: user.lat ?? 19.076,
        lng: user.lng ?? 72.8777,
        blockedUsers: user.blockedUsers ?? [],
      }),
    );
    // Give the server a tick to persist the registration before the next action.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  beforeAll(async () => {
    await startServer(PORT);
  });

  afterEach(() => {
    while (openClients.length) {
      const ws = openClients.pop();
      if (ws && ws.readyState === WebSocket.OPEN) ws.close();
    }
  });

  afterAll(async () => {
    await stopServer();
  });

  it('requires a session token before any other frame', async () => {
    const ws = await connect();
    openClients.push(ws);

    const error = waitFor(ws, (msg) => msg.type === 'error');
    ws.send(
      JSON.stringify({
        type: 'location_update',
        user_id: 'no-token',
        username: 'no-token',
        lat: 19.076,
        lng: 72.8777,
      }),
    );
    expect((await error).message).toBe('Authentication required');
  });

  it('rejects a forged session token', async () => {
    const ws = await connect();
    openClients.push(ws);

    const error = waitFor(ws, (msg) => msg.type === 'auth_error');
    ws.send(JSON.stringify({ type: 'auth', token: 'forged.token' }));
    expect((await error).message).toContain('Invalid session token');
  });

  it('rejects a ticket signed with a mismatched secret', async () => {
    const ws = await connect();
    openClients.push(ws);

    const error = waitFor(ws, (msg) => msg.type === 'auth_error');
    ws.send(
      JSON.stringify({
        type: 'auth',
        token: signWsTicket({ sub: 'mismatch-user' }, { secret: 'other-secret' }),
      }),
    );
    expect((await error).message).toContain('Invalid session token');
  });

  it('rejects a replayed ticket', async () => {
    const ticket = signWsTicket({ sub: 'replay-user', name: 'replay-user' });

    const first = await connect();
    openClients.push(first);
    const accepted = waitFor(first, (msg) => msg.type === 'auth_ok');
    first.send(JSON.stringify({ type: 'auth', token: ticket }));
    await accepted;

    const second = await connect();
    openClients.push(second);
    const rejected = waitFor(second, (msg) => msg.type === 'auth_error');
    second.send(JSON.stringify({ type: 'auth', token: ticket }));
    expect((await rejected).message).toContain('already used');
  });

  it('rejects malformed messages with a validation failure', async () => {
    const ws = await open('malformed-user');
    const error = waitFor(ws, (msg) => msg.type === 'error');
    ws.send(JSON.stringify({ type: 'unknown_type' }));
    expect((await error).message).toContain('validation');
  });

  it('rejects actions before registering identity', async () => {
    const ws = await open('early-action');
    const error = waitFor(ws, (msg) => msg.type === 'error');
    ws.send(
      JSON.stringify({
        type: 'send_wave',
        target_user_id: 'user2',
        sender_id: 'early-action',
        sender_username: 'early-action',
      }),
    );
    expect((await error).message).toContain('register location first');
  });

  it('does not serve chat history to an unregistered socket', async () => {
    const ws = await open('unregistered-reader');
    const error = waitFor(ws, (msg) => msg.type === 'error');
    ws.send(JSON.stringify({ type: 'request_chats', user_id: 'victim' }));
    expect((await error).message).toContain('register location first');
  });

  it('rejects a socket that claims another user identity', async () => {
    const ws = await open('identity-owner');
    await register(ws, { id: 'identity-owner' });

    const error = waitFor(ws, (msg) => msg.type === 'error');
    ws.send(
      JSON.stringify({
        type: 'location_update',
        user_id: 'someone-else',
        username: 'someone-else',
        lat: 19.076,
        lng: 72.8777,
      }),
    );
    expect((await error).message).toBe('Identity mismatch');
  });

  it('delivers a wave between users who have not blocked each other', async () => {
    const sender = await open('wave-sender');
    const target = await open('wave-target');
    await register(sender, { id: 'wave-sender' });
    await register(target, { id: 'wave-target' });

    const received = waitFor(target, (msg) => msg.type === 'wave_received');
    sender.send(
      JSON.stringify({
        type: 'send_wave',
        target_user_id: 'wave-target',
        sender_id: 'wave-sender',
        sender_username: 'wave-sender',
      }),
    );

    expect((await received).sender_id).toBe('wave-sender');
  });

  it('blocks waves and direct messages in both directions after a block', async () => {
    const blocker = await open('blocker');
    const blocked = await open('blocked-user');
    await register(blocker, { id: 'blocker' });
    blocker.send(
      JSON.stringify({ type: 'sync_blocks', blockedUsers: ['blocked-user'] }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    await register(blocked, { id: 'blocked-user' });

    const waveError = waitFor(blocker, (msg) => msg.type === 'error');
    blocker.send(
      JSON.stringify({
        type: 'send_wave',
        target_user_id: 'blocked-user',
        sender_id: 'blocker',
        sender_username: 'blocker',
      }),
    );
    expect((await waveError).message).toContain('offline or does not exist');

    // The reverse direction is blocked too, not just the blocker's own sends.
    const dmError = waitFor(blocked, (msg) => msg.type === 'error');
    blocked.send(
      JSON.stringify({
        type: 'send_direct_message',
        recipient_id: 'blocker',
        text: 'hello?',
      }),
    );
    expect((await dmError).message).toContain('offline or does not exist');
  });

  it('refuses direct messages without an accepted chat request', async () => {
    const sender = await open('stranger-sender');
    const recipient = await open('stranger-recipient');
    await register(sender, { id: 'stranger-sender' });
    await register(recipient, { id: 'stranger-recipient' });

    const error = waitFor(sender, (msg) => msg.type === 'error');
    sender.send(
      JSON.stringify({
        type: 'send_direct_message',
        recipient_id: 'stranger-recipient',
        text: 'hi, we never connected',
      }),
    );

    expect((await error).message).toContain('accepted chat request');
  });

  it('delivers direct messages after the request is accepted', async () => {
    const sender = await open('dm-sender');
    const recipient = await open('dm-recipient');
    await register(sender, { id: 'dm-sender' });
    await register(recipient, { id: 'dm-recipient' });

    const incoming = waitFor(recipient, (msg) => msg.type === 'chat_request_received');
    sender.send(
      JSON.stringify({ type: 'send_chat_request', target_user_id: 'dm-recipient' }),
    );
    await incoming;

    const responded = waitFor(sender, (msg) => msg.type === 'chat_request_responded');
    recipient.send(
      JSON.stringify({
        type: 'respond_chat_request',
        sender_id: 'dm-sender',
        status: 'accepted',
      }),
    );
    await responded;

    const received = waitFor(
      recipient,
      (msg) =>
        msg.type === 'new_direct_message' &&
        msg.message.sender_id === 'dm-sender',
    );
    sender.send(
      JSON.stringify({
        type: 'send_direct_message',
        recipient_id: 'dm-recipient',
        text: "let's meet at 5/6pm",
      }),
    );

    const message = await received;
    // Text must round-trip verbatim; entity-encoding used to corrupt it.
    expect(message.message.text).toBe("let's meet at 5/6pm");
  });

  it('acknowledges a report with a report id', async () => {
    const reporter = await open('reporter');
    await register(reporter, { id: 'reporter' });

    const ack = waitFor(reporter, (msg) => msg.type === 'report_received');
    reporter.send(
      JSON.stringify({
        type: 'report_user',
        target_user_id: 'bad-actor',
        reason: 'harassment',
        note: 'sent repeated threats',
      }),
    );

    expect((await ack).reportId).toMatch(/^rep_/);
  });

  it('sends a full snapshot once, then light deltas', async () => {
    const viewer = await open('delta-viewer');

    // Far from every other test user so the nearby set is just this viewer.
    const fullSync = waitFor(
      viewer,
      (msg) => msg.type === 'sync' && msg.full === true,
      4000,
    );
    await register(viewer, { id: 'delta-viewer', lat: 55, lng: 10 });
    const full = await fullSync;
    expect(Array.isArray(full.users)).toBe(true);

    const deltaSync = waitFor(
      viewer,
      (msg) => msg.type === 'sync' && msg.delta === true,
      4000,
    );
    viewer.send(JSON.stringify({ type: 'request_sync' }));
    const delta = await deltaSync;

    // Nothing moved, so the steady-state sync carries no user bodies at all.
    expect(delta.unchanged).toBe(true);
    expect(JSON.stringify(delta).length).toBeLessThan(120);
  });

  it('never leaks hotspot chat logs or rosters to non-members', async () => {
    const host = await open('hotspot-host');
    const stranger = await open('hotspot-stranger');
    await register(host, { id: 'hotspot-host', lat: 19.076, lng: 72.8777 });
    await register(stranger, { id: 'hotspot-stranger', lat: 19.0761, lng: 72.8778 });

    const hasRoom = (msg: Message) =>
      msg.type === 'hotspots_list' &&
      msg.hotspots.some((h: any) => h.title === 'Chess & Coffee');
    const hostView = waitFor(host, hasRoom);
    const strangerView = waitFor(stranger, hasRoom);

    host.send(
      JSON.stringify({
        type: 'create_hotspot',
        user_id: 'hotspot-host',
        username: 'hotspot-host',
        avatar_url: '',
        vibeEmoji: '☕',
        title: 'Chess & Coffee',
        category: 'games',
        lat: 19.076,
        lng: 72.8777,
      }),
    );

    const [hostHotspot] = (await hostView).hotspots.filter(
      (h: any) => h.title === 'Chess & Coffee',
    );
    const [strangerHotspot] = (await strangerView).hotspots.filter(
      (h: any) => h.title === 'Chess & Coffee',
    );

    expect(hostHotspot.requests[0].user_id).toBe('hotspot-host');
    expect(strangerHotspot.messages).toEqual([]);
    expect(strangerHotspot.requests.every((r: any) => r.user_id === '')).toBe(true);
  });

  it('does not forward hotspot coordinates outside the viewer radar range', async () => {
    const host = await open('far-host');
    const farAway = await open('far-viewer');
    await register(host, { id: 'far-host', lat: 19.076, lng: 72.8777 });
    // ~110km away, far beyond the 15km default radar.
    await register(farAway, { id: 'far-viewer', lat: 20.076, lng: 72.8777 });

    const strangerView = waitFor(farAway, (msg) => msg.type === 'hotspots_list');

    host.send(
      JSON.stringify({
        type: 'create_hotspot',
        user_id: 'far-host',
        username: 'far-host',
        avatar_url: '',
        vibeEmoji: '☕',
        title: 'Far away room',
        lat: 19.076,
        lng: 72.8777,
      }),
    );

    const farView = await strangerView;
    expect(farView.hotspots.some((h: any) => h.title === 'Far away room')).toBe(false);
  });
});
