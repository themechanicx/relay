import './setup.js';
import crypto from 'node:crypto';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { Message } from '../src/modules/messages/message.model.js';
import { Story } from '../src/modules/stories/story.model.js';
import { UploadBlob } from '../src/modules/uploads/uploadBlob.model.js';
import { cleanupOrphanUploads } from '../src/modules/uploads/uploadCleanup.js';
import { User } from '../src/modules/users/user.model.js';
import { makeApp } from './setup.js';

const PNG_HEADER = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

async function register(
  app: ReturnType<typeof makeApp>['app'],
  email: string,
  name: string,
) {
  const res = await request(app).post('/api/auth/register').send({
    email,
    password: 'StrongPassword!123',
    name,
  });
  expect(res.status).toBe(201);
  return { id: res.body.user.id as string, token: res.body.accessToken as string };
}

async function uploadLocalFile(
  app: ReturnType<typeof makeApp>['app'],
  token: string,
  kind: 'attachment' | 'avatar' | 'voice',
  bytes: Buffer,
  mime = 'image/png',
  fileName = 'file.png',
) {
  const presign = await request(app)
    .post('/api/uploads/presign')
    .set('Authorization', `Bearer ${token}`)
    .send({ kind, fileName, mime, size: bytes.length });
  if (presign.status !== 200) {
    return { presign, put: null };
  }
  const put = await request(app)
    .put(presign.body.uploadUrl as string)
    .set('Content-Type', mime)
    .send(bytes);
  return { presign, put };
}

describe('Upload quotas, orphan expiry cleanup, and account-deletion media erasure (C-3)', () => {
  const envBackup: Record<string, string | undefined> = {};
  const trackedKeys = [
    'UPLOAD_USER_QUOTA_BYTES',
    'UPLOAD_USER_MAX_ORPHANS',
    'UPLOAD_PLATFORM_MAX_BYTES',
    'UPLOAD_ORPHAN_TTL_SECONDS',
  ];

  function setEnv(overrides: Record<string, string>) {
    for (const k of trackedKeys) {
      if (!(k in envBackup)) envBackup[k] = process.env[k];
    }
    for (const [k, v] of Object.entries(overrides)) {
      process.env[k] = v;
    }
  }

  afterEach(() => {
    for (const k of trackedKeys) {
      if (k in envBackup) {
        if (envBackup[k] === undefined) delete process.env[k];
        else process.env[k] = envBackup[k];
        delete envBackup[k];
      }
    }
  });

  it('enforces per-user byte quota on presign AND raced PUT, orphan count limit, and platform cap', async () => {
    setEnv({
      UPLOAD_USER_QUOTA_BYTES: '1200',
      UPLOAD_USER_MAX_ORPHANS: '2',
      UPLOAD_PLATFORM_MAX_BYTES: '1800',
    });
    const { app } = makeApp();
    const alice = await register(app, 'quota-alice@example.test', 'Alice');
    const bob = await register(app, 'quota-bob@example.test', 'Bob');

    const chunk500 = Buffer.concat([PNG_HEADER, Buffer.alloc(492, 1)]);

    // Two raced presigns before PUT both pass initially; first PUT succeeds, second PUT fits (1000 <= 1200).
    const pre1 = await request(app)
      .post('/api/uploads/presign')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ kind: 'avatar', fileName: 'a.png', mime: 'image/png', size: 500 })
      .expect(200);
    const pre2 = await request(app)
      .post('/api/uploads/presign')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ kind: 'attachment', fileName: 'b.png', mime: 'image/png', size: 500 })
      .expect(200);
    const pre3 = await request(app)
      .post('/api/uploads/presign')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ kind: 'attachment', fileName: 'c.png', mime: 'image/png', size: 500 })
      .expect(200);

    await request(app).put(pre1.body.uploadUrl).set('Content-Type', 'image/png').send(chunk500).expect(200);
    await request(app).put(pre2.body.uploadUrl).set('Content-Type', 'image/png').send(chunk500).expect(200);

    // 3rd PUT from Alice must fail due to orphan limit (2) / quota (1500 > 1200).
    const put3 = await request(app)
      .put(pre3.body.uploadUrl)
      .set('Content-Type', 'image/png')
      .send(chunk500);
    expect([413, 429]).toContain(put3.status);

    // New presign from Alice hits ORPHAN_UPLOAD_LIMIT (2 unattached uploads pending).
    const orphanBlocked = await request(app)
      .post('/api/uploads/presign')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ kind: 'attachment', fileName: 'd.png', mime: 'image/png', size: 100 });
    expect(orphanBlocked.status).toBe(429);
    expect(orphanBlocked.body.error.code).toBe('ORPHAN_UPLOAD_LIMIT');

    // Attaching Alice's two files to avatar & conversation frees her orphan slots.
    await request(app)
      .patch('/api/users/me')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ avatarKey: pre1.body.key })
      .expect(200);
    await request(app)
      .post('/api/stories')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ kind: 'image', mediaKey: pre2.body.key, mediaMime: 'image/png' })
      .expect(201);

    // Now Alice has 0 orphans, 1000 bytes used -> requesting 300 bytes hits STORAGE_QUOTA_EXCEEDED (1300 > 1200).
    const quotaBlocked = await request(app)
      .post('/api/uploads/presign')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ kind: 'attachment', fileName: 'big.png', mime: 'image/png', size: 300 });
    expect(quotaBlocked.status).toBe(413);
    expect(quotaBlocked.body.error.code).toBe('STORAGE_QUOTA_EXCEEDED');

    // Bob requesting 900 bytes hits PLATFORM_STORAGE_FULL (1000 + 900 > 1800).
    const platformBlocked = await request(app)
      .post('/api/uploads/presign')
      .set('Authorization', `Bearer ${bob.token}`)
      .send({ kind: 'attachment', fileName: 'bob.png', mime: 'image/png', size: 900 });
    expect(platformBlocked.status).toBe(507);
    expect(platformBlocked.body.error.code).toBe('PLATFORM_STORAGE_FULL');

    // Bob requesting 400 bytes succeeds (1400 <= 1800).
    const bobOk = await uploadLocalFile(
      app,
      bob.token,
      'attachment',
      Buffer.concat([PNG_HEADER, Buffer.alloc(392, 2)]),
    );
    expect(bobOk.put?.status).toBe(200);
  });

  it('expires unreferenced orphan uploads while preserving and promoting files referenced by messages, stories, and profiles', async () => {
    setEnv({ UPLOAD_ORPHAN_TTL_SECONDS: '60' });
    const { app } = makeApp();
    const messageService = app.locals.messageService;
    const storage = app.locals.storage;
    const alice = await register(app, 'clean-alice@example.test', 'Alice');
    const bob = await register(app, 'clean-bob@example.test', 'Bob');

    const orphan = await uploadLocalFile(app, alice.token, 'attachment', Buffer.concat([PNG_HEADER, Buffer.alloc(50)]));
    const msgMedia = await uploadLocalFile(app, alice.token, 'attachment', Buffer.concat([PNG_HEADER, Buffer.alloc(60)]));
    const storyMedia = await uploadLocalFile(app, alice.token, 'attachment', Buffer.concat([PNG_HEADER, Buffer.alloc(70)]));
    const avatarMedia = await uploadLocalFile(app, alice.token, 'avatar', Buffer.concat([PNG_HEADER, Buffer.alloc(80)]));

    expect(orphan.put?.status).toBe(200);
    expect(msgMedia.put?.status).toBe(200);
    expect(storyMedia.put?.status).toBe(200);
    expect(avatarMedia.put?.status).toBe(200);

    const convRes = await request(app)
      .post('/api/conversations/direct')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ userId: bob.id })
      .expect(201);

    await messageService.create({
      conversationId: convRes.body.id as string,
      senderId: alice.id,
      clientId: crypto.randomUUID(),
      type: 'image',
      text: '',
      attachment: {
        key: msgMedia.presign.body.key as string,
        name: 'msg.png',
        mime: 'image/png',
        size: 68,
      },
    });
    await request(app)
      .post('/api/stories')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ kind: 'image', mediaKey: storyMedia.presign.body.key, mediaMime: 'image/png' })
      .expect(201);
    await request(app)
      .patch('/api/users/me')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ avatarKey: avatarMedia.presign.body.key })
      .expect(200);

    // Artificially reset referencedAt to null and push expiresAt into the past on ALL 4 blobs
    // to prove the cleanup safety net cross-checks every collection before deleting.
    const past = new Date(Date.now() - 10_000);
    await UploadBlob.updateMany(
      { ownerId: alice.id.toLowerCase() },
      { $set: { referencedAt: null, expiresAt: past } },
    );

    const result = await cleanupOrphanUploads(new Date(), storage);
    expect(result.checked).toBe(4);
    expect(result.deleted).toBe(1);
    expect(result.promoted).toBe(3);

    // Orphan deleted & returns 404.
    expect(await UploadBlob.exists({ key: orphan.presign.body.key })).toBeNull();
    await request(app).get(orphan.presign.body.downloadUrl as string).expect(404);

    // Referenced files MUST still exist & be downloadable.
    for (const kept of [msgMedia, storyMedia, avatarMedia]) {
      const doc = await UploadBlob.findOne({ key: kept.presign.body.key }).lean();
      expect(doc).not.toBeNull();
      expect(doc?.referencedAt).toBeInstanceOf(Date);
      expect(doc?.expiresAt).toBeNull();
      await request(app).get(kept.presign.body.downloadUrl as string).expect(200);
    }
  });

  it('removes avatar, message attachments, story media, and orphan blobs on DELETE /api/users/me', async () => {
    const { app } = makeApp();
    const messageService = app.locals.messageService;
    const alice = await register(app, 'del-alice@example.test', 'Alice');
    const bob = await register(app, 'del-bob@example.test', 'Bob');

    const orphan = await uploadLocalFile(app, alice.token, 'attachment', Buffer.concat([PNG_HEADER, Buffer.alloc(40)]));
    const msgMedia = await uploadLocalFile(app, alice.token, 'attachment', Buffer.concat([PNG_HEADER, Buffer.alloc(40)]));
    const storyMedia = await uploadLocalFile(app, alice.token, 'attachment', Buffer.concat([PNG_HEADER, Buffer.alloc(40)]));
    const avatarMedia = await uploadLocalFile(app, alice.token, 'avatar', Buffer.concat([PNG_HEADER, Buffer.alloc(40)]));

    const convRes = await request(app)
      .post('/api/conversations/direct')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ userId: bob.id })
      .expect(201);

    const createdMsg = await messageService.create({
      conversationId: convRes.body.id as string,
      senderId: alice.id,
      clientId: crypto.randomUUID(),
      type: 'image',
      text: 'photo',
      attachment: {
        key: msgMedia.presign.body.key as string,
        name: 'photo.png',
        mime: 'image/png',
        size: 48,
      },
    });
    await request(app)
      .post('/api/stories')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ kind: 'image', mediaKey: storyMedia.presign.body.key, mediaMime: 'image/png' })
      .expect(201);
    await request(app)
      .patch('/api/users/me')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ avatarKey: avatarMedia.presign.body.key })
      .expect(200);

    expect(await UploadBlob.countDocuments({ ownerId: alice.id.toLowerCase() })).toBe(4);

    await request(app)
      .delete('/api/users/me')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ currentPassword: 'StrongPassword!123', confirmText: 'DELETE' })
      .expect(200);

    expect(await User.findById(alice.id).lean()).toBeNull();
    expect(await Story.countDocuments({ authorId: alice.id })).toBe(0);
    expect(await UploadBlob.countDocuments({ ownerId: alice.id.toLowerCase() })).toBe(0);

    // Dangling attachment reference cleared on surviving conversation message.
    const msgAfter = await Message.findById(createdMsg.message.id).lean();
    expect(msgAfter?.attachment).toBeNull();

    // All 4 download URLs return 404.
    for (const u of [orphan, msgMedia, storyMedia, avatarMedia]) {
      await request(app).get(u.presign.body.downloadUrl as string).expect(404);
    }
  });
});
