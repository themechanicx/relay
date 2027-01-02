import http from 'node:http';
import type { AddressInfo } from 'node:net';
import RedisMock from 'ioredis-mock';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import pino from 'pino';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startServer } from '../src/bootstrap.js';
import type { AppConfig } from '../src/config.js';
import { PRESENCE_COUNTS_KEY } from '../src/realtime/presence.js';

function makeConfig(port: number, mongoUrl: string): AppConfig {
  return {
    NODE_ENV: 'test',
    PORT: port,
    USE_IN_MEMORY_DB: false,
    MONGO_URL: mongoUrl,
    REDIS_URL: 'redis://127.0.0.1:6379',
    JWT_ACCESS_SECRET: 'shutdown-test-access-secret-1234567890',
    JWT_REFRESH_SECRET: 'shutdown-test-refresh-secret-0987654321',
    WEB_ORIGIN: 'http://localhost:3000',
    DEMO_BOT_ENABLED: false,
    TRUST_PROXY: 0,
  };
}

function openSseStream(
  baseUrl: string,
  streamToken: string,
): Promise<{
  connected: true;
  ended: Promise<void>;
  events: Array<Record<string, string>>;
  abort: () => void;
}> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(`${baseUrl}/api/push/stream`);
    let resolved = false;
    let buf = '';
    const events: Array<Record<string, string>> = [];
    let endResolve!: () => void;
    const ended = new Promise<void>((r) => {
      endResolve = r;
    });

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: 'GET',
        headers: {
          Authorization: `Bearer ${streamToken}`,
          Accept: 'text/event-stream',
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`Unexpected SSE status ${res.statusCode}`));
          return;
        }
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buf += chunk;
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? '';
          for (const line of lines) {
            if (!resolved && line.includes('connected')) {
              resolved = true;
              resolve({
                connected: true,
                ended,
                events,
                abort: () => req.destroy(),
              });
            } else if (line.startsWith('data:')) {
              try {
                events.push(JSON.parse(line.slice(5).trim()) as Record<string, string>);
              } catch {
                // Ignore non-JSON lines.
              }
            }
          }
        });
        res.on('end', endResolve);
        res.on('close', endResolve);
        res.on('error', () => endResolve());
      },
    );
    req.on('error', (err) => {
      if (!resolved) reject(err);
      else endResolve();
    });
    req.end();
  });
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

describe('Graceful SIGTERM shutdown with active SSE streams (C-1)', () => {
  let mongo: MongoMemoryServer;
  let sharedRedis: InstanceType<typeof RedisMock>;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    sharedRedis = new RedisMock();
  }, 60_000);

  afterAll(async () => {
    await sharedRedis?.quit();
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
    await mongo?.stop();
  });

  it('closes local SSE streams before HTTP/Socket.IO drain, exits 0 without timeout, cleans presence, and preserves sibling replica', async () => {
    const logger = pino({ level: 'silent' });
    const mongoUrl = mongo.getUri();
    const exitA = vi.fn();
    const exitB = vi.fn();

    const makeReplicaDeps = (exitFn: (code: number) => void) => ({
      config: makeConfig(0, mongoUrl),
      logger,
      connectDb: async (url: string) => {
        if (mongoose.connection.readyState === 0) {
          await mongoose.connect(url);
        }
        return mongoose;
      },
      // Keep shared mongoose connection alive when Replica A shuts down so sibling Replica B stays healthy.
      disconnectDb: async () => undefined,
      createRedisClient: () => sharedRedis.duplicate() as never,
      disconnectRedis: async () => undefined,
      exit: exitFn,
    });

    const nodeA = await startServer(makeReplicaDeps(exitA));
    const nodeB = await startServer(makeReplicaDeps(exitB));
    const urlA = `http://127.0.0.1:${(nodeA.httpServer.address() as AddressInfo).port}`;
    const urlB = `http://127.0.0.1:${(nodeB.httpServer.address() as AddressInfo).port}`;

    let sockA: ClientSocket | null = null;
    let sockB: ClientSocket | null = null;
    let sseA: Awaited<ReturnType<typeof openSseStream>> | null = null;
    let sseB: Awaited<ReturnType<typeof openSseStream>> | null = null;

    try {
      const reg = await request(urlA)
        .post('/api/auth/register')
        .send({
          email: `sse-shutdown-${Date.now()}@example.test`,
          name: 'Shutdown Tester',
          password: 'StrongPassword!123',
        })
        .expect(201);
      const token = reg.body.accessToken as string;
      const userId = reg.body.user.id as string;

      const streamTokenRes = await request(urlA)
        .post('/api/push/native-stream-token')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      const streamToken = streamTokenRes.body.streamToken as string;

      // Connect BOTH Socket.IO and SSE to BOTH Replica A and Replica B.
      [sockA, sockB, sseA, sseB] = await Promise.all([
        connectSocket(urlA, token),
        connectSocket(urlB, token),
        openSseStream(urlA, streamToken),
        openSseStream(urlB, streamToken),
      ]);

      // Wait briefly for socket presence increments.
      await new Promise((r) => setTimeout(r, 150));
      expect(Number(await sharedRedis.hget(PRESENCE_COUNTS_KEY, userId))).toBe(2);

      const sockADisconnected = new Promise<void>((resolve) => {
        sockA!.once('disconnect', () => resolve());
      });

      // Trigger graceful shutdown on Replica A while SSE stream A + WebSocket A are active.
      const startedMs = Date.now();
      await nodeA.shutdown('SIGTERM');
      const elapsedMs = Date.now() - startedMs;

      // Must exit 0 quickly (well before 10s forceTimer).
      expect(exitA).toHaveBeenCalledTimes(1);
      expect(exitA).toHaveBeenCalledWith(0);
      expect(elapsedMs).toBeLessThan(3_000);

      // Replica A's active SSE stream & WebSocket ended cleanly.
      await Promise.all([sseA.ended, sockADisconnected]);
      expect(sockA.connected).toBe(false);

      // Wait briefly for Replica A's presence decrement / cleanup.
      await new Promise((r) => setTimeout(r, 100));
      expect(Number(await sharedRedis.hget(PRESENCE_COUNTS_KEY, userId))).toBe(1);

      // Sibling Replica B's Socket.IO connection MUST remain connected (replica isolation preserved).
      expect(sockB.connected).toBe(true);

      // Sibling Replica B's SSE stream MUST remain alive and receive a test push event.
      await request(urlB)
        .post('/api/push/test')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      await new Promise((r) => setTimeout(r, 100));
      expect(sseB.events.some((e) => e.type === 'test')).toBe(true);
    } finally {
      sseA?.abort();
      sseB?.abort();
      sockA?.disconnect();
      sockB?.disconnect();
      await nodeB.shutdown('SIGTERM');
      expect(exitB).toHaveBeenCalledWith(0);
    }
  });
});
