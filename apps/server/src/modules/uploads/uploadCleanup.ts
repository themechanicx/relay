import type { StorageService } from '../../lib/storage.js';
import { Channel } from '../channels/channel.model.js';
import { ChannelPost } from '../channels/channelPost.model.js';
import { Conversation } from '../conversations/conversation.model.js';
import { Message } from '../messages/message.model.js';
import { Story } from '../stories/story.model.js';
import { User } from '../users/user.model.js';
import { UploadBlob } from './uploadBlob.model.js';

export interface OrphanCleanupResult {
  checked: number;
  promoted: number;
  deleted: number;
  freedBytes: number;
}

export async function cleanupOrphanUploads(
  now: Date = new Date(),
  storage?: StorageService,
  opts?: { batchSize?: number },
): Promise<OrphanCleanupResult> {
  const batchSize = Math.max(1, Math.min(opts?.batchSize ?? 200, 1000));
  const candidates = await UploadBlob.find(
    { referencedAt: null, expiresAt: { $ne: null, $lte: now } },
    { key: 1, size: 1 },
  )
    .limit(batchSize)
    .lean();

  if (candidates.length === 0) {
    return { checked: 0, promoted: 0, deleted: 0, freedBytes: 0 };
  }

  const candidateKeys = candidates.map((c) => c.key);

  // Double-check every collection that can legitimately reference a storage key
  // so no live message, story, channel post, or profile/group/channel avatar is ever deleted.
  const [msgKeys, storyKeys, userAvatars, convAvatars, channelAvatars, postKeys] =
    await Promise.all([
      Message.distinct('attachment.key', { 'attachment.key': { $in: candidateKeys } }),
      Story.distinct('mediaKey', { mediaKey: { $in: candidateKeys } }),
      User.distinct('avatarKey', { avatarKey: { $in: candidateKeys } }),
      Conversation.distinct('avatarKey', { avatarKey: { $in: candidateKeys } }),
      Channel.distinct('avatarKey', { avatarKey: { $in: candidateKeys } }),
      ChannelPost.distinct('mediaKey', { mediaKey: { $in: candidateKeys } }),
    ]);

  const referencedSet = new Set<string>();
  for (const list of [msgKeys, storyKeys, userAvatars, convAvatars, channelAvatars, postKeys]) {
    for (const k of list) {
      if (typeof k === 'string' && k) referencedSet.add(k);
    }
  }

  const referencedKeys: string[] = [];
  const orphanKeys: string[] = [];
  let freedBytes = 0;
  for (const c of candidates) {
    if (referencedSet.has(c.key)) {
      referencedKeys.push(c.key);
    } else {
      orphanKeys.push(c.key);
      freedBytes += c.size || 0;
    }
  }

  if (referencedKeys.length > 0) {
    await UploadBlob.updateMany(
      { key: { $in: referencedKeys } },
      { $set: { referencedAt: now, expiresAt: null } },
    ).exec();
  }

  let deleted = 0;
  if (orphanKeys.length > 0) {
    const delRes = await UploadBlob.deleteMany({
      key: { $in: orphanKeys },
      referencedAt: null,
    }).exec();
    deleted = delRes.deletedCount ?? 0;
    if (storage && storage.mode === 'r2') {
      await storage.deleteKeys(orphanKeys).catch(() => undefined);
    }
  }

  return {
    checked: candidates.length,
    promoted: referencedKeys.length,
    deleted,
    freedBytes: deleted > 0 ? freedBytes : 0,
  };
}
