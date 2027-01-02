import {
  closeFriendsSchema,
  cloudBackupInputSchema,
  deleteAccountSchema,
  normalizePhone,
  restoreBackupSchema,
  setGuardianSchema,
  twoStepDisableSchema,
  twoStepEnableSchema,
  updateFoldersSchema,
  updateProfileSchema,
  type BackupCountsDTO,
  type BackupExportDTO,
  type BackupStatusDTO,
  type CloudBackupInput,
  type DeleteAccountInput,
  type RestoreBackupInput,
  type RestoreBackupResultDTO,
  type SetGuardianInput,
  type StorageBreakdownDTO,
  type TwoStepDisableInput,
  type TwoStepEnableInput,
  type UpdateFoldersInput,
  type UpdateProfileInput,
} from '@chat/shared';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import { Router, type RequestHandler, type Response } from 'express';
import type { Redis } from 'ioredis';
import { asyncHandler, HttpError } from '../../lib/errors.js';
import { recordSecurityAudit } from '../../lib/audit.js';
import { rateLimit } from '../../lib/rateLimit.js';
import { assertKeyOwnedBy, type StorageService } from '../../lib/storage.js';
import { validate } from '../../lib/validate.js';
import type { PresenceService, RealtimeEmitter } from '../../realtime/types.js';
import { RefreshToken } from '../auth/refreshToken.model.js';
import { Bot } from '../bots/bot.model.js';
import { BroadcastList } from '../broadcasts/broadcast.model.js';
import { BusinessProfile } from '../business/business.model.js';
import { CallLink } from '../calls/callLink.model.js';
import { Channel } from '../channels/channel.model.js';
import { ChannelPost } from '../channels/channelPost.model.js';
import { Conversation } from '../conversations/conversation.model.js';
import type { ConversationService } from '../conversations/conversation.service.js';
import { DeviceKey } from '../keys/deviceKey.model.js';
import { Message } from '../messages/message.model.js';
import { parseObjectId, type MessageService } from '../messages/message.service.js';
import { MessageReminder } from '../messages/reminder.model.js';
import { ScheduledMessage } from '../messages/scheduledMessage.model.js';
import { AuditLog } from '../safety/auditLog.model.js';
import { areUsersBlocked } from '../safety/blocks.js';
import type { PushService } from '../push/push.service.js';
import { Story } from '../stories/story.model.js';
import { UploadBlob } from '../uploads/uploadBlob.model.js';
import { PhoneInvite } from './phoneInvite.model.js';
import { sanitizePeerUser, User } from './user.model.js';
import { UserBackup } from './userBackup.model.js';

export interface UserRouterDeps {
  redis?: Redis;
  requireAuth: RequestHandler;
  presence: PresenceService;
  storage?: StorageService;
  emitter?: RealtimeEmitter;
  conversationService?: ConversationService;
  messageService?: MessageService;
  pushService?: PushService;
  clearRefreshCookie?: (res: Response) => void;
}

const SEARCH_LIMIT = 20;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function createUserRouter({
  redis,
  requireAuth,
  presence,
  storage,
  emitter,
  conversationService,
  messageService,
  pushService,
  clearRefreshCookie,
}: UserRouterDeps): Router {
  const router = Router();
  const searchLimit = rateLimit(redis, 'users:search', 30, 60, { scope: 'userOrIp' });
  const twoStepLimit = rateLimit(redis, 'users:two-step', 5, 60, { scope: 'userOrIp' });
  const restoreLimit = rateLimit(redis, 'users:restore', 5, 60, { scope: 'userOrIp' });
  const guardianLimit = rateLimit(redis, 'users:guardian', 10, 60, { scope: 'userOrIp' });
  const deleteAccountLimit = rateLimit(redis, 'users:delete-account', 3, 60, { scope: 'userOrIp' });

  router.get(
    '/search',
    requireAuth,
    searchLimit,
    asyncHandler(async (req, res) => {
      if (!req.userId) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const actorOid = parseObjectId(req.userId, 'user ID');
      const actor = await User.findById(actorOid, { isDemo: 1 }).lean();
      if (!actor || actor.isDemo) {
        res.status(200).json([]);
        return;
      }

      const rawQ = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
      if (!rawQ) {
        res.status(200).json([]);
        return;
      }

      const escaped = escapeRegExp(rawQ);
      const exactEmail = rawQ.toLowerCase();

      const cleanHandle = rawQ.replace(/^@/, '').toLowerCase();
      const escapedHandle = escapeRegExp(cleanHandle);
      const digitsOnly = rawQ.replace(/\D/g, '');
      const normalizedPhone = normalizePhone(rawQ);

      const orFilters: Record<string, unknown>[] = [
        { email: exactEmail },
        { username: { $regex: `^${escapedHandle}`, $options: 'i' } },
        { name: { $regex: `^${escaped}`, $options: 'i' } },
      ];
      if (normalizedPhone) {
        orFilters.push({ phone: normalizedPhone });
      }
      if (digitsOnly.length >= 7) {
        orFilters.push({ phone: { $regex: `${escapeRegExp(digitsOnly)}$` } });
      }

      const users = await User.find({
        _id: { $ne: actorOid },
        isDemo: false,
        isBot: false,
        isGuest: { $ne: true },
        $or: orFilters,
      })
        .limit(SEARCH_LIMIT)
        .exec();

      if (users.length === 0) {
        res.status(200).json([]);
        return;
      }

      const avatarKeys = users.map((u) => u.avatarKey).filter((k): k is string => Boolean(k));
      const [onlineMap, avatarMap] = await Promise.all([
        presence.isOnline(users.map((u) => u._id.toString())),
        storage && avatarKeys.length > 0 ? storage.getDownloadUrls(avatarKeys) : Promise.resolve(new Map<string, string>()),
      ]);
      const result = users.map((u) => ({
        ...sanitizePeerUser(u.toPublic(u.avatarKey ? (avatarMap.get(u.avatarKey) ?? null) : null)),
        online: Boolean(onlineMap[u._id.toString()]),
      }));

      res.status(200).json(result);
    }),
  );

  router.patch(
    '/me',
    requireAuth,
    validate(updateProfileSchema),
    asyncHandler(async (req, res) => {
      if (!req.userId) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const actorOid = parseObjectId(req.userId, 'user ID');
      const actorHex = actorOid.toString();
      const input = req.body as UpdateProfileInput;

      const user = await User.findById(actorOid).exec();
      if (!user) {
        throw new HttpError(404, 'NOT_FOUND', 'User not found');
      }

      if (input.name !== undefined) {
        user.name = input.name;
      }

      if (input.username !== undefined) {
        if (input.username === null) {
          user.username = undefined;
        } else {
          const clash = await User.exists({
            username: input.username,
            _id: { $ne: actorOid },
          });
          if (clash) {
            throw new HttpError(409, 'USERNAME_TAKEN', 'That username is already taken');
          }
          user.username = input.username;
        }
      }

      if (input.email !== undefined && input.email !== user.email) {
        if (input.email.endsWith('@phone.relay.local')) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'Enter a valid personal email address');
        }
        const clash = await User.exists({
          email: input.email,
          _id: { $ne: actorOid },
        });
        if (clash) {
          throw new HttpError(
            409,
            'EMAIL_TAKEN',
            'That email is already linked to another account. Use "Merge duplicate account" in Settings to combine them.',
          );
        }
        user.email = input.email;
      }

      const prevPhone = user.phone;
      if (input.phone !== undefined) {
        if (input.phone === null) {
          user.phone = undefined;
        } else {
          const clash = await User.exists({
            phone: input.phone,
            _id: { $ne: actorOid },
          });
          if (clash) {
            throw new HttpError(
              409,
              'PHONE_TAKEN',
              'That phone number is already linked to another account. Use "Merge duplicate account" in Settings to combine them.',
            );
          }
          user.phone = input.phone;
        }
      }

      if (input.websiteLink !== undefined) {
        user.websiteLink = input.websiteLink === null ? undefined : input.websiteLink;
      }

      if (input.bio !== undefined) {
        user.bio = input.bio === null || input.bio === '' ? undefined : input.bio;
      }

      if (input.privacy !== undefined) {
        user.privacy = {
          showLastSeen: input.privacy.showLastSeen ?? user.privacy?.showLastSeen ?? 'everyone',
          sendReadReceipts: input.privacy.sendReadReceipts ?? user.privacy?.sendReadReceipts ?? true,
          profilePhoto: input.privacy.profilePhoto ?? user.privacy?.profilePhoto ?? 'everyone',
          about: input.privacy.about ?? user.privacy?.about ?? 'everyone',
          groupAdd: input.privacy.groupAdd ?? user.privacy?.groupAdd ?? 'everyone',
          silenceUnknownCallers:
            input.privacy.silenceUnknownCallers ?? user.privacy?.silenceUnknownCallers ?? false,
          relayCallsOnly: input.privacy.relayCallsOnly ?? user.privacy?.relayCallsOnly ?? false,
          disableLinkPreviews:
            input.privacy.disableLinkPreviews ?? user.privacy?.disableLinkPreviews ?? false,
          hideMessagePreview:
            input.privacy.hideMessagePreview ?? user.privacy?.hideMessagePreview ?? false,
          defaultSecretChats:
            input.privacy.defaultSecretChats ?? user.privacy?.defaultSecretChats ?? false,
          scamShieldEnabled:
            input.privacy.scamShieldEnabled ?? user.privacy?.scamShieldEnabled ?? true,
          blockUnknownScreenShare:
            input.privacy.blockUnknownScreenShare ?? user.privacy?.blockUnknownScreenShare ?? true,
        };
      }

      let prevAvatarToDelete: string | undefined;
      if (input.avatarKey !== undefined) {
        const prevKey = user.avatarKey;
        if (input.avatarKey === null) {
          user.avatarKey = undefined;
        } else {
          assertKeyOwnedBy(input.avatarKey, actorHex, 'avatar');
          user.avatarKey = input.avatarKey;
        }
        if (prevKey && prevKey !== user.avatarKey) {
          prevAvatarToDelete = prevKey;
        }
      }

      await user.save();
      if (!user.isDemo && !user.isGuest && user.phone && user.phone !== prevPhone) {
        const pendingInvites = await PhoneInvite.find({
          phone: user.phone,
          status: 'pending',
        }).exec();
        const now = new Date();
        for (const inv of pendingInvites) {
          inv.status = 'accepted';
          inv.acceptedUserId = user._id;
          inv.acceptedAt = now;
          await inv.save();
          const inviterId = inv.inviterId.toString();
          if (inviterId === actorHex) continue;
          await Promise.all([
            User.updateOne({ _id: inv.inviterId }, { $addToSet: { contactUserIds: user._id } }),
            User.updateOne({ _id: user._id }, { $addToSet: { contactUserIds: inv.inviterId } }),
          ]);
          if (conversationService) {
            await conversationService.createDirect(inviterId, actorHex).catch(() => undefined);
          }
        }
      }
      if (prevAvatarToDelete && storage) {
        await storage.deleteKeys([prevAvatarToDelete]).catch(() => undefined);
      }
      if (input.avatarKey && storage) {
        await storage.markReferenced([input.avatarKey]).catch(() => undefined);
      }
      const avatarUrl =
        user.avatarKey && storage ? await storage.getDownloadUrl(user.avatarKey) : null;
      const publicUser = user.toPublic(avatarUrl);

      if (emitter) {
        emitter.toUser(actorHex, 'user:updated', publicUser);
        if (conversationService) {
          const peerSafeUser = {
            ...publicUser,
            email: '',
            phone: undefined,
            privacy: undefined,
            chatFolders: undefined,
          };
          const peerIds = await conversationService.getPeerUserIds(actorHex);
          for (const peerId of peerIds) {
            emitter.toUser(peerId, 'user:updated', peerSafeUser);
          }
        }
      }

      res.status(200).json(publicUser);
    }),
  );

  router.get(
    '/me/starred',
    requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.userId) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      if (!messageService) {
        res.status(200).json([]);
        return;
      }
      const messages = await messageService.listStarred(req.userId);
      res.status(200).json(messages);
    }),
  );

  router.get(
    '/me/reminders',
    requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.userId) throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      if (!messageService) {
        res.status(200).json([]);
        return;
      }
      const items = await messageService.listReminders(req.userId);
      res.status(200).json(items);
    }),
  );

  router.delete(
    '/me/reminders/:reminderId',
    requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.userId) throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      if (!messageService) throw new HttpError(404, 'NOT_FOUND', 'Reminder not found');
      await messageService.cancelReminder(req.userId, req.params.reminderId ?? '');
      res.status(204).send();
    }),
  );

  router.put(
    '/me/folders',
    requireAuth,
    validate(updateFoldersSchema),
    asyncHandler(async (req, res) => {
      if (!req.userId) throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      const actorOid = parseObjectId(req.userId, 'user ID');
      const body = req.body as UpdateFoldersInput;
      const seen = new Set<string>();
      const cleaned: string[] = [];
      for (const raw of body.folders) {
        const trimmed = raw.trim();
        const key = trimmed.toLowerCase();
        if (!trimmed || seen.has(key)) continue;
        seen.add(key);
        cleaned.push(trimmed);
      }
      const user = await User.findById(actorOid).exec();
      if (!user) throw new HttpError(404, 'NOT_FOUND', 'User not found');
      user.chatFolders = cleaned;
      await user.save();
      const avatarUrl =
        user.avatarKey && storage ? await storage.getDownloadUrl(user.avatarKey) : null;
      const pub = user.toPublic(avatarUrl);
      emitter?.toUser(actorOid.toString(), 'user:updated', pub);
      res.status(200).json(pub);
    }),
  );

  router.get(
    '/me/blocks',
    requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.userId) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const actorOid = parseObjectId(req.userId, 'user ID');
      const actor = await User.findById(actorOid, { blockedUserIds: 1 }).lean();
      const ids = actor?.blockedUserIds ?? [];
      if (ids.length === 0) {
        res.status(200).json([]);
        return;
      }
      const blockedUsers = await User.find({ _id: { $in: ids } }).exec();
      const avatarKeys = blockedUsers.map((u) => u.avatarKey).filter((k): k is string => Boolean(k));
      const avatarMap =
        storage && avatarKeys.length > 0
          ? await storage.getDownloadUrls(avatarKeys)
          : new Map<string, string>();
      res.status(200).json(
        blockedUsers.map((u) =>
          sanitizePeerUser(u.toPublic(u.avatarKey ? (avatarMap.get(u.avatarKey) ?? null) : null)),
        ),
      );
    }),
  );

  router.post(
    '/me/blocks/:userId',
    requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.userId) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const actorOid = parseObjectId(req.userId, 'user ID');
      const targetOid = parseObjectId(req.params.userId ?? '', 'target user ID');
      if (actorOid.toString() === targetOid.toString()) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Cannot block yourself');
      }
      const targetExists = await User.exists({ _id: targetOid });
      if (!targetExists) {
        throw new HttpError(404, 'NOT_FOUND', 'User not found');
      }
      await User.updateOne({ _id: actorOid }, { $addToSet: { blockedUserIds: targetOid } });
      res.status(200).json({ ok: true, blocked: true });
    }),
  );

  router.delete(
    '/me/blocks/:userId',
    requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.userId) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const actorOid = parseObjectId(req.userId, 'user ID');
      const targetOid = parseObjectId(req.params.userId ?? '', 'target user ID');
      await User.updateOne({ _id: actorOid }, { $pull: { blockedUserIds: targetOid } });
      res.status(200).json({ ok: true, blocked: false });
    }),
  );

  router.get(
    '/me/close-friends',
    requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.userId) throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      const actorOid = parseObjectId(req.userId, 'user ID');
      const actor = await User.findById(actorOid, { closeFriendIds: 1 }).lean();
      const ids = actor?.closeFriendIds ?? [];
      if (ids.length === 0) {
        res.status(200).json([]);
        return;
      }
      const friends = await User.find({ _id: { $in: ids } }).exec();
      const avatarKeys = friends.map((u) => u.avatarKey).filter((k): k is string => Boolean(k));
      const avatarMap =
        storage && avatarKeys.length > 0
          ? await storage.getDownloadUrls(avatarKeys)
          : new Map<string, string>();
      res.status(200).json(
        friends.map((u) =>
          sanitizePeerUser(u.toPublic(u.avatarKey ? (avatarMap.get(u.avatarKey) ?? null) : null)),
        ),
      );
    }),
  );

  router.put(
    '/me/close-friends',
    requireAuth,
    validate(closeFriendsSchema),
    asyncHandler(async (req, res) => {
      if (!req.userId) throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      const actorOid = parseObjectId(req.userId, 'user ID');
      const body = req.body as { userIds: string[] };
      const uniqueOids = Array.from(
        new Set(body.userIds.map((id) => parseObjectId(id, 'friend ID').toString())),
      )
        .filter((hex) => hex !== actorOid.toString())
        .map((hex) => parseObjectId(hex, 'friend ID'));
      await User.updateOne({ _id: actorOid }, { $set: { closeFriendIds: uniqueOids } });
      res.status(200).json({ ok: true, count: uniqueOids.length });
    }),
  );

  router.get(
    '/me/audit-log',
    requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.userId) throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      const actorOid = parseObjectId(req.userId, 'user ID');
      const logs = await AuditLog.find({ userId: actorOid })
        .sort({ createdAt: -1 })
        .limit(50)
        .exec();
      res.status(200).json(logs.map((l) => l.toDTO()));
    }),
  );

  async function buildUserBackupPayload(userId: string): Promise<{
    isDemo: boolean;
    counts: BackupCountsDTO;
    payload: BackupExportDTO;
    snapshotJson: string;
    sizeBytes: number;
  }> {
    const actorOid = parseObjectId(userId, 'user ID');
    const actor = await User.findById(actorOid).exec();
    if (!actor) throw new HttpError(404, 'NOT_FOUND', 'User not found');

    const now = new Date();
    const contactIds = actor.contactUserIds ?? [];
    const [contactUsers, invites, convs] = await Promise.all([
      contactIds.length > 0 ? User.find({ _id: { $in: contactIds } }).exec() : Promise.resolve([]),
      PhoneInvite.find({ inviterId: actorOid }).sort({ updatedAt: -1 }).limit(500).lean(),
      Conversation.find({
        members: {
          $elemMatch: {
            userId: actorOid,
            $or: [{ hiddenAt: null }, { hiddenAt: { $exists: false } }],
          },
        },
        $or: [{ isEphemeralRoom: { $ne: true } }, { expiresAt: { $gt: now } }],
      })
        .sort({ updatedAt: -1 })
        .limit(200)
        .lean(),
    ]);

    const convIds = convs.map((c) => c._id);
    const convExports: BackupExportDTO['conversations'] = [];
    let totalMessages = 0;
    for (const c of convs) {
      const mem = c.members.find((m) => m.userId.toString() === actorOid.toString());
      const msgFilter: Record<string, unknown> = {
        conversationId: c._id,
        deletedFor: { $ne: actorOid },
        $or: [
          { ephemeral: null },
          { 'ephemeral.expiresAt': { $ne: null } },
          { senderId: actorOid },
        ],
      };
      if (mem?.clearedBefore) {
        msgFilter.createdAt = { $gt: mem.clearedBefore };
      }
      const msgs = await Message.find(msgFilter)
        .sort({ createdAt: -1 })
        .limit(500)
        .select({ senderId: 1, type: 1, text: 1, deletedAt: 1, viewOnce: 1, createdAt: 1 })
        .lean();
      totalMessages += msgs.length;
      msgs.reverse();
      convExports.push({
        conversationId: c._id.toString(),
        type: c.type,
        name: c.name ?? null,
        memberIds: c.members.map((m) => m.userId.toString()),
        updatedAt: c.updatedAt.toISOString(),
        messages: msgs.map((m) => ({
          id: m._id.toString(),
          senderId: m.senderId ? m.senderId.toString() : null,
          type: m.type,
          text: m.deletedAt || m.viewOnce ? '' : (m.text ?? ''),
          createdAt: m.createdAt.toISOString(),
        })),
      });
    }
    void convIds;

    const publicActor = actor.toPublic(null);
    const payload: BackupExportDTO = {
      version: 1,
      exportedAt: new Date().toISOString(),
      profile: {
        id: publicActor.id,
        name: publicActor.name,
        email: publicActor.email,
        phone: actor.phone ?? null,
        username: actor.username ?? null,
        bio: actor.bio ?? null,
        websiteLink: actor.websiteLink ?? null,
        privacy: {
          showLastSeen: actor.privacy?.showLastSeen ?? 'everyone',
          sendReadReceipts: actor.privacy?.sendReadReceipts ?? true,
        },
      },
      contacts: contactUsers.map((u) => {
        const pub = u.toPublic(null);
        return {
          userId: pub.id,
          name: pub.name,
          phone: u.phone ?? null,
          email: pub.email || null,
          username: u.username ?? null,
        };
      }),
      pendingInvites: invites.map((i) => ({
        phone: i.phone,
        displayName: i.displayName ?? null,
        status: i.status,
      })),
      starredMessageIds: (actor.starredMessageIds ?? []).map((id) => id.toString()),
      conversations: convExports,
    };

    const snapshotJson = JSON.stringify(payload);
    const sizeBytes = Buffer.byteLength(snapshotJson, 'utf8');
    const counts: BackupCountsDTO = {
      conversations: convs.length,
      messages: totalMessages,
      contacts: contactUsers.length,
      pendingInvites: invites.filter((i) => i.status === 'pending').length,
      starredMessages: (actor.starredMessageIds ?? []).length,
    };
    return { isDemo: actor.isDemo, counts, payload, snapshotJson, sizeBytes };
  }

  router.get(
    '/me/backup/status',
    requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.userId) throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      const actorOid = parseObjectId(req.userId, 'user ID');
      const actor = await User.findById(actorOid, {
        isDemo: 1,
        contactUserIds: 1,
        starredMessageIds: 1,
      }).lean();
      if (!actor) throw new HttpError(404, 'NOT_FOUND', 'User not found');

      const [convs, pendingInvites, existingBackup] = await Promise.all([
        Conversation.find({ 'members.userId': actorOid }).select({ _id: 1 }).lean(),
        PhoneInvite.countDocuments({ inviterId: actorOid, status: 'pending' }),
        UserBackup.findOne({ userId: actorOid })
          .select({ lastBackupAt: 1, autoBackup: 1, sizeBytes: 1 })
          .lean(),
      ]);
      const convIds = convs.map((c) => c._id);
      const totalMessages =
        convIds.length > 0 ? await Message.countDocuments({ conversationId: { $in: convIds } }) : 0;

      const status: BackupStatusDTO = {
        cloudSynced: !actor.isDemo,
        isDemo: actor.isDemo,
        autoBackup: existingBackup?.autoBackup ?? 'daily',
        lastBackupAt: existingBackup?.lastBackupAt ? existingBackup.lastBackupAt.toISOString() : null,
        sizeBytes: existingBackup?.sizeBytes ?? 0,
        counts: {
          conversations: convs.length,
          messages: totalMessages,
          contacts: (actor.contactUserIds ?? []).length,
          pendingInvites,
          starredMessages: (actor.starredMessageIds ?? []).length,
        },
      };
      res.status(200).json(status);
    }),
  );

  router.post(
    '/me/backup/cloud',
    requireAuth,
    validate(cloudBackupInputSchema),
    asyncHandler(async (req, res) => {
      if (!req.userId) throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      const actorOid = parseObjectId(req.userId, 'user ID');
      const input = req.body as CloudBackupInput;
      const built = await buildUserBackupPayload(req.userId);
      const now = new Date();
      // Guard against MongoDB's 16 MB doc limit by trimming oldest message history in the stored snapshot if huge.
      let safeSnapshot = built.snapshotJson;
      let safeBytes = built.sizeBytes;
      if (safeBytes > 4 * 1024 * 1024) {
        const trimmedPayload: BackupExportDTO = {
          ...built.payload,
          conversations: built.payload.conversations.map((c) => ({
            ...c,
            messages: c.messages.slice(-100),
          })),
        };
        safeSnapshot = JSON.stringify(trimmedPayload);
        safeBytes = Buffer.byteLength(safeSnapshot, 'utf8');
      }

      const updateSet: Record<string, unknown> = {
        lastBackupAt: now,
        counts: built.counts,
        sizeBytes: safeBytes,
        snapshotJson: safeSnapshot,
      };
      if (input.autoBackup) {
        updateSet.autoBackup = input.autoBackup;
      }

      const saved = await UserBackup.findOneAndUpdate(
        { userId: actorOid },
        {
          $set: updateSet,
          ...(input.autoBackup ? {} : { $setOnInsert: { autoBackup: 'daily' } }),
        },
        { upsert: true, new: true },
      )
        .select({ lastBackupAt: 1, autoBackup: 1, sizeBytes: 1 })
        .lean();

      const status: BackupStatusDTO = {
        cloudSynced: !built.isDemo,
        isDemo: built.isDemo,
        autoBackup: saved.autoBackup,
        lastBackupAt: saved.lastBackupAt.toISOString(),
        sizeBytes: saved.sizeBytes,
        counts: built.counts,
      };
      res.status(200).json(status);
    }),
  );

  router.get(
    '/me/backup/export',
    requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.userId) throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      const built = await buildUserBackupPayload(req.userId);
      res.setHeader('Content-Disposition', 'attachment; filename="allgood-backup.json"');
      res.status(200).json(built.payload);
    }),
  );

  router.post(
    '/me/backup/restore',
    requireAuth,
    restoreLimit,
    validate(restoreBackupSchema),
    asyncHandler(async (req, res) => {
      if (!req.userId) throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      const actorOid = parseObjectId(req.userId, 'user ID');
      const actorHex = actorOid.toString();
      const input = req.body as RestoreBackupInput;

      const actor = await User.findById(actorOid).exec();
      if (!actor) throw new HttpError(404, 'NOT_FOUND', 'User not found');

      let profileUpdated = false;
      if (input.profile) {
        if (input.profile.bio !== undefined) {
          actor.bio = input.profile.bio === null || input.profile.bio === '' ? undefined : input.profile.bio;
          profileUpdated = true;
        }
        if (input.profile.websiteLink !== undefined) {
          actor.websiteLink =
            input.profile.websiteLink === null || input.profile.websiteLink === ''
              ? undefined
              : input.profile.websiteLink;
          profileUpdated = true;
        }
        if (input.profile.privacy) {
          actor.privacy = {
            showLastSeen: input.profile.privacy.showLastSeen ?? actor.privacy?.showLastSeen ?? 'everyone',
            sendReadReceipts:
              input.profile.privacy.sendReadReceipts ?? actor.privacy?.sendReadReceipts ?? true,
          };
          profileUpdated = true;
        }
      }

      const contactIdSet = new Set((actor.contactUserIds ?? []).map((id) => id.toString()));
      let restoredContacts = 0;

      for (const c of input.contacts) {
        let target = null;
        if (/^[a-fA-F0-9]{24}$/.test(c.userId)) {
          target = await User.findOne({
            _id: parseObjectId(c.userId, 'contact ID'),
            isDemo: false,
            isGuest: { $ne: true },
          })
            .select({ _id: 1 })
            .lean();
        }
        if (!target && c.phone) {
          const norm = normalizePhone(c.phone);
          if (norm) {
            target = await User.findOne({ phone: norm, isDemo: false, isGuest: { $ne: true } })
              .select({ _id: 1 })
              .lean();
          }
        }
        if (target && target._id.toString() !== actorHex && !contactIdSet.has(target._id.toString())) {
          contactIdSet.add(target._id.toString());
          actor.contactUserIds.push(target._id);
          restoredContacts += 1;
        }
      }

      let restoredInvites = 0;
      for (const inv of input.pendingInvites) {
        const norm = normalizePhone(inv.phone);
        if (!norm) continue;
        const alreadyRegistered = await User.findOne({
          phone: norm,
          isDemo: false,
          isGuest: { $ne: true },
        })
          .select({ _id: 1 })
          .lean();
        if (alreadyRegistered) {
          const tid = alreadyRegistered._id.toString();
          if (tid !== actorHex && !contactIdSet.has(tid)) {
            contactIdSet.add(tid);
            actor.contactUserIds.push(alreadyRegistered._id);
            restoredContacts += 1;
          }
          continue;
        }
        const upserted = await PhoneInvite.updateOne(
          { inviterId: actorOid, phone: norm },
          {
            $setOnInsert: {
              inviterId: actorOid,
              phone: norm,
              status: 'pending',
              ...(inv.displayName ? { displayName: inv.displayName } : {}),
            },
          },
          { upsert: true },
        );
        if (upserted.upsertedCount > 0) {
          restoredInvites += 1;
        }
      }

      let restoredStarred = 0;
      const validStarHex = input.starredMessageIds.filter((id) => /^[a-fA-F0-9]{24}$/.test(id));
      if (validStarHex.length > 0) {
        const convs = await Conversation.find({ 'members.userId': actorOid }).select({ _id: 1 }).lean();
        const convIds = convs.map((c) => c._id);
        if (convIds.length > 0) {
          const matchingMsgs = await Message.find({
            _id: { $in: validStarHex.map((id) => parseObjectId(id, 'message ID')) },
            conversationId: { $in: convIds },
          })
            .select({ _id: 1 })
            .lean();
          const starredSet = new Set((actor.starredMessageIds ?? []).map((id) => id.toString()));
          for (const m of matchingMsgs) {
            const hex = m._id.toString();
            if (!starredSet.has(hex)) {
              starredSet.add(hex);
              actor.starredMessageIds.push(m._id);
              restoredStarred += 1;
            }
          }
        }
      }

      if (profileUpdated || restoredContacts > 0 || restoredStarred > 0) {
        await actor.save();
      }

      const result: RestoreBackupResultDTO = {
        ok: true,
        restoredContacts,
        restoredInvites,
        restoredStarred,
        profileUpdated,
      };
      res.status(200).json(result);
    }),
  );

  router.post(
    '/me/two-step',
    requireAuth,
    twoStepLimit,
    validate(twoStepEnableSchema),
    asyncHandler(async (req, res) => {
      if (!req.userId) throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      const body = req.body as TwoStepEnableInput;
      const user = await User.findById(parseObjectId(req.userId, 'user ID')).exec();
      if (!user) throw new HttpError(404, 'NOT_FOUND', 'User not found');
      const ok = await verifyPassword(body.currentPassword, user.passwordHash);
      if (!ok) throw new HttpError(401, 'INVALID_CREDENTIALS', 'Incorrect current password');
      user.twoStepPinHash = await hashPassword(body.pin);
      await user.save();
      recordSecurityAudit({ actorId: req.userId, action: 'two_step_enabled', ip: req.ip, outcome: 'success', log: req.log });
      const avatarUrl =
        user.avatarKey && storage ? await storage.getDownloadUrl(user.avatarKey) : null;
      res.status(200).json({ user: user.toPublic(avatarUrl) });
    }),
  );

  router.delete(
    '/me/two-step',
    requireAuth,
    twoStepLimit,
    validate(twoStepDisableSchema),
    asyncHandler(async (req, res) => {
      if (!req.userId) throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      const body = req.body as TwoStepDisableInput;
      const user = await User.findById(parseObjectId(req.userId, 'user ID')).exec();
      if (!user) throw new HttpError(404, 'NOT_FOUND', 'User not found');
      const ok = await verifyPassword(body.currentPassword, user.passwordHash);
      if (!ok) throw new HttpError(401, 'INVALID_CREDENTIALS', 'Incorrect current password');
      user.twoStepPinHash = null;
      await user.save();
      recordSecurityAudit({ actorId: req.userId, action: 'two_step_disabled', ip: req.ip, outcome: 'success', log: req.log });
      const avatarUrl =
        user.avatarKey && storage ? await storage.getDownloadUrl(user.avatarKey) : null;
      res.status(200).json({ user: user.toPublic(avatarUrl) });
    }),
  );

  router.get(
    '/me/storage',
    requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.userId) throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      const actorOid = parseObjectId(req.userId, 'user ID');
      const convs = await Conversation.find({ 'members.userId': actorOid })
        .select({ _id: 1, name: 1, type: 1 })
        .lean();
      if (convs.length === 0) {
        const empty: StorageBreakdownDTO = { totalBytes: 0, totalFiles: 0, conversations: [] };
        res.status(200).json(empty);
        return;
      }
      const nameById = new Map(
        convs.map((c) => [c._id.toString(), c.name || (c.type === 'group' ? 'Group chat' : 'Direct chat')]),
      );
      const grouped = await Message.aggregate<{
        _id: { toString(): string };
        bytes: number;
        count: number;
      }>([
        {
          $match: {
            conversationId: { $in: convs.map((c) => c._id) },
            deletedAt: null,
            'attachment.size': { $gt: 0 },
          },
        },
        {
          $group: {
            _id: '$conversationId',
            bytes: { $sum: '$attachment.size' },
            count: { $sum: 1 },
          },
        },
        { $sort: { bytes: -1 } },
      ]);
      const items = grouped.map((g) => {
        const cid = g._id.toString();
        return {
          conversationId: cid,
          name: nameById.get(cid) ?? 'Chat',
          bytes: g.bytes,
          count: g.count,
        };
      });
      const dto: StorageBreakdownDTO = {
        totalBytes: items.reduce((sum, x) => sum + x.bytes, 0),
        totalFiles: items.reduce((sum, x) => sum + x.count, 0),
        conversations: items,
      };
      res.status(200).json(dto);
    }),
  );

  router.patch(
    '/me/guardian',
    requireAuth,
    guardianLimit,
    validate(setGuardianSchema),
    asyncHandler(async (req, res) => {
      if (!req.userId) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const actorOid = parseObjectId(req.userId, 'user ID');
      const { guardianUserId } = req.body as SetGuardianInput;

      const user = await User.findById(actorOid).exec();
      if (!user) {
        throw new HttpError(404, 'NOT_FOUND', 'User not found');
      }

      if (guardianUserId === null) {
        user.guardianUserId = null;
        await user.save();
        const avatarUrl =
          user.avatarKey && storage ? await storage.getDownloadUrl(user.avatarKey) : null;
        const pub = user.toPublic(avatarUrl);
        emitter?.toUser(req.userId, 'user:updated', pub);
        res.status(200).json({ guardianUserId: null, guardianName: null });
        return;
      }

      if (guardianUserId === req.userId) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Choose someone else as your Family Guardian');
      }
      const guardianOid = parseObjectId(guardianUserId, 'guardian user ID');
      const guardian = await User.findById(guardianOid, {
        name: 1,
        isBot: 1,
        isGuest: 1,
        isDemo: 1,
      }).lean();
      if (!guardian || guardian.isBot || guardian.isGuest || guardian.isDemo !== user.isDemo) {
        throw new HttpError(404, 'NOT_FOUND', 'Guardian user not found');
      }
      if (await areUsersBlocked(req.userId, guardianUserId)) {
        throw new HttpError(403, 'BLOCKED', 'Cannot select a blocked user as your Family Guardian');
      }
      user.guardianUserId = guardianOid;
      await user.save();
      const avatarUrl =
        user.avatarKey && storage ? await storage.getDownloadUrl(user.avatarKey) : null;
      emitter?.toUser(req.userId, 'user:updated', {
        ...user.toPublic(avatarUrl),
        guardianName: guardian.name,
      });
      res.status(200).json({ guardianUserId, guardianName: guardian.name });
    }),
  );

  router.delete(
    '/me',
    requireAuth,
    deleteAccountLimit,
    validate(deleteAccountSchema),
    asyncHandler(async (req, res) => {
      if (!req.userId) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const actorOid = parseObjectId(req.userId, 'user ID');
      const { currentPassword, twoStepPin } = req.body as DeleteAccountInput;

      const user = await User.findById(actorOid).exec();
      if (!user) {
        throw new HttpError(404, 'NOT_FOUND', 'User not found');
      }

      const needsPassword =
        Boolean(currentPassword) || (!user.isDemo && !user.isGuest && !user.googleId);
      if (needsPassword) {
        if (!currentPassword) {
          recordSecurityAudit({ actorId: req.userId, action: 'account_delete_failed', ip: req.ip, outcome: 'failure', log: req.log });
          throw new HttpError(
            401,
            'INVALID_CREDENTIALS',
            'Current password is required to delete your account',
          );
        }
        const ok = await verifyPassword(currentPassword, user.passwordHash);
        if (!ok) {
          recordSecurityAudit({ actorId: req.userId, action: 'account_delete_failed', ip: req.ip, outcome: 'failure', log: req.log });
          throw new HttpError(401, 'INVALID_CREDENTIALS', 'Incorrect current password');
        }
      }
      if (user.twoStepPinHash) {
        if (!twoStepPin) {
          throw new HttpError(403, 'TWO_STEP_REQUIRED', 'Enter your 6-digit two-step verification PIN to delete your account');
        }
        const pinOk = await verifyPassword(twoStepPin, user.twoStepPinHash);
        if (!pinOk) {
          recordSecurityAudit({ actorId: req.userId, action: 'account_delete_failed', ip: req.ip, outcome: 'failure', log: req.log });
          throw new HttpError(401, 'INVALID_TWO_STEP_PIN', 'Incorrect two-step verification PIN');
        }
      }

      const avatarKey = user.avatarKey;
      const actorHex = actorOid.toString().toLowerCase();
      const [ownedBots, userStories, userMsgsWithMedia, userPosts, userChannels, ownedBlobs] =
        await Promise.all([
          Bot.find({ ownerId: actorOid }, { botUserId: 1 }).lean(),
          Story.find({ authorId: actorOid, mediaKey: { $ne: null } }, { mediaKey: 1 }).lean(),
          Message.find(
            { senderId: actorOid, 'attachment.key': { $type: 'string' } },
            { _id: 1, 'attachment.key': 1 },
          ).lean(),
          ChannelPost.find({ authorId: actorOid, mediaKey: { $ne: null } }, { mediaKey: 1 }).lean(),
          Channel.find({ ownerId: actorOid, avatarKey: { $ne: null } }, { avatarKey: 1 }).lean(),
          UploadBlob.find({ ownerId: actorHex }, { key: 1 }).lean(),
        ]);

      const mediaKeysToDelete = Array.from(
        new Set(
          [
            avatarKey,
            ...userStories.map((s) => s.mediaKey),
            ...userMsgsWithMedia.map((m) => m.attachment?.key),
            ...userPosts.map((p) => p.mediaKey),
            ...userChannels.map((c) => c.avatarKey),
            ...ownedBlobs.map((b) => b.key),
          ].filter((k): k is string => typeof k === 'string' && k.length > 0),
        ),
      );

      await Promise.all([
        RefreshToken.deleteMany({ userId: actorOid }),
        DeviceKey.deleteMany({ userId: actorOid }),
        UserBackup.deleteMany({ userId: actorOid }),
        PhoneInvite.deleteMany({ inviterId: actorOid }),
        BroadcastList.deleteMany({ ownerId: actorOid }),
        ScheduledMessage.deleteMany({ senderId: actorOid }),
        MessageReminder.deleteMany({ userId: actorOid }),
        CallLink.deleteMany({ createdBy: actorOid }),
        BusinessProfile.deleteMany({ userId: actorOid }),
        Story.deleteMany({ authorId: actorOid }),
        ChannelPost.updateMany(
          { authorId: actorOid, mediaKey: { $ne: null } },
          { $set: { mediaKey: null, mediaMime: null, mediaName: null } },
        ),
        Channel.updateMany(
          { ownerId: actorOid, avatarKey: { $ne: null } },
          { $set: { avatarKey: null } },
        ),
        ...(userMsgsWithMedia.length > 0
          ? [
              Message.updateMany(
                { _id: { $in: userMsgsWithMedia.map((m) => m._id) } },
                { $set: { attachment: null } },
              ),
            ]
          : []),
        Bot.deleteMany({ ownerId: actorOid }),
        ...(ownedBots.length > 0
          ? [User.deleteMany({ _id: { $in: ownedBots.map((b) => b.botUserId) } })]
          : []),
      ]);

      await Promise.all([
        User.updateMany(
          {
            $or: [
              { contactUserIds: actorOid },
              { closeFriendIds: actorOid },
              { mutedStatusUserIds: actorOid },
              { blockedUserIds: actorOid },
            ],
          },
          {
            $pull: {
              contactUserIds: actorOid,
              closeFriendIds: actorOid,
              mutedStatusUserIds: actorOid,
              blockedUserIds: actorOid,
            },
          },
        ),
        User.updateMany({ guardianUserId: actorOid }, { $set: { guardianUserId: null } }),
      ]);

      await Conversation.updateMany(
        { 'members.userId': actorOid },
        { $pull: { members: { userId: actorOid } } },
      );
      await Conversation.deleteMany({ members: { $size: 0 } });

      if (mediaKeysToDelete.length > 0 && storage) {
        await storage.deleteKeys(mediaKeysToDelete).catch(() => undefined);
      }
      await UploadBlob.deleteMany({ ownerId: actorHex }).catch(() => undefined);

      // India DPDP Rules 6(1)(e) & 8(3): preserve security/processing logs for 1 year with TTL auto-purge.
      const oneYearFromNow = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
      await AuditLog.updateMany(
        { userId: actorOid, expiresAt: { $exists: false } },
        { $set: { expiresAt: oneYearFromNow, retentionClass: 'security_1y' } },
      ).catch(() => undefined);

      await User.deleteOne({ _id: actorOid });
      pushService?.disconnectNativeStreams(req.userId);
      recordSecurityAudit({ actorId: req.userId, action: 'account_deleted', ip: req.ip, outcome: 'success', log: req.log });
      if (clearRefreshCookie) {
        clearRefreshCookie(res);
      } else {
        res.clearCookie('rt', { path: '/api/auth' });
      }
      res.status(200).json({
        ok: true,
        deleted: true,
        retentionNotice:
          'Personal account data erased. Security and processing audit logs are retained for 1 year per India DPDP Rules 6(1)(e) & 8(3) and auto-purged thereafter.',
      });
    }),
  );

  return router;
}
