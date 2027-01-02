import crypto from 'node:crypto';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import RedisMock from 'ioredis-mock';
import { MongoMemoryServer } from 'mongodb-memory-server';
import pino from 'pino';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { connectDb, disconnectDb } from '../src/db.js';
import { acquireRedisLease } from '../src/lib/resilience.js';
import { createStorageService } from '../src/lib/storage.js';
import { createTokenService } from '../src/modules/auth/tokens.js';
import { createCallService, type CallService } from '../src/modules/calls/call.service.js';
import { createIceService } from '../src/modules/calls/ice.service.js';
import { createConversationService } from '../src/modules/conversations/conversation.service.js';
import { Message } from '../src/modules/messages/message.model.js';
import { createMessageService } from '../src/modules/messages/message.service.js';
import { createPushService, type PushService } from '../src/modules/push/push.service.js';
import { createSocketEmitter } from '../src/realtime/emitter.js';
import { registerRealtimeHandlers } from '../src/realtime/handlers/index.js';
import { closeIO, createIO } from '../src/realtime/io.js';
import {
  createPresenceService,
  PRESENCE_COUNTS_KEY,
  type RedisPresenceService,
} from '../src/realtime/presence.js';
import type { AppServer, RealtimeEmitter } from '../src/realtime/types.js';

const ACCESS_SECRET = 'multi-instance-access-secret-1234567890';
const REFRESH_SECRET = 'multi-instance-refresh-secret-1234567890';

interface ReplicaNode {
  name: string;
  url: string;
  httpServer: http.Server;
  io: AppServer;
  redis: InstanceType<typeof RedisMock>;
  presence: RedisPresenceService;
  pushService: PushService;
  callService: CallService;
  close(): Promise<void>;
}

let mongo: MongoMemoryServer;
let sharedRedisRoot: InstanceType<typeof RedisMock>;
let nodeA: ReplicaNode;
let nodeB: ReplicaNode;

async function createReplica(
  name: string,
  rootRedis: InstanceType<typeof RedisMock>,
): Promise<ReplicaNode> {
  const logger = pino({ level: 'silent' });
  const redis = rootRedis.duplicate();
  const pubClient = rootRedis.duplicate();
  const subClient = rootRedis.duplicate();
  const presence = createPresenceService(redis as never);
  const storage = createStorageService({ signingSecret: REFRESH_SECRET });
  const iceService = createIceService({ logger });
  const pushService = createPushService({
    redis: redis as never,
    instanceId: `replica-${name}`,
    logger,
  });
  const tokenService = createTokenService({
    accessSecret: ACCESS_SECRET,
    refreshSecret: REFRESH_SECRET,
    isProd: false,
  });

  let socketEmitter: RealtimeEmitter | null = null;
  const emitter: RealtimeEmitter = {
    toUser(userId, event, ...args) {
      socketEmitter?.toUser(userId, event, ...args);
    },
    toConversation(conversationId, event, ...args) {
      socketEmitter?.toConversation(conversationId, event, ...args);
    },
    async joinConversation(userIds, conversationId) {
      await socketEmitter?.joinConversation(userIds, conversationId);
    },
    async leaveConversation(userId, conversationId) {
      await socketEmitter?.leaveConversation(userId, conversationId);
    },
  };

  const messageService = createMessageService({ storage, emitter, pushService });
  const conversationService = createConversationService({
    messageService,
    emitter,
    presence,
    storage,
  });
  const callService = createCallService({
    redis: redis as never,
    emitter,
    messageService,
    presence,
    storage,
    onCallResolved: (callId, userIds) => pushService.clearPendingCall(callId, userIds),
  });

  const app = createApp({
    redis: redis as never,
    emitter,
    presence,
    storage,
    iceService,
    callService,
    pushService,
    conversationService,
    messageService,
    logger,
    jwtAccessSecret: ACCESS_SECRET,
    jwtRefreshSecret: REFRESH_SECRET,
    isProd: false,
  });

  const httpServer = http.createServer(app);
  const io = createIO(httpServer, {
    redis: redis as never,
    tokenService,
    presence,
    conversationService,
    pubClient: pubClient as never,
    subClient: subClient as never,
    webOrigin: 'http://localhost:3000',
    logger,
    onUserConnected: async (userId) => {
      await callService.handleUserReconnect(userId);
      const pending = await callService.getPendingIncomingForUser(userId);
      for (const call of pending) {
        emitter.toUser(userId, 'call:incoming', call);
      }
    },
    onUserOffline: (userId) => callService.handleUserDisconnect(userId),
    registerHandlers: registerRealtimeHandlers({
      redis: redis as never,
      messageService,
      callService,
      logger,
    }),
  });
  socketEmitter = createSocketEmitter(io);

  await new Promise<void>((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (httpServer.address() as AddressInfo).port;

  return {
    name,
    url: `http://127.0.0.1:${port}`,
    httpServer,
    io,
    redis,
    presence,
    pushService,
    callService,
    async close() {
      callService.stopAllTimers();
      await pushService.close?.();
      await closeIO(io);
      await presence.cleanupInstance();
      await Promise.allSettled([pubClient.quit(), subClient.quit(), redis.quit()]);
    },
  };
}

function connectSocket(url: string, token: string): Promise<ClientSocket> {
  return new Promise((resolve, reject) => {
    const sock = ioClient(url, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
    });
    const timer = setTimeout(() => {
      sock.disconnect();
      reject(new Error(`Socket connect timeout to ${url}`));
    }, 5_000);
    sock.once('connect', () => {
      clearTimeout(timer);
      resolve(sock);
    });
    sock.once('connect_error', (err) => {
      clearTimeout(timer);
      sock.disconnect();
      reject(err);
    });
  });
}

function waitForEvent<T = unknown>(
  socket: ClientSocket,
  event: string,
  timeoutMs = 5_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for socket event "${event}"`));
    }, timeoutMs);
    const handler = (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    };
    socket.once(event, handler);
  });
}

function extractCookies(header: unknown): string[] {
  if (Array.isArray(header)) return header.filter((v): v is string => typeof v === 'string');
  if (typeof header === 'string') return [header];
  return [];
}

async function signup(baseUrl: string, email: string, name: string) {
  const res = await request(baseUrl).post('/api/auth/register').send({
    email,
    name,
    password: 'StrongPassword!123',
    dpdpConsentAccepted: true,
    ageConfirmed18Plus: true,
  });
  expect(res.status).toBe(201);
  return {
    token: res.body.accessToken as string,
    cookies: extractCookies(res.headers['set-cookie']),
    user: res.body.user as { id: string; name: string },
  };
}

describe('Multi-instance horizontal scaling, chaos recovery, and security verification', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await connectDb(mongo.getUri());
    sharedRedisRoot = new RedisMock();
    nodeA = await createReplica('A', sharedRedisRoot);
    nodeB = await createReplica('B', sharedRedisRoot);
  }, 60_000);

  afterAll(async () => {
    await nodeA?.close();
    await nodeB?.close();
    await sharedRedisRoot?.quit();
    await disconnectDb();
    await mongo?.stop();
  });

  beforeEach(async () => {
    await sharedRedisRoot.flushall();
  });

  it('delivers real-time messages and full WebRTC call lifecycle across Node A and Node B with exact-once call history', async () => {
    const run = Date.now().toString(36);
    const alice = await signup(nodeA.url, `alice-${run}@example.test`, 'Alice');
    const bob = await signup(nodeB.url, `bob-${run}@example.test`, 'Bob');

    const convRes = await request(nodeA.url)
      .post('/api/conversations/direct')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ userId: bob.user.id });
    expect([200, 201]).toContain(convRes.status);
    const convId = convRes.body.id as string;

    const sockA = await connectSocket(nodeA.url, alice.token);
    const sockB = await connectSocket(nodeB.url, bob.token);

    try {
      // 1. Cross-instance message fanout: Node A -> Node B
      const incomingMsgP = waitForEvent<{ conversationId: string; text: string }>(
        sockB,
        'message:new',
      );
      const sendAck = await new Promise<{ ok: boolean; message?: { id: string } }>((resolve) => {
        sockA.emit(
          'message:send',
          { conversationId: convId, clientId: crypto.randomUUID(), text: 'hello across replicas' },
          resolve,
        );
      });
      expect(sendAck.ok).toBe(true);
      const receivedMsg = await incomingMsgP;
      expect(receivedMsg.conversationId).toBe(convId);
      expect(receivedMsg.text).toBe('hello across replicas');

      // 2. Cross-instance call invite on Node A -> call:incoming on Node B
      const incomingCallP = waitForEvent<{ callId: string; connectedAt: string | null }>(
        sockB,
        'call:incoming',
      );
      const inviteAck = await new Promise<{ ok: boolean; call?: { callId: string } }>((resolve) => {
        sockA.emit('call:invite', { conversationId: convId, kind: 'video' }, resolve);
      });
      expect(inviteAck.ok).toBe(true);
      const callId = inviteAck.call!.callId;

      const incomingCall = await incomingCallP;
      expect(incomingCall.callId).toBe(callId);
      expect(incomingCall.connectedAt).toBeNull();

      // Both Node A and Node B see the same active call via Redis
      const [activeA, activeB] = await Promise.all([
        request(nodeA.url)
          .get(`/api/calls/active/${convId}`)
          .set('Authorization', `Bearer ${alice.token}`),
        request(nodeB.url)
          .get(`/api/calls/active/${convId}`)
          .set('Authorization', `Bearer ${bob.token}`),
      ]);
      expect(activeA.status).toBe(200);
      expect(activeB.status).toBe(200);
      expect(activeA.body.call?.callId).toBe(callId);
      expect(activeB.body.call?.callId).toBe(callId);

      // 3. Bob accepts on Node B -> Alice on Node A receives participant-joined + offer/answer relay
      const joinedOnAP = waitForEvent<{
        callId: string;
        participant: { userId: string };
      }>(sockA, 'call:participant-joined');
      const acceptAck = await new Promise<{ ok: boolean }>((resolve) => {
        sockB.emit('call:accept', { callId }, resolve);
      });
      expect(acceptAck.ok).toBe(true);
      const joined = await joinedOnAP;
      expect(joined.callId).toBe(callId);
      expect(joined.participant.userId).toBe(bob.user.id);

      const offerOnBP = waitForEvent<{
        callId: string;
        fromUserId: string;
        sdp: { type: string; sdp?: string };
      }>(sockB, 'call:offer');
      sockA.emit('call:offer', {
        callId,
        toUserId: bob.user.id,
        sdp: { type: 'offer', sdp: 'v=0-fake-offer' },
      });
      const offer = await offerOnBP;
      expect(offer.fromUserId).toBe(alice.user.id);
      expect(offer.sdp.sdp).toBe('v=0-fake-offer');

      // 4. Concurrent call:end from BOTH Node A and Node B produces exactly ONE call history entry
      const endedOnAP = waitForEvent<{ callId: string }>(sockA, 'call:ended');
      const endedOnBP = waitForEvent<{ callId: string }>(sockB, 'call:ended');
      const historyMsgP = waitForEvent<{ type: string; callInfo?: { callId: string } }>(
        sockB,
        'message:new',
      );
      sockA.emit('call:end', { callId });
      sockB.emit('call:end', { callId });
      await Promise.all([endedOnAP, endedOnBP, historyMsgP]);
      await new Promise((r) => setTimeout(r, 150));

      const callHistoryCount = await Message.countDocuments({
        conversationId: convId,
        type: 'call',
      });
      expect(callHistoryCount).toBe(1);

      const afterEndB = await request(nodeB.url)
        .get(`/api/calls/active/${convId}`)
        .set('Authorization', `Bearer ${bob.token}`);
      expect(afterEndB.body.call).toBeNull();
    } finally {
      sockA.disconnect();
      sockB.disconnect();
    }
  });

  it('preserves active call when a participant disconnects from Node A and reconnects to Node B within grace window', async () => {
    const run = `${Date.now().toString(36)}-reconn`;
    const alice = await signup(nodeA.url, `alice-${run}@example.test`, 'Alice');
    const bob = await signup(nodeB.url, `bob-${run}@example.test`, 'Bob');

    const convRes = await request(nodeA.url)
      .post('/api/conversations/direct')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ userId: bob.user.id });
    const convId = convRes.body.id as string;

    const sockA1 = await connectSocket(nodeA.url, alice.token);
    const sockB = await connectSocket(nodeB.url, bob.token);
    let sockA2: ClientSocket | null = null;

    try {
      const inv = await new Promise<{ ok: boolean; call?: { callId: string } }>((resolve) => {
        sockA1.emit('call:invite', { conversationId: convId, kind: 'audio' }, resolve);
      });
      const callId = inv.call!.callId;
      await new Promise((resolve) => sockB.emit('call:accept', { callId }, resolve));

      // Alice drops from Node A and reconnects on Node B
      sockA1.disconnect();
      await new Promise((r) => setTimeout(r, 150));
      sockA2 = await connectSocket(nodeB.url, alice.token);
      await new Promise((r) => setTimeout(r, 150));

      const active = await nodeB.callService.getActiveForConversation(convId);
      expect(active?.callId).toBe(callId);
      expect(active?.connectedAt).not.toBeNull();
      expect(active?.participants.some((p) => p.userId === alice.user.id)).toBe(true);

      await nodeB.callService.leave(alice.user.id, callId);
    } finally {
      sockA1.disconnect();
      sockA2?.disconnect();
      sockB.disconnect();
    }
  });

  it('routes SSE push notifications, pending call replay, call dismiss, and disconnect across Node A -> Node B via Redis Pub/Sub', async () => {
    const run = `${Date.now().toString(36)}-sse`;
    const bob = await signup(nodeB.url, `bob-${run}@example.test`, 'Bob');

    const receivedOnB: Array<Record<string, string>> = [];
    let disconnectedOnB = false;

    const unsub1 = nodeB.pushService.subscribeNativeStream(
      bob.user.id,
      (data) => receivedOnB.push(data),
      () => {
        disconnectedOnB = true;
      },
    );

    // Wait briefly for Redis HSET count propagation
    await new Promise((r) => setTimeout(r, 40));

    // 1. Node A notifies Bob (who has zero local listeners on Node A) -> Node B receives over Pub/Sub
    await nodeA.pushService.notifyUser(bob.user.id, {
      type: 'message',
      title: 'Alice',
      body: 'Cross-node SSE message',
      url: '/chat/123',
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(receivedOnB.some((e) => e.type === 'message' && e.body === 'Cross-node SSE message')).toBe(
      true,
    );

    // 2. Node A emits call_invite -> persisted in Redis so a brand-new SSE stream on Node B replays it
    await nodeA.pushService.notifyUser(bob.user.id, {
      type: 'call_invite',
      title: 'Incoming audio call',
      body: 'Alice is calling',
      url: '/chat/123',
      callId: 'call-cluster-99',
      callerName: 'Alice',
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(receivedOnB.some((e) => e.type === 'call_invite' && e.callId === 'call-cluster-99')).toBe(
      true,
    );

    const replayed: Array<Record<string, string>> = [];
    const unsub2 = nodeB.pushService.subscribeNativeStream(bob.user.id, (d) => replayed.push(d));
    await new Promise((r) => setTimeout(r, 60));
    expect(replayed.some((e) => e.callId === 'call-cluster-99')).toBe(true);
    unsub2();

    // 3. Node A clears pending call -> Node B receives call_dismiss
    nodeA.pushService.clearPendingCall('call-cluster-99', [bob.user.id]);
    await new Promise((r) => setTimeout(r, 60));
    expect(receivedOnB.some((e) => e.type === 'call_dismiss' && e.callId === 'call-cluster-99')).toBe(
      true,
    );

    // 4. Node A disconnects streams (e.g., logout/revoke) -> Node B closes SSE stream
    nodeA.pushService.disconnectNativeStreams(bob.user.id);
    await new Promise((r) => setTimeout(r, 60));
    expect(disconnectedOnB).toBe(true);
    unsub1();
  });

  it('enforces distributed sweep leases and replica-scoped presence cleanup without affecting sibling replicas', async () => {
    // 1. Distributed sweep lease: only 1 of 2 replicas wins per window
    const [wonA, wonB] = await Promise.all([
      acquireRedisLease(nodeA.redis as never, 'sweep:ephemeral', 4_500),
      acquireRedisLease(nodeB.redis as never, 'sweep:ephemeral', 4_500),
    ]);
    expect(Number(wonA) + Number(wonB)).toBe(1);

    // 2. Presence cleanup only subtracts the shutting-down replica's sockets
    const userId = '507f1f77bcf86cd799439011';
    await nodeA.presence.connect(userId);
    await nodeB.presence.connect(userId);
    expect(Number(await sharedRedisRoot.hget(PRESENCE_COUNTS_KEY, userId))).toBe(2);

    await nodeA.presence.cleanupInstance();
    expect(Number(await sharedRedisRoot.hget(PRESENCE_COUNTS_KEY, userId))).toBe(1);
    expect((await nodeB.presence.isOnline([userId]))[userId]).toBe(true);

    await nodeB.presence.cleanupInstance();
    expect(await sharedRedisRoot.hget(PRESENCE_COUNTS_KEY, userId)).toBeNull();
    expect((await nodeB.presence.isOnline([userId]))[userId]).toBe(false);
  });

  it('verifies operational readiness telemetry, refresh token reuse revocation, unauthorized socket rejection, E2EE ciphertext persistence, and transient Redis error resilience', async () => {
    // 1. Readiness endpoint includes Mongo, Redis, and non-sensitive runtime telemetry
    const readyRes = await request(nodeA.url).get('/api/health/ready');
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.ok).toBe(true);
    expect(readyRes.body.checks.mongodb.ok).toBe(true);
    expect(readyRes.body.checks.redis.ok).toBe(true);
    expect(typeof readyRes.body.runtime.rssMb).toBe('number');
    expect(typeof readyRes.body.runtime.heapUsedMb).toBe('number');
    expect(typeof readyRes.body.runtime.eventLoopLagP99Ms).toBe('number');

    // 2. Unauthorized Socket.IO connection is rejected
    await expect(connectSocket(nodeA.url, 'invalid.jwt.token')).rejects.toThrow();

    // 3. JWT refresh token reuse triggers family revocation
    const run = `${Date.now().toString(36)}-sec`;
    const alice = await signup(nodeA.url, `sec-alice-${run}@example.test`, 'SecAlice');
    const bob = await signup(nodeB.url, `sec-bob-${run}@example.test`, 'SecBob');
    const firstCookies = alice.cookies ?? [];
    expect(firstCookies.length).toBeGreaterThan(0);

    const refresh1 = await request(nodeA.url).post('/api/auth/refresh').set('Cookie', firstCookies);
    expect(refresh1.status).toBe(200);
    const secondCookies = extractCookies(refresh1.headers['set-cookie']);
    expect(secondCookies.length).toBeGreaterThan(0);

    // Replaying the already-rotated first refresh token on Node B must fail AND revoke the family
    const replay = await request(nodeB.url).post('/api/auth/refresh').set('Cookie', firstCookies);
    expect(replay.status).toBe(401);
    const afterRevoke = await request(nodeA.url)
      .post('/api/auth/refresh')
      .set('Cookie', secondCookies);
    expect(afterRevoke.status).toBe(401);

    // 4. E2EE message sent via Socket.IO stores ciphertext only (zero plaintext persisted in DB)
    const convRes = await request(nodeA.url)
      .post('/api/conversations/direct')
      .set('Authorization', `Bearer ${bob.token}`)
      .send({ userId: alice.user.id });
    expect([200, 201]).toContain(convRes.status);
    const convId = convRes.body.id as string;

    const sockBob = await connectSocket(nodeA.url, bob.token);
    try {
      const e2eeAck = await new Promise<{ ok: boolean; message?: { id: string } }>((resolve) => {
        sockBob.emit(
          'message:send',
          {
            conversationId: convId,
            clientId: crypto.randomUUID(),
            text: '',
            encryptedPayload: {
              version: 1,
              alg: 'ECDH-P256-HKDF-AES256GCM',
              senderDeviceId: 'dev-bob-1',
              senderPublicKeyJwk: {
                kty: 'EC',
                crv: 'P-256',
                x: 'aaaaaaaaaaaaaaaaaaaaaa',
                y: 'bbbbbbbbbbbbbbbbbbbbbb',
              },
              recipientDeviceId: 'dev-alice-1',
              recipientPublicKeyJwk: {
                kty: 'EC',
                crv: 'P-256',
                x: 'cccccccccccccccccccccc',
                y: 'dddddddddddddddddddddd',
              },
              saltB64: 'MTIzNDU2Nzg5MDEyMzQ1Ng==',
              ivB64: 'MTIzNDU2Nzg5MDEy',
              ciphertextB64: 'U2FsdGVkX19jaXBoZXJ0ZXh0T25seQ==',
            },
          },
          resolve,
        );
      });
      expect(e2eeAck.ok).toBe(true);
      const stored = await Message.findById(e2eeAck.message!.id).lean();
      expect(stored?.text).toBe('');
      expect(stored?.encryptedPayload?.ciphertextB64).toBe('U2FsdGVkX19jaXBoZXJ0ZXh0T25seQ==');
      expect(stored?.encryptedPayload?.version).toBe(1);
    } finally {
      sockBob.disconnect();
    }

    // 5. Transient Redis failure in acquireRedisLease fails closed cleanly without unhandled crash
    const brokenRedis = {
      set: async () => {
        throw new Error('ECONNRESET');
      },
    };
    expect(await acquireRedisLease(brokenRedis as never, 'sweep:chaos', 1000)).toBe(false);
  });

  it('connects statelessly via WebSocket-only transport through a non-sticky round-robin load balancer across two replicas with zero Session ID unknown errors (C-4)', async () => {
    const targets = [
      { port: (nodeA.httpServer.address() as AddressInfo).port, name: 'A' },
      { port: (nodeB.httpServer.address() as AddressInfo).port, name: 'B' },
    ];
    let rrHttp = 0;
    let rrWs = 0;
    const hitReplicas = new Set<string>();
    const pollingErrors: Array<{ status: number; body: string }> = [];

    const lbServer = http.createServer((req, res) => {
      const target = targets[rrHttp++ % targets.length]!;
      hitReplicas.add(`http:${target.name}`);
      const proxyReq = http.request(
        {
          hostname: '127.0.0.1',
          port: target.port,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (proxyRes) => {
          const chunks: Buffer[] = [];
          proxyRes.on('data', (c: Buffer) => chunks.push(c));
          proxyRes.on('end', () => {
            const bodyBuf = Buffer.concat(chunks);
            if ((proxyRes.statusCode ?? 200) >= 400 && (req.url ?? '').includes('transport=polling')) {
              pollingErrors.push({ status: proxyRes.statusCode ?? 0, body: bodyBuf.toString('utf8') });
            }
            res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
            res.end(bodyBuf);
          });
        },
      );
      proxyReq.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end('Bad Gateway');
      });
      req.pipe(proxyReq);
    });

    lbServer.on('upgrade', (req, clientSocket, head) => {
      const target = targets[rrWs++ % targets.length]!;
      hitReplicas.add(`ws:${target.name}`);
      const upstream = net.connect(target.port, '127.0.0.1', () => {
        const headerLines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          headerLines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        }
        upstream.write(`${headerLines.join('\r\n')}\r\n\r\n`);
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });

    await new Promise<void>((resolve) => lbServer.listen(0, '127.0.0.1', () => resolve()));
    const lbUrl = `http://127.0.0.1:${(lbServer.address() as AddressInfo).port}`;
    const lbSockets: ClientSocket[] = [];

    try {
      const run = `${Date.now().toString(36)}-lb`;
      const alice = await signup(lbUrl, `lb-alice-${run}@example.test`, 'LB Alice');
      const bob = await signup(lbUrl, `lb-bob-${run}@example.test`, 'LB Bob');
      const convRes = await request(lbUrl)
        .post('/api/conversations/direct')
        .set('Authorization', `Bearer ${alice.token}`)
        .send({ userId: bob.user.id });
      expect([200, 201]).toContain(convRes.status);
      const convId = convRes.body.id as string;

      // 1. Confirm non-sticky LB breaks HTTP long-polling with 400 "Session ID unknown".
      const openPoll = await request(lbUrl).get('/socket.io/?EIO=4&transport=polling');
      expect(openPoll.status).toBe(200);
      const sidMatch = /"sid":"([^"]+)"/.exec(openPoll.text);
      expect(sidMatch?.[1]).toBeTruthy();
      const followUpPoll = await request(lbUrl).get(
        `/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sidMatch![1]!)}`,
      );
      expect(followUpPoll.status).toBe(400);
      expect(followUpPoll.text).toContain('Session ID unknown');
      expect(pollingErrors.length).toBeGreaterThanOrEqual(1);

      // 2. Connect 6 WebSocket-only clients through the same non-sticky LB -> 100% succeed across BOTH replicas.
      const wsErrors: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const token = i % 2 === 0 ? alice.token : bob.token;
        const sock = ioClient(lbUrl, {
          auth: { token },
          transports: ['websocket'],
          upgrade: false,
          reconnection: false,
        });
        sock.on('connect_error', (err) => wsErrors.push(err.message));
        lbSockets.push(sock);
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`WS LB client ${i} timeout`)), 5_000);
          sock.once('connect', () => {
            clearTimeout(timer);
            resolve();
          });
          sock.once('connect_error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
      }
      expect(wsErrors).toEqual([]);
      expect(hitReplicas.has('ws:A')).toBe(true);
      expect(hitReplicas.has('ws:B')).toBe(true);

      // 3. Cross-replica messaging works cleanly through the non-sticky LB.
      const sockAliceOnA = lbSockets[0]!;
      const sockBobOnB = lbSockets[1]!;
      const receivedP = waitForEvent<{ text: string }>(sockBobOnB, 'message:new');
      const ack = await new Promise<{ ok: boolean }>((resolve) => {
        sockAliceOnA.emit(
          'message:send',
          { conversationId: convId, clientId: crypto.randomUUID(), text: 'stateless-lb-ok' },
          resolve,
        );
      });
      expect(ack.ok).toBe(true);
      expect((await receivedP).text).toBe('stateless-lb-ok');
    } finally {
      for (const s of lbSockets) s.disconnect();
      await new Promise<void>((resolve) => lbServer.close(() => resolve()));
    }
  });
});
