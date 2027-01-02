#!/usr/bin/env node
/**
 * Two-instance real-infrastructure staging soak & failover validation harness for AllGood.
 *
 * Modes:
 *  1. Option B — Two local compiled production backend instances connected to real staging MongoDB Atlas + real staging Redis:
 *     STAGING_MONGO_URL="mongodb+srv://.../allgood_staging" STAGING_REDIS_URL="rediss://..." \
 *       node scripts/load-test/staging-soak.mjs --spawn-two-local --out staging-soak-report.json
 *     (Also loads gitignored `.env.staging` from repo root if env vars are not already exported.)
 *
 *  2. Option A — Two deployed remote staging instances:
 *     LOAD_TEST_ALLOW_REMOTE=1 node scripts/load-test/staging-soak.mjs \
 *       --node-a https://staging-a.example.com --node-b https://staging-b.example.com --out staging-soak-report.json
 *
 * Safety Guarantees (verified before any connection or destructive step):
 *  - Hard-blocks production hosts even if LOAD_TEST_ALLOW_REMOTE=1 is set.
 *  - Refuses STAGING_MONGO_URL unless the database path explicitly identifies a non-production
 *    staging/soak/test database (never empty, never `allgood`, `relay`, `prod`, or `production`).
 *  - Refuses to proceed if STAGING_MONGO_URL === MONGO_URL or STAGING_REDIS_URL === REDIS_URL.
 *  - Never prints credentials or connection strings in stdout, stderr, or JSON reports.
 *  - Uses ONLY synthetic `soak-<runId>-*@example.test` accounts and deletes & verifies erasure on exit.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../..');
const serverDir = path.resolve(__dirname, '../../apps/server');
const requireFromServer = createRequire(path.join(serverDir, 'package.json'));
const { io: ioClient } = requireFromServer('socket.io-client');
const { Redis } = requireFromServer('ioredis');
const mongoose = requireFromServer('mongoose');

const BLOCKED_PRODUCTION_HOSTS = new Set([
  'relay-server-dq37.onrender.com',
  'allgood-chat.vercel.app',
  'allgood.chat',
  'www.allgood.chat',
]);

const BLOCKED_PROD_DB_NAMES = new Set(['', 'allgood', 'relay', 'prod', 'production', 'test', 'admin', 'local']);

const ALLOWED_STAGING_ENV_KEYS = new Set([
  'STAGING_MONGO_URL',
  'STAGING_REDIS_URL',
  'STAGING_JWT_ACCESS_SECRET',
  'STAGING_JWT_REFRESH_SECRET',
]);

function loadDotEnvStagingIfPresent() {
  const envPath = path.join(repoRoot, '.env.staging');
  if (!fs.existsSync(envPath)) return false;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!ALLOWED_STAGING_ENV_KEYS.has(key)) continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
  return true;
}

function parseArgs(argv) {
  const args = {
    nodeA: null,
    nodeB: null,
    spawnTwoLocal: false,
    preflight: false,
    pairs: 6,
    out: null,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--node-a' && argv[i + 1]) args.nodeA = argv[++i].replace(/\/$/, '');
    else if (a === '--node-b' && argv[i + 1]) args.nodeB = argv[++i].replace(/\/$/, '');
    else if (a === '--spawn-two-local') args.spawnTwoLocal = true;
    else if (a === '--preflight') args.preflight = true;
    else if (a === '--pairs' && argv[i + 1]) {
      args.pairs = Math.max(3, Number.parseInt(argv[++i], 10) || 6);
    } else if (a === '--out' && argv[i + 1]) {
      args.out = argv[++i];
    }
  }
  return args;
}

function assertSafeUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  if (BLOCKED_PRODUCTION_HOSTS.has(host)) {
    throw new Error(`SAFETY BLOCK: Refusing to run staging soak against production host "${host}".`);
  }
  const isLocal = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (!isLocal && process.env.LOAD_TEST_ALLOW_REMOTE !== '1') {
    throw new Error(`Refusing to target remote host "${host}" without LOAD_TEST_ALLOW_REMOTE=1.`);
  }
}

function validateStagingInfraUrls(mongoUrl, redisUrl) {
  if (!mongoUrl || !redisUrl) {
    throw new Error(
      'STAGING_MONGO_URL and STAGING_REDIS_URL are required for --spawn-two-local (set in shell or gitignored .env.staging).',
    );
  }
  if (process.env.MONGO_URL && mongoUrl === process.env.MONGO_URL) {
    throw new Error('SAFETY BLOCK: STAGING_MONGO_URL must not match MONGO_URL.');
  }
  if (process.env.REDIS_URL && redisUrl === process.env.REDIS_URL) {
    throw new Error('SAFETY BLOCK: STAGING_REDIS_URL must not match REDIS_URL.');
  }

  let parsedMongo;
  let parsedRedis;
  try {
    parsedMongo = new URL(mongoUrl);
  } catch {
    throw new Error('STAGING_MONGO_URL is not a valid MongoDB URI.');
  }
  try {
    parsedRedis = new URL(redisUrl);
  } catch {
    throw new Error('STAGING_REDIS_URL is not a valid Redis URI.');
  }

  if (parsedMongo.protocol !== 'mongodb:' && parsedMongo.protocol !== 'mongodb+srv:') {
    throw new Error('STAGING_MONGO_URL must use mongodb:// or mongodb+srv://');
  }
  const dbName = parsedMongo.pathname.replace(/^\/+/, '').trim().toLowerCase();
  if (BLOCKED_PROD_DB_NAMES.has(dbName) || !/(staging|soak|sandbox|dev)/.test(dbName)) {
    throw new Error(
      `SAFETY BLOCK: STAGING_MONGO_URL database name "${dbName || '(empty)'}" must explicitly include "staging", "soak", "sandbox", or "dev" (e.g., /allgood_staging) to guarantee production DB isolation.`,
    );
  }
  if (parsedRedis.protocol !== 'redis:' && parsedRedis.protocol !== 'rediss:') {
    throw new Error('STAGING_REDIS_URL must use redis:// or rediss://');
  }

  return {
    mongoHostRedacted: parsedMongo.hostname,
    mongoDbName: dbName,
    redisHostRedacted: parsedRedis.hostname,
    redisTls: parsedRedis.protocol === 'rediss:',
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

async function apiJson(baseUrl, route, opts = {}) {
  const headers = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.clientIp) headers['X-Forwarded-For'] = opts.clientIp;
  const t0 = performance.now();
  try {
    const res = await fetch(`${baseUrl}${route}`, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: res.ok, status: res.status, ms: performance.now() - t0, json };
  } catch (err) {
    return {
      ok: false,
      status: 'NET_ERR',
      ms: performance.now() - t0,
      error: err instanceof Error ? err.message : String(err),
      json: null,
    };
  }
}

function connectSocket(baseUrl, token, clientIp) {
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const sock = ioClient(baseUrl, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: clientIp ? { 'X-Forwarded-For': clientIp } : undefined,
    });
    const timer = setTimeout(() => {
      sock.disconnect();
      reject(new Error(`Socket connect timeout to ${baseUrl}`));
    }, 10_000);
    sock.once('connect', () => {
      clearTimeout(timer);
      resolve({ socket: sock, connectMs: Math.round((performance.now() - t0) * 100) / 100 });
    });
    sock.once('connect_error', (err) => {
      clearTimeout(timer);
      sock.disconnect();
      reject(err);
    });
  });
}

function waitEvent(sock, event, timeoutMs = 8_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.off(event, handler);
      reject(new Error(`Timed out waiting for ${event}`));
    }, timeoutMs);
    const handler = (payload) => {
      clearTimeout(timer);
      resolve(payload);
    };
    sock.once(event, handler);
  });
}

async function waitForReady(baseUrl, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await apiJson(baseUrl, '/api/health/ready');
    if (r.ok && r.json?.ok) return r.json;
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error(`Instance at ${baseUrl} did not become ready within ${timeoutMs}ms`);
}

function createInterruptibleTcpProxy(targetHost, targetPort) {
  const sockets = new Set();
  let blocked = false;
  const server = net.createServer((clientSock) => {
    if (blocked) {
      clientSock.destroy();
      return;
    }
    const upstream = net.connect(targetPort, targetHost);
    sockets.add(clientSock);
    sockets.add(upstream);
    const cleanup = () => {
      sockets.delete(clientSock);
      sockets.delete(upstream);
      clientSock.destroy();
      upstream.destroy();
    };
    clientSock.on('error', cleanup);
    upstream.on('error', cleanup);
    clientSock.on('close', cleanup);
    upstream.on('close', cleanup);
    clientSock.pipe(upstream);
    upstream.pipe(clientSock);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        sever() {
          blocked = true;
          for (const s of Array.from(sockets)) s.destroy();
          sockets.clear();
        },
        restore() {
          blocked = false;
        },
        close() {
          blocked = true;
          for (const s of Array.from(sockets)) s.destroy();
          sockets.clear();
          return new Promise((res) => server.close(() => res()));
        },
      });
    });
  });
}

function spawnCompiledReplica(port, mongoUrl, redisUrl) {
  // Strict allowlisted environment so no production MONGO_URL, REDIS_URL, R2_*, VAPID_*,
  // FIREBASE_*, or GOOGLE_CLIENT_ID shell variables can ever leak into staging replicas.
  const isolatedEnv = {
    PATH: process.env.PATH ?? '',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.COMSPEC ? { COMSPEC: process.env.COMSPEC } : {}),
    ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
    ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    ...(process.env.USERPROFILE ? { USERPROFILE: process.env.USERPROFILE } : {}),
    NODE_ENV: 'production',
    PORT: String(port),
    USE_IN_MEMORY_DB: 'false',
    MONGO_URL: mongoUrl,
    REDIS_URL: redisUrl,
    TRUST_PROXY: '1',
    DEMO_BOT_ENABLED: 'false',
    WEB_ORIGIN: 'http://localhost:3000',
    JWT_ACCESS_SECRET:
      process.env.STAGING_JWT_ACCESS_SECRET ||
      'staging-soak-access-secret-at-least-32-chars-non-prod!!',
    JWT_REFRESH_SECRET:
      process.env.STAGING_JWT_REFRESH_SECRET ||
      'staging-soak-refresh-secret-at-least-32-chars-non-prod!!',
    UV_THREADPOOL_SIZE: '8',
  };
  const child = spawn(process.execPath, ['dist/index.js'], {
    cwd: serverDir,
    env: isolatedEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return child;
}

async function runReadOnlyPreflight() {
  const mongoUrl = process.env.STAGING_MONGO_URL;
  const redisUrl = process.env.STAGING_REDIS_URL;
  const infra = validateStagingInfraUrls(mongoUrl, redisUrl);

  // 1. Read-only MongoDB Atlas ping + database-name confirmation (0 writes)
  const mongoConn = mongoose.createConnection();
  let mongoOk = false;
  let mongoLatencyMs = null;
  let activeDbName = null;
  let mongoError = null;
  try {
    const t0 = performance.now();
    await mongoConn.openUri(mongoUrl, { maxPoolSize: 2, serverSelectionTimeoutMS: 10_000 });
    const ping = await mongoConn.db.admin().ping();
    mongoLatencyMs = Math.round((performance.now() - t0) * 100) / 100;
    activeDbName = mongoConn.name;
    mongoOk = Boolean(ping?.ok === 1 && activeDbName.toLowerCase() === infra.mongoDbName);
  } catch (err) {
    mongoError = err instanceof Error ? err.message : 'MongoDB connection failed';
  } finally {
    await mongoConn.close().catch(() => undefined);
  }

  // 2. Read-only Redis PING confirmation (0 writes)
  const redis = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    connectTimeout: 10_000,
    enableReadyCheck: true,
    retryStrategy: () => null,
  });
  redis.on('error', () => undefined);
  let redisOk = false;
  let redisLatencyMs = null;
  let redisError = null;
  try {
    const t0 = performance.now();
    const pong = await redis.ping();
    redisLatencyMs = Math.round((performance.now() - t0) * 100) / 100;
    redisOk = typeof pong === 'string' && pong.toUpperCase() === 'PONG';
  } catch (err) {
    redisError = err instanceof Error ? err.message : 'Redis connection failed';
  } finally {
    await redis.quit().catch(() => redis.disconnect());
  }

  const report = {
    mode: 'read-only-preflight',
    preflightPassed: mongoOk && redisOk,
    writesPerformed: 0,
    deletesPerformed: 0,
    mongodb: {
      ok: mongoOk,
      host: infra.mongoHostRedacted,
      database: activeDbName ?? infra.mongoDbName,
      latencyMs: mongoLatencyMs,
      ...(mongoError ? { error: mongoError } : {}),
    },
    redis: {
      ok: redisOk,
      host: infra.redisHostRedacted,
      tls: infra.redisTls,
      latencyMs: redisLatencyMs,
      ...(redisError ? { error: redisError } : {}),
    },
  };
  console.log(JSON.stringify(report, null, 2));
  if (!report.preflightPassed) process.exitCode = 1;
}

async function terminateChildGracefully(child) {
  if (!child || child.exitCode !== null) {
    return { exitCode: child?.exitCode ?? null, signal: child?.signalCode ?? null, ms: 0 };
  }
  const t0 = performance.now();
  const exitP = new Promise((resolve) =>
    child.once('exit', (code, signal) => resolve({ code, signal })),
  );
  child.kill('SIGTERM');
  const outcome = await Promise.race([
    exitP,
    new Promise((resolve) => setTimeout(() => resolve({ code: 'TIMEOUT', signal: null }), 10_000)),
  ]);
  if (outcome.code === 'TIMEOUT') {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
  return {
    exitCode: outcome.code,
    signal: outcome.signal,
    ms: Math.round((performance.now() - t0) * 100) / 100,
  };
}

async function runRedisRecoveryCheck(redisUrl, runId, proxy, nodeA, nodeB) {
  const t0 = performance.now();
  if (proxy) {
    // Non-TLS redis:// path: sever live TCP tunnel for BOTH Node A & Node B directly!
    proxy.sever();
    await new Promise((r) => setTimeout(r, 1500));
    const degradedA = await apiJson(nodeA, '/api/health/ready');
    proxy.restore();
    await Promise.all([waitForReady(nodeA, 25_000), waitForReady(nodeB, 25_000)]);
    return {
      ok: degradedA.status === 503,
      mode: 'live-tcp-proxy-interruption',
      detectedDegraded503: degradedA.status === 503,
      recoveryMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  }

  // TLS rediss:// path: destroy live TCP stream on real staging Redis pub/sub client and verify auto-reconnect + resubscribe
  const pub = new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    connectTimeout: 10_000,
    enableReadyCheck: true,
    retryStrategy: (times) => Math.min(times * 200, 3_000),
  });
  const sub = pub.duplicate();
  const channel = `soak:recovery:${runId}`;
  try {
    await Promise.all([
      new Promise((res, rej) => {
        if (pub.status === 'ready') res();
        else pub.once('ready', res);
        pub.once('error', rej);
      }),
      sub.subscribe(channel),
    ]);

    // Simulate abrupt mid-flight socket drop on subscriber
    const reconnectedP = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Redis reconnect timeout')), 15_000);
      sub.once('ready', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    if (sub.stream && typeof sub.stream.destroy === 'function') {
      sub.stream.destroy(new Error('Simulated transient Redis socket drop'));
    } else {
      sub.disconnect(true);
    }
    await reconnectedP;
    await sub.subscribe(channel);

    const msgP = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Post-recovery pub/sub timeout')), 8_000);
      sub.once('message', (ch, msg) => {
        if (ch === channel) {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });
    await pub.publish(channel, `recovered-${runId}`);
    const received = await msgP;
    const pong = await pub.ping();
    return {
      ok: pong === 'PONG' && received === `recovered-${runId}`,
      mode: 'tls-stream-drop-auto-reconnect',
      pong,
      pubsubResumedAfterReconnect: received === `recovered-${runId}`,
      recoveryMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  } finally {
    await Promise.allSettled([sub.quit(), pub.quit()]);
  }
}

async function runMongoRecoveryCheck(mongoUrl) {
  const t0 = performance.now();
  const conn = mongoose.createConnection();
  try {
    await conn.openUri(mongoUrl, { maxPoolSize: 5, serverSelectionTimeoutMS: 8_000 });
    await conn.db.admin().ping();
    await conn.close();
    // Re-establish clean connection after disconnect
    const tRec = performance.now();
    await conn.openUri(mongoUrl, { maxPoolSize: 5, serverSelectionTimeoutMS: 8_000 });
    const ping = await conn.db.admin().ping();
    return {
      ok: Boolean(ping?.ok === 1),
      reconnectedMs: Math.round((performance.now() - tRec) * 100) / 100,
      totalCheckMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  } finally {
    await conn.close().catch(() => undefined);
  }
}

async function main() {
  loadDotEnvStagingIfPresent();
  const args = parseArgs(process.argv);
  if (args.preflight) {
    await runReadOnlyPreflight();
    return;
  }
  const runId = crypto.randomBytes(4).toString('hex');
  const password = 'StagingSoak!Password123';
  const wallStart = performance.now();

  let nodeA = args.nodeA;
  let nodeB = args.nodeB;
  let environment = 'staging-remote-two-instance';
  let infraSummary = null;
  let redisProxy = null;
  let childA = null;
  let childB = null;
  let effectiveRedisUrl = null;
  let mongoUrl = null;
  let rawRedisUrl = null;

  if (args.spawnTwoLocal) {
    mongoUrl = process.env.STAGING_MONGO_URL;
    rawRedisUrl = process.env.STAGING_REDIS_URL;
    infraSummary = validateStagingInfraUrls(mongoUrl, rawRedisUrl);
    environment = 'staging-real-infra-two-local-compiled-replicas';
    nodeA = 'http://127.0.0.1:4201';
    nodeB = 'http://127.0.0.1:4202';

    effectiveRedisUrl = rawRedisUrl;
    if (!infraSummary.redisTls) {
      const parsedR = new URL(rawRedisUrl);
      redisProxy = await createInterruptibleTcpProxy(
        parsedR.hostname,
        Number(parsedR.port || 6379),
      );
      const proxied = new URL(rawRedisUrl);
      proxied.hostname = '127.0.0.1';
      proxied.port = String(redisProxy.port);
      effectiveRedisUrl = proxied.toString();
    }

    childA = spawnCompiledReplica(4201, mongoUrl, effectiveRedisUrl);
    childB = spawnCompiledReplica(4202, mongoUrl, effectiveRedisUrl);
  } else {
    if (!nodeA || !nodeB) {
      throw new Error(
        'Provide --node-a and --node-b (or --spawn-two-local with STAGING_MONGO_URL & STAGING_REDIS_URL).',
      );
    }
    assertSafeUrl(nodeA);
    assertSafeUrl(nodeB);
  }

  const createdUsers = [];
  const sockets = [];
  const checks = {};

  try {
    const [readyA0, readyB0] = await Promise.all([waitForReady(nodeA), waitForReady(nodeB)]);
    checks.initialReadiness = {
      ok: Boolean(readyA0.ok && readyB0.ok),
      nodeA: {
        mongodbLatencyMs: readyA0.checks?.mongodb?.latencyMs,
        redisLatencyMs: readyA0.checks?.redis?.latencyMs,
        runtime: readyA0.runtime,
      },
      nodeB: {
        mongodbLatencyMs: readyB0.checks?.mongodb?.latencyMs,
        redisLatencyMs: readyB0.checks?.redis?.latencyMs,
        runtime: readyB0.runtime,
      },
    };

    // Provision synthetic user pairs across Node A and Node B
    const regLatencies = [];
    const pairs = [];
    for (let i = 0; i < args.pairs; i += 1) {
      const ipA = `198.51.100.${(i * 2 + 10) % 250}`;
      const ipB = `198.51.100.${(i * 2 + 11) % 250}`;
      const emailA = `soak-${runId}-a${i}@example.test`;
      const emailB = `soak-${runId}-b${i}@example.test`;
      const [regA, regB] = await Promise.all([
        apiJson(nodeA, '/api/auth/register', {
          method: 'POST',
          clientIp: ipA,
          body: {
            email: emailA,
            name: `SoakA ${i}`,
            password,
            dpdpConsentAccepted: true,
            ageConfirmed18Plus: true,
          },
        }),
        apiJson(nodeB, '/api/auth/register', {
          method: 'POST',
          clientIp: ipB,
          body: {
            email: emailB,
            name: `SoakB ${i}`,
            password,
            dpdpConsentAccepted: true,
            ageConfirmed18Plus: true,
          },
        }),
      ]);
      if (!regA.ok || !regB.ok) {
        throw new Error(`Registration failed on pair ${i}: A=${regA.status} B=${regB.status}`);
      }
      regLatencies.push(regA.ms, regB.ms);
      const userA = { id: regA.json.user.id, email: emailA, token: regA.json.accessToken, ip: ipA };
      const userB = { id: regB.json.user.id, email: emailB, token: regB.json.accessToken, ip: ipB };
      createdUsers.push(userA, userB);

      const conv = await apiJson(nodeA, '/api/conversations/direct', {
        method: 'POST',
        token: userA.token,
        clientIp: userA.ip,
        body: { userId: userB.id },
      });
      if (!conv.ok) throw new Error(`Conversation creation failed: ${conv.status}`);
      pairs.push({ a: userA, b: userB, convId: conv.json.id });
    }
    regLatencies.sort((a, b) => a - b);

    // 1. Cross-instance WebSocket connections + bidirectional message fanout + zero-duplicate check
    const wsConnectMs = [];
    for (const p of pairs) {
      const cA = await connectSocket(nodeA, p.a.token, p.a.ip);
      const cB = await connectSocket(nodeB, p.b.token, p.b.ip);
      p.sockA = cA.socket;
      p.sockB = cB.socket;
      wsConnectMs.push(cA.connectMs, cB.connectMs);
      sockets.push(p.sockA, p.sockB);
    }
    wsConnectMs.sort((a, b) => a - b);

    const fanoutLatencies = [];
    let duplicateMessages = 0;
    const fanoutStart = performance.now();
    await Promise.all(
      pairs.flatMap((p, idx) => [
        // Node A -> Node B
        (async () => {
          let count = 0;
          const clientId = crypto.randomUUID();
          const t0 = performance.now();
          const deliveredP = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('cross-node A->B timeout')), 8_000);
            p.sockB.on('message:new', (msg) => {
              if (msg?.clientId === clientId) {
                count += 1;
                if (count === 1) {
                  clearTimeout(timer);
                  resolve(performance.now() - t0);
                }
              }
            });
          });
          const ack = await new Promise((resolve) => {
            p.sockA.emit(
              'message:send',
              { conversationId: p.convId, clientId, text: `soak-AtoB-${idx}-${runId}` },
              resolve,
            );
          });
          if (!ack?.ok) throw new Error(`A->B message:send ack failed on pair ${idx}`);
          fanoutLatencies.push(await deliveredP);
          await new Promise((r) => setTimeout(r, 200));
          if (count > 1) duplicateMessages += count - 1;
        })(),
        // Node B -> Node A
        (async () => {
          let count = 0;
          const clientId = crypto.randomUUID();
          const t0 = performance.now();
          const deliveredP = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('cross-node B->A timeout')), 8_000);
            p.sockA.on('message:new', (msg) => {
              if (msg?.clientId === clientId) {
                count += 1;
                if (count === 1) {
                  clearTimeout(timer);
                  resolve(performance.now() - t0);
                }
              }
            });
          });
          const ack = await new Promise((resolve) => {
            p.sockB.emit(
              'message:send',
              { conversationId: p.convId, clientId, text: `soak-BtoA-${idx}-${runId}` },
              resolve,
            );
          });
          if (!ack?.ok) throw new Error(`B->A message:send ack failed on pair ${idx}`);
          fanoutLatencies.push(await deliveredP);
          await new Promise((r) => setTimeout(r, 200));
          if (count > 1) duplicateMessages += count - 1;
        })(),
      ]),
    );
    const fanoutDurationMs = performance.now() - fanoutStart;
    fanoutLatencies.sort((a, b) => a - b);
    checks.crossInstanceMessagingAndFanout = {
      ok: fanoutLatencies.length === pairs.length * 2 && duplicateMessages === 0,
      delivered: fanoutLatencies.length,
      expected: pairs.length * 2,
      duplicateMessages,
      wsConnectP50Ms: percentile(wsConnectMs, 50),
      wsConnectMaxMs: percentile(wsConnectMs, 100),
      fanoutLatencyMs: {
        p50: percentile(fanoutLatencies, 50),
        p95: percentile(fanoutLatencies, 95),
        p99: percentile(fanoutLatencies, 99),
        max: percentile(fanoutLatencies, 100),
      },
      throughputOpsPerSec: Math.round((fanoutLatencies.length / (fanoutDurationMs / 1000)) * 100) / 100,
    };

    // 2. Cross-instance WebRTC Call Signaling + Exact-Once Call History
    const callPair = pairs[0];
    const callT0 = performance.now();
    const incomingP = waitEvent(callPair.sockB, 'call:incoming');
    const inv = await new Promise((resolve) => {
      callPair.sockA.emit('call:invite', { conversationId: callPair.convId, kind: 'video' }, resolve);
    });
    if (!inv?.ok) throw new Error('Cross-instance call invite failed');
    const callId = inv.call.callId;
    await incomingP;

    const activeOnB = await apiJson(nodeB, `/api/calls/active/${callPair.convId}`, {
      token: callPair.b.token,
      clientIp: callPair.b.ip,
    });
    const acc = await new Promise((resolve) => {
      callPair.sockB.emit('call:accept', { callId }, resolve);
    });
    if (!acc?.ok) throw new Error('Cross-instance call accept failed');

    const offerP = waitEvent(callPair.sockB, 'call:offer');
    callPair.sockA.emit('call:offer', {
      callId,
      toUserId: callPair.b.id,
      sdp: { type: 'offer', sdp: 'v=0-staging-soak-offer' },
    });
    const offer = await offerP;

    const endA = waitEvent(callPair.sockA, 'call:ended');
    const endB = waitEvent(callPair.sockB, 'call:ended');
    callPair.sockA.emit('call:end', { callId });
    callPair.sockB.emit('call:end', { callId });
    await Promise.all([endA, endB]);
    await new Promise((r) => setTimeout(r, 400));

    const hist = await apiJson(nodeB, `/api/conversations/${callPair.convId}/messages`, {
      token: callPair.b.token,
      clientIp: callPair.b.ip,
    });
    const callHistoryEntries = (hist.json?.messages ?? []).filter(
      (m) => m.type === 'call' && m.callInfo?.callId === callId,
    );
    checks.crossInstanceCallSignaling = {
      ok:
        activeOnB.json?.call?.callId === callId &&
        offer?.sdp?.sdp === 'v=0-staging-soak-offer' &&
        callHistoryEntries.length === 1,
      activeSeenOnNodeB: activeOnB.json?.call?.callId === callId,
      offerRelayedCrossNode: offer?.sdp?.sdp === 'v=0-staging-soak-offer',
      callHistoryEntries: callHistoryEntries.length,
      cycleMs: Math.round((performance.now() - callT0) * 100) / 100,
    };

    // 3. Cross-instance SSE Live Push Delivery AND Redis Pending-Call Replay + Dismiss
    const ssePair = pairs[1];
    const tokRes = await apiJson(nodeB, '/api/push/native-stream-token', {
      method: 'POST',
      token: ssePair.b.token,
      clientIp: ssePair.b.ip,
    });
    let sseLiveDelivered = false;
    const sseLiveStart = performance.now();
    {
      const ac = new AbortController();
      const timeout = setTimeout(() => ac.abort(), 8_000);
      try {
        const streamRes = await fetch(`${nodeB}/api/push/stream`, {
          headers: {
            Authorization: `Bearer ${tokRes.json.streamToken}`,
            'X-Forwarded-For': ssePair.b.ip,
          },
          signal: ac.signal,
        });
        const reader = streamRes.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let triggered = false;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          if (!triggered && buf.includes(': connected')) {
            triggered = true;
            void apiJson(nodeA, '/api/push/test', {
              method: 'POST',
              token: ssePair.b.token,
              clientIp: ssePair.b.ip,
            });
          }
          if (buf.includes('data: ') && buf.includes('"type":"test"')) {
            sseLiveDelivered = true;
            ac.abort();
            break;
          }
        }
      } catch {
        // expected abort on success
      } finally {
        clearTimeout(timeout);
      }
    }
    const sseLiveMs = Math.round((performance.now() - sseLiveStart) * 100) / 100;

    // 3b. Pending-call replay across instances: invite on Node A (no SSE open yet) -> open SSE on Node B -> replay arrives -> end call on Node A -> call_dismiss arrives
    let sseReplayDelivered = false;
    let sseDismissDelivered = false;
    const replayInv = await new Promise((resolve) => {
      ssePair.sockA.emit('call:invite', { conversationId: ssePair.convId, kind: 'audio' }, resolve);
    });
    const replayCallId = replayInv?.call?.callId;
    await new Promise((r) => setTimeout(r, 250));
    {
      const ac = new AbortController();
      const timeout = setTimeout(() => ac.abort(), 8_000);
      try {
        const streamRes = await fetch(`${nodeB}/api/push/stream`, {
          headers: {
            Authorization: `Bearer ${tokRes.json.streamToken}`,
            'X-Forwarded-For': ssePair.b.ip,
          },
          signal: ac.signal,
        });
        const reader = streamRes.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let endedTriggered = false;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          if (!sseReplayDelivered && replayCallId && buf.includes(replayCallId) && buf.includes('"type":"call_invite"')) {
            sseReplayDelivered = true;
            if (!endedTriggered) {
              endedTriggered = true;
              ssePair.sockA.emit('call:end', { callId: replayCallId });
            }
          }
          if (sseReplayDelivered && buf.includes('"type":"call_dismiss"')) {
            sseDismissDelivered = true;
            ac.abort();
            break;
          }
        }
      } catch {
        // expected abort
      } finally {
        clearTimeout(timeout);
      }
    }
    checks.crossInstanceSsePushAndReplay = {
      ok: sseLiveDelivered && sseReplayDelivered && sseDismissDelivered,
      liveCrossNodePushDelivered: sseLiveDelivered,
      livePushLatencyMs: sseLiveMs,
      pendingCallReplayedOnNodeB: sseReplayDelivered,
      callDismissRoutedToNodeB: sseDismissDelivered,
    };

    // 4. Replica Restart, Active-Call Survival, Distributed Presence Cleanup & Post-Restart Messaging
    if (args.spawnTwoLocal && childA && childB) {
      const failPair = pairs[2];
      const inv2 = await new Promise((resolve) => {
        failPair.sockA.emit('call:invite', { conversationId: failPair.convId, kind: 'audio' }, resolve);
      });
      const failoverCallId = inv2.call.callId;
      await new Promise((resolve) => {
        failPair.sockB.emit('call:accept', { callId: failoverCallId }, resolve);
      });

      // Gracefully terminate Node A (SIGTERM)
      const shutdownResult = await terminateChildGracefully(childA);
      childA = null;

      // Reconnect User A to surviving Node B within 15s grace window
      const { socket: sockAFailover } = await connectSocket(nodeB, failPair.a.token, failPair.a.ip);
      sockets.push(sockAFailover);
      await new Promise((r) => setTimeout(r, 300));

      const survivingCall = await apiJson(nodeB, `/api/calls/active/${failPair.convId}`, {
        token: failPair.b.token,
        clientIp: failPair.b.ip,
      });

      // Verify distributed presence: User B (connected to Node B) is still online via Node B conversation list
      const convListA = await apiJson(nodeB, '/api/conversations', {
        token: failPair.a.token,
        clientIp: failPair.a.ip,
      });
      const convList = Array.isArray(convListA.json)
        ? convListA.json
        : (convListA.json?.conversations ?? []);
      const targetConv = convList.find((c) => c.id === failPair.convId);
      const targetMember = targetConv?.members?.find(
        (m) => (m.user?.id ?? m.id) === failPair.b.id,
      );
      const peerOnline = Boolean(targetMember?.user?.online ?? targetMember?.online);

      sockAFailover.emit('call:end', { callId: failoverCallId });

      // Respawn Node A and verify full cross-instance recovery after restart
      childA = spawnCompiledReplica(4201, mongoUrl, effectiveRedisUrl);
      const respawnStart = performance.now();
      await waitForReady(nodeA, 45_000);
      const respawnMs = Math.round((performance.now() - respawnStart) * 100) / 100;

      const { socket: sockARestarted } = await connectSocket(nodeA, failPair.a.token, failPair.a.ip);
      sockets.push(sockARestarted);
      await new Promise((r) => setTimeout(r, 300));
      const postRestartCid = crypto.randomUUID();
      const postRestartMsgP = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Post-restart message timeout')), 8_000);
        failPair.sockB.on('message:new', (msg) => {
          if (msg?.clientId === postRestartCid) {
            clearTimeout(timer);
            resolve(true);
          }
        });
      });
      await new Promise((resolve) => {
        sockARestarted.emit(
          'message:send',
          { conversationId: failPair.convId, clientId: postRestartCid, text: 'post-restart-ok' },
          resolve,
        );
      });
      const postRestartDelivered = await postRestartMsgP;

      const shutdownOk =
        shutdownResult.exitCode === 0 ||
        (process.platform === 'win32' && shutdownResult.signal === 'SIGTERM');

      checks.replicaRestartAndFailover = {
        ok:
          shutdownOk &&
          survivingCall.json?.call?.callId === failoverCallId &&
          peerOnline &&
          postRestartDelivered === true,
        terminationMode:
          process.platform === 'win32'
            ? 'win32-abrupt-terminate-sigterm'
            : 'posix-graceful-sigterm',
        nodeAGracefulExitCode: shutdownResult.exitCode,
        nodeASignal: shutdownResult.signal,
        nodeAGracefulShutdownMs: shutdownResult.ms,
        activeCallPreservedOnNodeB: survivingCall.json?.call?.callId === failoverCallId,
        siblingPresencePreservedOnNodeB: peerOnline,
        nodeARespawnReadyMs: respawnMs,
        postRestartCrossNodeMessaging: postRestartDelivered === true,
      };
    }

    // 5. Real Redis Recovery & MongoDB Recovery Checks
    if (args.spawnTwoLocal && rawRedisUrl && mongoUrl) {
      checks.redisRecovery = await runRedisRecoveryCheck(rawRedisUrl, runId, redisProxy, nodeA, nodeB);
      checks.mongoRecovery = await runMongoRecoveryCheck(mongoUrl);
    }

    // Final runtime telemetry + CPU estimate
    const [readyA1, readyB1] = await Promise.all([
      apiJson(nodeA, '/api/health/ready'),
      apiJson(nodeB, '/api/health/ready'),
    ]);
    const totalWallMs = Math.round(performance.now() - wallStart);
    const computeCpuPct = (beforeRt, afterRt) => {
      if (
        typeof beforeRt?.cpuUserMs !== 'number' ||
        typeof afterRt?.cpuUserMs !== 'number' ||
        totalWallMs <= 0
      ) {
        return null;
      }
      const delta =
        afterRt.cpuUserMs - beforeRt.cpuUserMs + (afterRt.cpuSystemMs - beforeRt.cpuSystemMs);
      return Math.round((delta / totalWallMs) * 1000) / 10;
    };

    checks.finalTelemetry = {
      ok: Boolean(readyA1.ok && readyA1.json?.ok && readyB1.ok && readyB1.json?.ok),
      totalWallMs,
      authRegisterP50Ms: percentile(regLatencies, 50),
      authRegisterP95Ms: percentile(regLatencies, 95),
      nodeA: {
        mongodbLatencyMs: readyA1.json?.checks?.mongodb?.latencyMs,
        redisLatencyMs: readyA1.json?.checks?.redis?.latencyMs,
        runtime: readyA1.json?.runtime ?? null,
      },
      nodeB: {
        mongodbLatencyMs: readyB1.json?.checks?.mongodb?.latencyMs,
        redisLatencyMs: readyB1.json?.checks?.redis?.latencyMs,
        cpuPctEstimate: computeCpuPct(readyB0.runtime, readyB1.json?.runtime),
        runtime: readyB1.json?.runtime ?? null,
      },
    };

    // Disconnect sockets before cleanup
    for (const s of sockets) {
      try {
        s.disconnect();
      } catch {
        // ignore
      }
    }

    // 6. Cleanup ALL synthetic accounts & verify erasure (strictly scoped to this runId's @example.test accounts)
    let deletedAccounts = 0;
    let cleanupErrors = 0;
    await Promise.all(
      createdUsers.map(async (u) => {
        if (!u.email.startsWith(`soak-${runId}-`) || !u.email.endsWith('@example.test')) {
          throw new Error(`SAFETY BLOCK: Refusing to delete non-synthetic account "${u.email}".`);
        }
        const del = await apiJson(nodeB, '/api/users/me', {
          method: 'DELETE',
          token: u.token,
          clientIp: u.ip,
          body: { currentPassword: password, confirmText: 'DELETE' },
        });
        if (del.ok) deletedAccounts += 1;
        else cleanupErrors += 1;
      }),
    );

    let erasureVerified401 = false;
    if (createdUsers[0]) {
      const probe = await apiJson(nodeB, '/api/auth/login', {
        method: 'POST',
        clientIp: createdUsers[0].ip,
        body: { email: createdUsers[0].email, password },
      });
      erasureVerified401 = probe.status === 401;
    }

    checks.syntheticCleanup = {
      ok: deletedAccounts === createdUsers.length && cleanupErrors === 0 && erasureVerified401,
      totalSyntheticUsers: createdUsers.length,
      deletedAccounts,
      cleanupErrors,
      postDeleteLoginReturns401: erasureVerified401,
    };

    const report = {
      runId,
      environment,
      infraSummary,
      nodeA,
      nodeB,
      completedAt: new Date().toISOString(),
      allPassed: Object.values(checks).every((c) => c.ok),
      checks,
    };

    if (args.out) {
      fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
      fs.writeFileSync(args.out, JSON.stringify(report, null, 2), 'utf8');
    }
    console.log(JSON.stringify(report, null, 2));
    if (!report.allPassed) process.exitCode = 1;
  } finally {
    for (const s of sockets) {
      try {
        s.disconnect();
      } catch {
        // ignore
      }
    }
    await Promise.allSettled([terminateChildGracefully(childA), terminateChildGracefully(childB)]);
    if (redisProxy) {
      await redisProxy.close().catch(() => undefined);
    }
  }
}

main().catch((err) => {
  console.error('[staging-soak] Fatal error:', err);
  process.exit(1);
});
