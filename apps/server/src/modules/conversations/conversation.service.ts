import crypto from 'node:crypto';
import type {
  ConversationDTO,
  ConversationMemberDTO,
  ConversationMetaInput,
  GroupSettingsInput,
  MessageDTO,
  UpdateGroupInput,
} from '@chat/shared';
import type { Types } from 'mongoose';
import { HttpError } from '../../lib/errors.js';
import { assertKeyOwnedBy, type StorageService } from '../../lib/storage.js';
import type { PresenceService, RealtimeEmitter } from '../../realtime/types.js';
import { Message } from '../messages/message.model.js';
import {
  isDuplicateKeyError,
  parseObjectId,
  type MessageService,
} from '../messages/message.service.js';
import { areUsersBlocked } from '../safety/blocks.js';
import { recordAuditLog } from '../safety/auditLog.model.js';
import { User, sanitizePeerUser, type IUser, type UserDocument } from '../users/user.model.js';
import { Conversation, type ConversationDocument } from './conversation.model.js';

export interface ConversationServiceDeps {
  messageService: MessageService;
  emitter: RealtimeEmitter;
  presence: PresenceService;
  storage?: StorageService;
  onMemberRemoved?: (conversationId: string, userId: string) => void | Promise<void>;
}

export interface CreateDirectResult {
  conversation: ConversationDTO;
  created: boolean;
}

export interface ConversationService {
  canTalk(
    a: Pick<IUser, 'isDemo' | 'demoPairId'>,
    b: Pick<IUser, 'isDemo' | 'demoPairId'>,
  ): boolean;
  assertMember(conversationId: string, userId: string): Promise<ConversationDocument>;
  toDTO(conv: ConversationDocument, viewerUserId: string): Promise<ConversationDTO>;
  listForUser(userId: string): Promise<ConversationDTO[]>;
  getPeerUserIds(userId: string): Promise<string[]>;
  createDirect(
    actorId: string,
    targetUserId: string,
    opts?: { isSecretChat?: boolean },
  ): Promise<CreateDirectResult>;
  createSelf(actorId: string): Promise<CreateDirectResult>;
  createGroup(
    actorId: string,
    input: { name: string; memberIds: string[] },
  ): Promise<ConversationDTO>;
  renameGroup(actorId: string, conversationId: string, name: string): Promise<ConversationDTO>;
  updateGroup(
    actorId: string,
    conversationId: string,
    input: UpdateGroupInput,
  ): Promise<ConversationDTO>;
  pinMessage(
    actorId: string,
    conversationId: string,
    messageId: string | null,
  ): Promise<ConversationDTO>;
  setMarkedUnread(
    actorId: string,
    conversationId: string,
    unread: boolean,
  ): Promise<ConversationDTO>;
  updateMemberMeta(
    actorId: string,
    conversationId: string,
    input: ConversationMetaInput,
  ): Promise<ConversationDTO>;
  setDisappearingTimer(
    actorId: string,
    conversationId: string,
    ttlSeconds: number | null,
  ): Promise<ConversationDTO>;
  clearChat(actorId: string, conversationId: string): Promise<ConversationDTO>;
  deleteChat(actorId: string, conversationId: string): Promise<void>;
  addMembers(
    actorId: string,
    conversationId: string,
    userIds: string[],
  ): Promise<ConversationDTO>;
  removeMember(
    actorId: string,
    conversationId: string,
    targetUserId: string,
  ): Promise<ConversationDTO | null>;
  promoteAdmin(
    actorId: string,
    conversationId: string,
    targetUserId: string,
  ): Promise<ConversationDTO>;
  setMemberTag(
    actorId: string,
    conversationId: string,
    targetUserId: string,
    tag: string | null,
  ): Promise<ConversationDTO>;
  updateSettings(
    actorId: string,
    conversationId: string,
    input: GroupSettingsInput,
  ): Promise<ConversationDTO>;
  joinByInviteCode(
    actorId: string,
    inviteCode: string,
  ): Promise<{ status: 'joined' | 'pending'; conversation?: ConversationDTO }>;
  approvePendingMember(
    actorId: string,
    conversationId: string,
    targetUserId: string,
  ): Promise<ConversationDTO>;
  rejectPendingMember(
    actorId: string,
    conversationId: string,
    targetUserId: string,
  ): Promise<ConversationDTO>;
}

const UNREAD_MESSAGE_TYPES = [
  'text',
  'image',
  'video',
  'file',
  'audio',
  'poll',
  'checklist',
  'event',
  'location',
  'contact',
  'sticker',
];

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function mapLastMessage(conv: ConversationDocument): MessageDTO | null {
  if (!conv.lastMessage) return null;
  const isDeleted = Boolean(conv.lastMessage.deletedAt);
  return {
    id: conv.lastMessage.id.toString(),
    conversationId: conv._id.toString(),
    senderId: conv.lastMessage.senderId ? conv.lastMessage.senderId.toString() : null,
    type: conv.lastMessage.type,
    text: isDeleted ? '' : conv.lastMessage.text,
    clientId: conv.lastMessage.clientId,
    createdAt: conv.lastMessage.createdAt.toISOString(),
    deliveredTo: conv.lastMessage.deliveredTo.map((id) => id.toString()),
    attachment:
      !isDeleted && conv.lastMessage.attachmentName
        ? {
            key: '',
            url: '',
            name: conv.lastMessage.attachmentName,
            size: 0,
            mime: '',
          }
        : null,
    deletedAt: conv.lastMessage.deletedAt ? conv.lastMessage.deletedAt.toISOString() : null,
    ephemeral: conv.lastMessage.ephemeral
      ? {
          ttlSeconds: conv.lastMessage.ephemeral.ttlSeconds,
          expiresAt: conv.lastMessage.ephemeral.expiresAt
            ? conv.lastMessage.ephemeral.expiresAt.toISOString()
            : null,
        }
      : null,
    silent: Boolean(conv.lastMessage.silent),
  };
}

export function createConversationService({
  messageService,
  emitter,
  presence,
  storage,
  onMemberRemoved,
}: ConversationServiceDeps): ConversationService {
  function canTalk(
    a: Pick<IUser, 'isDemo' | 'demoPairId'>,
    b: Pick<IUser, 'isDemo' | 'demoPairId'>,
  ): boolean {
    if (!a.isDemo && !b.isDemo) {
      return true;
    }
    if (a.isDemo && b.isDemo) {
      return (
        typeof a.demoPairId === 'string' &&
        a.demoPairId.length > 0 &&
        a.demoPairId === b.demoPairId
      );
    }
    return false;
  }

  async function assertMember(
    conversationId: string,
    userId: string,
  ): Promise<ConversationDocument> {
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const userOid = parseObjectId(userId, 'user ID');
    const conv = await Conversation.findOne({ _id: convOid, 'members.userId': userOid });
    if (!conv) {
      throw new HttpError(404, 'NOT_FOUND', 'Conversation not found');
    }
    if (conv.isEphemeralRoom && conv.expiresAt && conv.expiresAt.getTime() <= Date.now()) {
      throw new HttpError(410, 'ROOM_EXPIRED', 'This allgood? Room has expired');
    }
    return conv;
  }

  async function computeUnreadCountsBatch(
    convs: ConversationDocument[],
    viewerUserId: string,
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (convs.length === 0) return counts;

    const viewerOid = parseObjectId(viewerUserId, 'user ID');
    const viewerHex = viewerOid.toString();
    const convClauses: Record<string, unknown>[] = [];

    for (const conv of convs) {
      const member = conv.members.find((m) => m.userId.toString() === viewerHex);
      if (!member) continue;
      const clause: Record<string, unknown> = { conversationId: conv._id };
      if (member.lastReadMessageId) {
        clause._id = { $gt: member.lastReadMessageId };
      }
      if (member.clearedBefore) {
        clause.createdAt = { $gt: member.clearedBefore };
      }
      convClauses.push(clause);
    }

    if (convClauses.length === 0) return counts;

    const rows = await Message.aggregate<{ _id: Types.ObjectId; count: number }>([
      {
        $match: {
          $or: convClauses,
          type: { $in: UNREAD_MESSAGE_TYPES },
          deletedAt: null,
          deletedFor: { $ne: viewerOid },
          senderId: { $ne: viewerOid },
        },
      },
      {
        $group: {
          _id: '$conversationId',
          count: { $sum: 1 },
        },
      },
    ]).exec();

    for (const row of rows) {
      counts.set(row._id.toString(), row.count);
    }
    return counts;
  }

  async function computeUnreadCount(
    conv: ConversationDocument,
    viewerUserId: string,
  ): Promise<number> {
    const viewerOid = parseObjectId(viewerUserId, 'user ID');
    const viewerHex = viewerOid.toString();
    const member = conv.members.find((m) => m.userId.toString() === viewerHex);
    if (!member) return 0;

    const filter: Record<string, unknown> = {
      conversationId: conv._id,
      type: { $in: UNREAD_MESSAGE_TYPES },
      deletedAt: null,
      deletedFor: { $ne: viewerOid },
      senderId: { $ne: viewerOid },
    };
    if (member.lastReadMessageId) {
      filter._id = { $gt: member.lastReadMessageId };
    }
    if (member.clearedBefore) {
      filter.createdAt = { $gt: member.clearedBefore };
    }
    return Message.countDocuments(filter);
  }

  function buildDTO(
    conv: ConversationDocument,
    usersMap: Map<string, UserDocument>,
    onlineMap: Record<string, boolean>,
    avatarUrls: Map<string, string>,
    pinnedMap: Map<string, MessageDTO>,
    unreadCount: number,
    viewerUserId?: string,
  ): ConversationDTO {
    const members: ConversationMemberDTO[] = [];
    for (const member of conv.members) {
      const uid = member.userId.toString();
      const user = usersMap.get(uid);
      if (!user) continue;
      const avatarUrl = user.avatarKey ? (avatarUrls.get(user.avatarKey) ?? null) : null;
      const hideEmail = Boolean(conv.isEphemeralRoom) && uid !== viewerUserId;
      const isViewerSelf = uid === viewerUserId;
      const isContact = Boolean(
        viewerUserId && user.contactUserIds?.some((id) => id.toString() === viewerUserId),
      );
      const hideLastSeen =
        !isViewerSelf &&
        (user.privacy?.showLastSeen === 'nobody' ||
          (user.privacy?.showLastSeen === 'contacts' && !isContact));
      const hidePhoto =
        !isViewerSelf &&
        (user.privacy?.profilePhoto === 'nobody' ||
          (user.privacy?.profilePhoto === 'contacts' && !isContact));
      const hideAbout =
        !isViewerSelf &&
        (user.privacy?.about === 'nobody' ||
          (user.privacy?.about === 'contacts' && !isContact));
      const pub = user.toPublic(hidePhoto ? null : avatarUrl);
      const safePub = isViewerSelf ? pub : sanitizePeerUser(pub);
      members.push({
        user: {
          ...safePub,
          email: hideEmail || user.isGuest || user.isDemo ? '' : safePub.email,
          bio: hideAbout ? null : safePub.bio,
          lastSeen: hideLastSeen ? null : safePub.lastSeen,
          online: hideLastSeen ? false : Boolean(onlineMap[uid]),
        },
        role: member.role,
        customTag: member.customTag ?? null,
        lastReadMessageId: member.lastReadMessageId ? member.lastReadMessageId.toString() : null,
        joinedAt: member.joinedAt.toISOString(),
      });
    }

    const viewerMember = viewerUserId
      ? conv.members.find((m) => m.userId.toString() === viewerUserId)
      : undefined;
    let blockedByMe = false;
    let blockedByOther = false;
    if (conv.type === 'direct' && viewerUserId) {
      const otherMember = conv.members.find((m) => m.userId.toString() !== viewerUserId);
      if (otherMember) {
        const otherId = otherMember.userId.toString();
        const viewerDoc = usersMap.get(viewerUserId);
        const otherDoc = usersMap.get(otherId);
        blockedByMe = Boolean(
          viewerDoc?.blockedUserIds?.some((id) => id.toString() === otherId),
        );
        blockedByOther = Boolean(
          otherDoc?.blockedUserIds?.some((id) => id.toString() === viewerUserId),
        );
      }
    }

    const convAvatarUrl = conv.avatarKey ? (avatarUrls.get(conv.avatarKey) ?? null) : null;
    const pinnedId = conv.pinnedMessageId?.toString();

    const isViewerAdmin = Boolean(
      viewerMember && viewerMember.role === 'admin',
    );
    const pendingMembers =
      isViewerAdmin && conv.pendingMemberIds && conv.pendingMemberIds.length > 0
        ? conv.pendingMemberIds
            .map((pid) => usersMap.get(pid.toString()))
            .filter((u): u is UserDocument => Boolean(u))
            .map((u) => sanitizePeerUser(u.toPublic(u.avatarKey ? (avatarUrls.get(u.avatarKey) ?? null) : null)))
        : [];

    const rawLast = mapLastMessage(conv);
    const hideLastForClear = Boolean(
      viewerMember?.clearedBefore &&
        conv.lastMessage &&
        conv.lastMessage.createdAt.getTime() <= viewerMember.clearedBefore.getTime(),
    );

    return {
      id: conv._id.toString(),
      type: conv.type,
      name: conv.name ?? null,
      avatarUrl: convAvatarUrl,
      members,
      lastMessage: hideLastForClear ? null : rawLast,
      updatedAt: conv.updatedAt.toISOString(),
      unreadCount,
      pinnedMessage: pinnedId ? (pinnedMap.get(pinnedId) ?? null) : null,
      isEphemeralRoom: Boolean(conv.isEphemeralRoom),
      roomCode: conv.roomCode ?? null,
      expiresAt: conv.expiresAt ? conv.expiresAt.toISOString() : null,
      markedUnread: Boolean(viewerMember?.markedUnread),
      blockedByMe,
      blockedByOther,
      inviteCode: isViewerAdmin ? (conv.inviteCode ?? null) : null,
      onlyAdminsCanPost: Boolean(conv.onlyAdminsCanPost),
      requireApproval: Boolean(conv.requireApproval),
      ...(isViewerAdmin ? { pendingMembers } : {}),
      communityId: conv.communityId ? conv.communityId.toString() : null,
      topicName: conv.topicName ?? null,
      isSecretChat: Boolean(conv.isSecretChat),
      encryptionMode: conv.isSecretChat ? 'e2ee' : 'cloud',
      pinnedAt: viewerMember?.pinnedAt ? viewerMember.pinnedAt.toISOString() : null,
      archived: Boolean(viewerMember?.archived),
      folder: viewerMember?.folder ?? null,
      locked: Boolean(viewerMember?.locked),
      mutedUntil: viewerMember?.mutedUntil ? viewerMember.mutedUntil.toISOString() : null,
      favorite: Boolean(viewerMember?.favorite),
      notifyMode: viewerMember?.notifyMode ?? 'all',
      mediaVisibility: viewerMember?.mediaVisibility ?? 'default',
      disappearingTtlSec: conv.disappearingTtlSec ?? null,
    };
  }

  async function resolvePinnedMap(convs: ConversationDocument[]): Promise<Map<string, MessageDTO>> {
    const pinnedIds = convs
      .map((c) => c.pinnedMessageId)
      .filter((id): id is Types.ObjectId => Boolean(id));
    const map = new Map<string, MessageDTO>();
    if (pinnedIds.length === 0) return map;

    const docs = await Message.find({
      _id: { $in: pinnedIds },
      deletedAt: null,
      $or: [{ ephemeral: null }, { 'ephemeral.expiresAt': { $ne: null } }],
    }).exec();
    const dtos = await messageService.hydrateMessages(docs);
    for (const dto of dtos) {
      map.set(dto.id, dto);
    }
    return map;
  }

  async function resolveAvatarUrls(
    convs: ConversationDocument[],
    users: UserDocument[],
  ): Promise<Map<string, string>> {
    if (!storage) return new Map();
    const keys: string[] = [];
    for (const c of convs) {
      if (c.avatarKey) keys.push(c.avatarKey);
    }
    for (const u of users) {
      if (u.avatarKey) keys.push(u.avatarKey);
    }
    return keys.length > 0 ? storage.getDownloadUrls(keys) : new Map();
  }

  async function toDTOsForUser(
    convs: ConversationDocument[],
    viewerUserId: string,
  ): Promise<ConversationDTO[]> {
    if (convs.length === 0) return [];

    const uniqueUserIds = new Set<string>();
    for (const conv of convs) {
      for (const member of conv.members) {
        uniqueUserIds.add(member.userId.toString());
      }
      for (const pid of conv.pendingMemberIds ?? []) {
        uniqueUserIds.add(pid.toString());
      }
    }

    const userIdList = Array.from(uniqueUserIds);
    const [users, onlineMap, unreadCountMap, pinnedMap] = await Promise.all([
      User.find({ _id: { $in: userIdList } }).exec(),
      presence.isOnline(userIdList),
      computeUnreadCountsBatch(convs, viewerUserId),
      resolvePinnedMap(convs),
    ]);
    const avatarUrls = await resolveAvatarUrls(convs, users);

    const usersMap = new Map<string, UserDocument>();
    for (const user of users) {
      usersMap.set(user._id.toString(), user);
    }

    return convs.map((conv) =>
      buildDTO(
        conv,
        usersMap,
        onlineMap,
        avatarUrls,
        pinnedMap,
        unreadCountMap.get(conv._id.toString()) ?? 0,
        viewerUserId,
      ),
    );
  }

  async function toDTOsPerRecipient(
    conv: ConversationDocument,
    recipientIds: string[],
  ): Promise<Map<string, ConversationDTO>> {
    const uniqueMemberIds = Array.from(new Set(conv.members.map((m) => m.userId.toString())));
    const uniqueRecipients = Array.from(new Set(recipientIds));
    const [users, onlineMap, unreadEntries, pinnedMap] = await Promise.all([
      User.find({ _id: { $in: uniqueMemberIds } }).exec(),
      presence.isOnline(uniqueMemberIds),
      Promise.all(
        uniqueRecipients.map(
          async (uid): Promise<[string, number]> => [uid, await computeUnreadCount(conv, uid)],
        ),
      ),
      resolvePinnedMap([conv]),
    ]);
    const avatarUrls = await resolveAvatarUrls([conv], users);

    const usersMap = new Map<string, UserDocument>();
    for (const user of users) {
      usersMap.set(user._id.toString(), user);
    }

    const dtoByRecipient = new Map<string, ConversationDTO>();
    for (const [uid, unreadCount] of unreadEntries) {
      dtoByRecipient.set(
        uid,
        buildDTO(conv, usersMap, onlineMap, avatarUrls, pinnedMap, unreadCount, uid),
      );
    }
    return dtoByRecipient;
  }

  async function toDTO(conv: ConversationDocument, viewerUserId: string): Promise<ConversationDTO> {
    const viewerHex = parseObjectId(viewerUserId, 'user ID').toString();
    const [dto] = await toDTOsForUser([conv], viewerHex);
    return dto!;
  }

  async function listForUser(userId: string): Promise<ConversationDTO[]> {
    const userOid = parseObjectId(userId, 'user ID');
    const now = new Date();
    const convs = await Conversation.find({
      members: {
        $elemMatch: {
          userId: userOid,
          $or: [{ hiddenAt: null }, { hiddenAt: { $exists: false } }],
        },
      },
      $or: [{ isEphemeralRoom: { $ne: true } }, { expiresAt: { $gt: now } }],
    })
      .sort({ updatedAt: -1 })
      .exec();
    return toDTOsForUser(convs, userOid.toString());
  }

  async function getPeerUserIds(userId: string): Promise<string[]> {
    const userOid = parseObjectId(userId, 'user ID');
    const userHex = userOid.toString();
    const convs = await Conversation.find({ 'members.userId': userOid })
      .select({ 'members.userId': 1 })
      .lean();

    const peers = new Set<string>();
    for (const conv of convs) {
      for (const member of conv.members) {
        const memberId = member.userId.toString();
        if (memberId !== userHex) {
          peers.add(memberId);
        }
      }
    }
    return Array.from(peers);
  }

  async function createDirect(
    actorId: string,
    targetUserId: string,
    opts?: { isSecretChat?: boolean },
  ): Promise<CreateDirectResult> {
    const isSecretChat = Boolean(opts?.isSecretChat);
    const actorOid = parseObjectId(actorId, 'user ID');
    const targetOid = parseObjectId(targetUserId, 'user ID');
    const actorHex = actorOid.toString();
    const targetHex = targetOid.toString();

    if (actorHex === targetHex) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Cannot start a direct conversation with yourself');
    }

    const [actor, target] = await Promise.all([
      User.findById(actorOid).exec(),
      User.findById(targetOid).exec(),
    ]);
    if (!actor) {
      throw new HttpError(401, 'UNAUTHORIZED', 'User not found');
    }
    if (!target) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    if (target.isBot) {
      throw new HttpError(403, 'FORBIDDEN', 'Cannot start a direct conversation with a bot');
    }
    if (!canTalk(actor, target)) {
      throw new HttpError(403, 'FORBIDDEN', 'Cannot start a conversation with this user');
    }
    if (await areUsersBlocked(actorHex, targetHex)) {
      throw new HttpError(403, 'BLOCKED', 'Cannot start a conversation while blocked');
    }

    const [first, second] = [actorHex, targetHex].sort();
    const directKey = isSecretChat ? `secret:${first}:${second}` : `${first}:${second}`;

    // Auto-save real peers to both users' permanent MongoDB contacts list so they persist across sign-out/sign-in.
    if (!actor.isDemo && !actor.isGuest && !target.isDemo && !target.isBot && !target.isGuest) {
      await Promise.all([
        User.updateOne({ _id: actorOid }, { $addToSet: { contactUserIds: targetOid } }),
        User.updateOne({ _id: targetOid }, { $addToSet: { contactUserIds: actorOid } }),
      ]).catch(() => undefined);
    }

    const existing = await Conversation.findOne({ directKey }).exec();
    if (existing) {
      const myMember = existing.members.find((m) => m.userId.toString() === actorHex);
      if (myMember?.hiddenAt) {
        myMember.hiddenAt = null;
        await existing.save();
        const dto = await toDTO(existing, actorHex);
        emitter.toUser(actorHex, 'conversation:new', dto);
        return { conversation: dto, created: false };
      }
      return { conversation: await toDTO(existing, actorHex), created: false };
    }

    const now = new Date();
    let created: ConversationDocument;
    try {
      created = await Conversation.create({
        type: 'direct',
        directKey,
        isSecretChat,
        members: [
          { userId: actorOid, role: 'member', joinedAt: now },
          { userId: targetOid, role: 'member', joinedAt: now },
        ],
      });
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        const concurrent = await Conversation.findOne({ directKey }).exec();
        if (concurrent) {
          return { conversation: await toDTO(concurrent, actorHex), created: false };
        }
      }
      throw err;
    }

    if (isSecretChat) {
      await recordAuditLog(actorOid, 'secret_chat_created', { peerId: targetHex });
    }

    const convId = created._id.toString();
    await emitter.joinConversation([actorHex, targetHex], convId);

    const dtoByUser = await toDTOsPerRecipient(created, [actorHex, targetHex]);
    emitter.toUser(actorHex, 'conversation:new', dtoByUser.get(actorHex)!);
    emitter.toUser(targetHex, 'conversation:new', dtoByUser.get(targetHex)!);

    return { conversation: dtoByUser.get(actorHex)!, created: true };
  }

  async function createGroup(
    actorId: string,
    input: { name: string; memberIds: string[] },
  ): Promise<ConversationDTO> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const actorHex = actorOid.toString();
    const validatedIds = input.memberIds.map((id) => parseObjectId(id, 'member user ID').toString());
    const uniqueMemberIds = Array.from(new Set(validatedIds)).filter((id) => id !== actorHex);

    if (uniqueMemberIds.length === 0) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Group must include at least one other member');
    }

    const uniqueMemberOids: Types.ObjectId[] = uniqueMemberIds.map((id) =>
      parseObjectId(id, 'member user ID'),
    );

    const [actor, targets] = await Promise.all([
      User.findById(actorOid).exec(),
      User.find({ _id: { $in: uniqueMemberOids } }).exec(),
    ]);
    if (!actor) {
      throw new HttpError(401, 'UNAUTHORIZED', 'User not found');
    }
    if (targets.length !== uniqueMemberOids.length) {
      throw new HttpError(404, 'NOT_FOUND', 'One or more users not found');
    }

    for (const target of targets) {
      if (target.isBot) {
        throw new HttpError(403, 'FORBIDDEN', 'Cannot add bot users to a group');
      }
      if (!canTalk(actor, target)) {
        throw new HttpError(403, 'FORBIDDEN', 'Cannot add user outside your pair');
      }
      const groupPref = target.privacy?.groupAdd ?? 'everyone';
      if (groupPref === 'nobody') {
        throw new HttpError(403, 'FORBIDDEN', `${target.name} does not allow being added to groups`);
      }
      if (
        groupPref === 'contacts' &&
        !(target.contactUserIds ?? []).some((id) => id.toString() === actorHex)
      ) {
        throw new HttpError(403, 'FORBIDDEN', `${target.name} only allows contacts to add them to groups`);
      }
    }

    const now = new Date();
    const conv = await Conversation.create({
      type: 'group',
      name: input.name,
      members: [
        { userId: actorOid, role: 'admin', joinedAt: now },
        ...uniqueMemberOids.map((uid) => ({
          userId: uid,
          role: 'member' as const,
          joinedAt: now,
        })),
      ],
    });

    const convId = conv._id.toString();
    await messageService.addSystemMessage(convId, `${actor.name} created group "${input.name}"`);

    const updatedConv = (await Conversation.findById(conv._id).exec()) ?? conv;
    const allMemberIds = [actorHex, ...uniqueMemberIds];
    await emitter.joinConversation(allMemberIds, convId);

    const dtoByUser = await toDTOsPerRecipient(updatedConv, allMemberIds);
    for (const memberId of allMemberIds) {
      emitter.toUser(memberId, 'conversation:new', dtoByUser.get(memberId)!);
    }

    return dtoByUser.get(actorHex)!;
  }

  function requireGroupAdmin(conv: ConversationDocument, actorHex: string, action: string): void {
    if (conv.type !== 'group') {
      throw new HttpError(400, 'BAD_REQUEST', `Only group conversations support ${action}`);
    }
    const actorMember = conv.members.find((m) => m.userId.toString() === actorHex);
    if (!actorMember || actorMember.role !== 'admin') {
      throw new HttpError(403, 'FORBIDDEN', `Only group admins can ${action}`);
    }
  }

  async function updateGroup(
    actorId: string,
    conversationId: string,
    input: UpdateGroupInput,
  ): Promise<ConversationDTO> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const actorHex = actorOid.toString();
    const convId = parseObjectId(conversationId, 'conversation ID').toString();

    const conv = await assertMember(convId, actorHex);
    requireGroupAdmin(conv, actorHex, 'update the group');

    const actor = await User.findById(actorOid).exec();
    const actorName = actor?.name ?? 'Someone';
    const systemTexts: string[] = [];

    if (input.name !== undefined && input.name !== conv.name) {
      conv.name = input.name;
      systemTexts.push(`${actorName} renamed the group to "${input.name}"`);
    }

    let prevAvatarToDelete: string | undefined;
    if (input.avatarKey !== undefined) {
      const prevKey = conv.avatarKey;
      if (input.avatarKey === null) {
        conv.avatarKey = undefined;
        systemTexts.push(`${actorName} removed the group icon`);
      } else {
        assertKeyOwnedBy(input.avatarKey, actorHex, 'avatar');
        conv.avatarKey = input.avatarKey;
        systemTexts.push(`${actorName} updated the group icon`);
      }
      if (prevKey && prevKey !== conv.avatarKey) {
        prevAvatarToDelete = prevKey;
      }
    }

    await conv.save();
    if (input.avatarKey && storage) {
      await storage.markReferenced([input.avatarKey]).catch(() => undefined);
    }
    if (prevAvatarToDelete && storage) {
      await storage.deleteKeys([prevAvatarToDelete]).catch(() => undefined);
    }

    const sysMsgs: MessageDTO[] = [];
    for (const text of systemTexts) {
      sysMsgs.push(await messageService.addSystemMessage(convId, text));
    }

    const updatedConv = (await Conversation.findById(conv._id).exec()) ?? conv;
    const memberIds = updatedConv.members.map((m) => m.userId.toString());
    const dtoByUser = await toDTOsPerRecipient(updatedConv, memberIds);

    for (const sysMsg of sysMsgs) {
      emitter.toConversation(convId, 'message:new', sysMsg);
    }
    for (const memberId of memberIds) {
      emitter.toUser(memberId, 'conversation:updated', dtoByUser.get(memberId)!);
    }

    return dtoByUser.get(actorHex)!;
  }

  async function renameGroup(
    actorId: string,
    conversationId: string,
    name: string,
  ): Promise<ConversationDTO> {
    return updateGroup(actorId, conversationId, { name });
  }

  async function pinMessage(
    actorId: string,
    conversationId: string,
    messageId: string | null,
  ): Promise<ConversationDTO> {
    const actorHex = parseObjectId(actorId, 'user ID').toString();
    const convId = parseObjectId(conversationId, 'conversation ID').toString();
    const conv = await assertMember(convId, actorHex);

    if (messageId === null) {
      conv.pinnedMessageId = null;
    } else {
      const msgOid = parseObjectId(messageId, 'message ID');
      const target = await Message.findOne({
        _id: msgOid,
        conversationId: conv._id,
        deletedAt: null,
      })
        .select({ _id: 1, ephemeral: 1, viewOnce: 1 })
        .lean();
      if (!target) {
        throw new HttpError(404, 'NOT_FOUND', 'Message not found');
      }
      if (target.ephemeral && !target.ephemeral.expiresAt) {
        throw new HttpError(400, 'BAD_REQUEST', 'Unrevealed whisper messages cannot be pinned');
      }
      if (target.viewOnce) {
        throw new HttpError(400, 'BAD_REQUEST', 'View-once media cannot be pinned');
      }
      conv.pinnedMessageId = msgOid;
    }

    await conv.save();

    const memberIds = conv.members.map((m) => m.userId.toString());
    const dtoByUser = await toDTOsPerRecipient(conv, memberIds);
    for (const memberId of memberIds) {
      emitter.toUser(memberId, 'conversation:updated', dtoByUser.get(memberId)!);
    }
    return dtoByUser.get(actorHex)!;
  }

  async function addMembers(
    actorId: string,
    conversationId: string,
    userIds: string[],
  ): Promise<ConversationDTO> {
    const validatedIds = userIds.map((id) => parseObjectId(id, 'user ID').toString());
    const actorHex = parseObjectId(actorId, 'user ID').toString();
    const convId = parseObjectId(conversationId, 'conversation ID').toString();

    const conv = await assertMember(convId, actorHex);
    requireGroupAdmin(conv, actorHex, 'add members');

    const existingIds = new Set(conv.members.map((m) => m.userId.toString()));
    const toAddIds = Array.from(new Set(validatedIds)).filter((id) => !existingIds.has(id));

    if (toAddIds.length === 0) {
      return toDTO(conv, actorHex);
    }

    const toAddOids = toAddIds.map((id) => parseObjectId(id, 'user ID'));
    const existingOids = conv.members.map((m) => m.userId);

    const [candidates, existingUsers] = await Promise.all([
      User.find({ _id: { $in: toAddOids } }).exec(),
      User.find({ _id: { $in: existingOids } }).exec(),
    ]);

    if (candidates.length !== toAddOids.length) {
      throw new HttpError(404, 'NOT_FOUND', 'One or more users not found');
    }

    for (const candidate of candidates) {
      if (candidate.isBot) {
        throw new HttpError(403, 'FORBIDDEN', 'Cannot add bot users to a group');
      }
      for (const existingUser of existingUsers) {
        if (!canTalk(candidate, existingUser)) {
          throw new HttpError(403, 'FORBIDDEN', 'Cannot add user outside conversation scope');
        }
      }
      const groupPref = candidate.privacy?.groupAdd ?? 'everyone';
      if (groupPref === 'nobody') {
        throw new HttpError(403, 'FORBIDDEN', `${candidate.name} does not allow being added to groups`);
      }
      if (
        groupPref === 'contacts' &&
        !(candidate.contactUserIds ?? []).some((id) => id.toString() === actorHex)
      ) {
        throw new HttpError(403, 'FORBIDDEN', `${candidate.name} only allows contacts to add them to groups`);
      }
    }

    const existingUsersMap = new Map(existingUsers.map((u) => [u._id.toString(), u]));
    const actorName = existingUsersMap.get(actorHex)?.name ?? 'Someone';
    const addedNames = candidates.map((u) => u.name).join(', ');
    const now = new Date();

    for (const uid of toAddOids) {
      conv.members.push({ userId: uid, role: 'member', joinedAt: now });
    }
    await conv.save();

    const sysMsg = await messageService.addSystemMessage(
      convId,
      `${actorName} added ${addedNames}`,
    );

    const updatedConv = (await Conversation.findById(conv._id).exec()) ?? conv;
    await emitter.joinConversation(toAddIds, convId);

    const allMemberIds = updatedConv.members.map((m) => m.userId.toString());
    const dtoByUser = await toDTOsPerRecipient(updatedConv, allMemberIds);
    for (const addedId of toAddIds) {
      emitter.toUser(addedId, 'conversation:new', dtoByUser.get(addedId)!);
    }
    for (const existingId of existingIds) {
      emitter.toUser(existingId, 'conversation:updated', dtoByUser.get(existingId)!);
    }
    emitter.toConversation(convId, 'message:new', sysMsg);

    return dtoByUser.get(actorHex)!;
  }

  async function removeMember(
    actorId: string,
    conversationId: string,
    targetUserId: string,
  ): Promise<ConversationDTO | null> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const targetOid = parseObjectId(targetUserId, 'user ID');
    const actorHex = actorOid.toString();
    const targetHex = targetOid.toString();
    const convId = parseObjectId(conversationId, 'conversation ID').toString();

    const conv = await assertMember(convId, actorHex);

    if (conv.type !== 'group') {
      throw new HttpError(400, 'BAD_REQUEST', 'Only group conversations support removing members');
    }

    const isSelf = actorHex === targetHex;
    const actorMember = conv.members.find((m) => m.userId.toString() === actorHex);
    if (!isSelf && (!actorMember || actorMember.role !== 'admin')) {
      throw new HttpError(403, 'FORBIDDEN', 'Only group admins can remove members');
    }

    const targetIndex = conv.members.findIndex((m) => m.userId.toString() === targetHex);
    if (targetIndex === -1) {
      throw new HttpError(404, 'NOT_FOUND', 'Member not found in conversation');
    }

    const [actorDoc, targetDoc] = await Promise.all([
      User.findById(actorOid).exec(),
      isSelf ? Promise.resolve(null) : User.findById(targetOid).exec(),
    ]);
    const actorName = actorDoc?.name ?? 'Someone';
    const targetName = isSelf ? actorName : (targetDoc?.name ?? 'Someone');

    conv.members.splice(targetIndex, 1);

    if (conv.members.length === 0) {
      if (storage) {
        const msgs = await Message.find({ conversationId: conv._id, 'attachment.key': { $exists: true } })
          .select({ 'attachment.key': 1 })
          .lean();
        const keys = msgs
          .map((m) => m.attachment?.key)
          .filter((k): k is string => Boolean(k));
        if (conv.avatarKey) keys.push(conv.avatarKey);
        if (keys.length > 0) await storage.deleteKeys(keys).catch(() => undefined);
      }
      await Promise.all([
        Message.deleteMany({ conversationId: conv._id }).exec(),
        Conversation.deleteOne({ _id: conv._id }).exec(),
      ]);
      await emitter.leaveConversation(targetHex, convId);
      if (onMemberRemoved) {
        await Promise.resolve(onMemberRemoved(convId, targetHex)).catch(() => undefined);
      }
      emitter.toUser(targetHex, 'conversation:removed', { conversationId: convId });
      return null;
    }

    let promotedName: string | null = null;
    const hasAdmin = conv.members.some((m) => m.role === 'admin');
    if (!hasAdmin) {
      const sorted = [...conv.members].sort((a, b) => {
        const timeDiff = a.joinedAt.getTime() - b.joinedAt.getTime();
        if (timeDiff !== 0) return timeDiff;
        const idA = a._id?.toString() ?? a.userId.toString();
        const idB = b._id?.toString() ?? b.userId.toString();
        return compareLex(idA, idB);
      });
      const successor = sorted[0]!;
      successor.role = 'admin';
      const successorDoc = await User.findById(successor.userId).exec();
      promotedName = successorDoc?.name ?? 'Someone';
    }

    await conv.save();

    await emitter.leaveConversation(targetHex, convId);
    if (onMemberRemoved) {
      await Promise.resolve(onMemberRemoved(convId, targetHex)).catch(() => undefined);
    }
    emitter.toUser(targetHex, 'conversation:removed', { conversationId: convId });

    const leaveText = isSelf
      ? `${actorName} left the group`
      : `${actorName} removed ${targetName}`;
    const leaveMsg = await messageService.addSystemMessage(convId, leaveText);
    emitter.toConversation(convId, 'message:new', leaveMsg);

    if (promotedName !== null) {
      const promoteMsg = await messageService.addSystemMessage(
        convId,
        `${promotedName} is now an admin`,
      );
      emitter.toConversation(convId, 'message:new', promoteMsg);
    }

    const updatedConv = (await Conversation.findById(conv._id).exec()) ?? conv;
    const remainingIds = updatedConv.members.map((m) => m.userId.toString());
    const recipients = remainingIds.includes(actorHex) ? remainingIds : [...remainingIds, actorHex];
    const dtoByUser = await toDTOsPerRecipient(updatedConv, recipients);
    for (const memberId of remainingIds) {
      emitter.toUser(memberId, 'conversation:updated', dtoByUser.get(memberId)!);
    }

    return dtoByUser.get(actorHex)!;
  }

  async function promoteAdmin(
    actorId: string,
    conversationId: string,
    targetUserId: string,
  ): Promise<ConversationDTO> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const targetOid = parseObjectId(targetUserId, 'user ID');
    const actorHex = actorOid.toString();
    const targetHex = targetOid.toString();
    const convId = parseObjectId(conversationId, 'conversation ID').toString();

    const conv = await assertMember(convId, actorHex);
    requireGroupAdmin(conv, actorHex, 'promote admins');

    const targetMember = conv.members.find((m) => m.userId.toString() === targetHex);
    if (!targetMember) {
      throw new HttpError(404, 'NOT_FOUND', 'Member not found in conversation');
    }

    if (targetMember.role === 'admin') {
      return toDTO(conv, actorHex);
    }

    targetMember.role = 'admin';
    await conv.save();

    const [actorDoc, targetDoc] = await Promise.all([
      User.findById(actorOid).exec(),
      User.findById(targetOid).exec(),
    ]);
    const actorName = actorDoc?.name ?? 'Someone';
    const targetName = targetDoc?.name ?? 'Someone';

    const sysMsg = await messageService.addSystemMessage(
      convId,
      `${actorName} made ${targetName} an admin`,
    );

    const updatedConv = (await Conversation.findById(conv._id).exec()) ?? conv;
    const memberIds = updatedConv.members.map((m) => m.userId.toString());
    const dtoByUser = await toDTOsPerRecipient(updatedConv, memberIds);

    emitter.toConversation(convId, 'message:new', sysMsg);
    for (const memberId of memberIds) {
      emitter.toUser(memberId, 'conversation:updated', dtoByUser.get(memberId)!);
    }

    return dtoByUser.get(actorHex)!;
  }

  async function setMarkedUnread(
    actorId: string,
    conversationId: string,
    unread: boolean,
  ): Promise<ConversationDTO> {
    const actorHex = parseObjectId(actorId, 'user ID').toString();
    const conv = await assertMember(conversationId, actorHex);
    const member = conv.members.find((m) => m.userId.toString() === actorHex);
    if (!member) {
      throw new HttpError(404, 'NOT_FOUND', 'Conversation not found');
    }
    member.markedUnread = unread;
    await conv.save();
    return toDTO(conv, actorHex);
  }

  async function updateMemberMeta(
    actorId: string,
    conversationId: string,
    input: ConversationMetaInput,
  ): Promise<ConversationDTO> {
    const actorHex = parseObjectId(actorId, 'user ID').toString();
    const conv = await assertMember(conversationId, actorHex);
    const member = conv.members.find((m) => m.userId.toString() === actorHex);
    if (!member) {
      throw new HttpError(404, 'NOT_FOUND', 'Conversation not found');
    }
    if (input.pinned !== undefined) {
      member.pinnedAt = input.pinned ? new Date() : null;
    }
    if (input.archived !== undefined) {
      member.archived = input.archived;
    }
    if (input.folder !== undefined) {
      member.folder = input.folder ? input.folder.trim() : null;
    }
    if (input.locked !== undefined) {
      member.locked = input.locked;
    }
    if (input.mutedUntil !== undefined) {
      member.mutedUntil = input.mutedUntil ? new Date(input.mutedUntil) : null;
    }
    if (input.favorite !== undefined) {
      member.favorite = input.favorite;
    }
    if (input.notifyMode !== undefined) {
      member.notifyMode = input.notifyMode;
    }
    if (input.mediaVisibility !== undefined) {
      member.mediaVisibility = input.mediaVisibility;
    }
    await conv.save();
    const dto = await toDTO(conv, actorHex);
    emitter.toUser(actorHex, 'conversation:updated', dto);
    return dto;
  }

  async function setDisappearingTimer(
    actorId: string,
    conversationId: string,
    ttlSeconds: number | null,
  ): Promise<ConversationDTO> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const actorHex = actorOid.toString();
    const conv = await assertMember(conversationId, actorHex);
    if (conv.type === 'group') {
      requireGroupAdmin(conv, actorHex, 'change disappearing messages timer');
    }
    const cleanTtl = ttlSeconds && ttlSeconds > 0 ? ttlSeconds : null;
    conv.disappearingTtlSec = cleanTtl;
    await conv.save();

    const actor = await User.findById(actorOid, { name: 1 }).lean();
    const label =
      cleanTtl === 86400
        ? '24 hours'
        : cleanTtl === 604800
          ? '7 days'
          : cleanTtl === 7776000
            ? '90 days'
            : null;
    const sysMsg = await messageService.addSystemMessage(
      conv._id.toString(),
      label
        ? `${actor?.name ?? 'Someone'} turned on disappearing messages (${label})`
        : `${actor?.name ?? 'Someone'} turned off disappearing messages`,
    );
    emitter.toConversation(conv._id.toString(), 'message:new', sysMsg);

    const updatedConv = (await Conversation.findById(conv._id).exec()) ?? conv;
    const memberIds = updatedConv.members.map((m) => m.userId.toString());
    const dtoByUser = await toDTOsPerRecipient(updatedConv, memberIds);
    for (const memberId of memberIds) {
      emitter.toUser(memberId, 'conversation:updated', dtoByUser.get(memberId)!);
    }
    return dtoByUser.get(actorHex)!;
  }

  async function clearChat(actorId: string, conversationId: string): Promise<ConversationDTO> {
    const actorHex = parseObjectId(actorId, 'user ID').toString();
    const conv = await assertMember(conversationId, actorHex);
    const member = conv.members.find((m) => m.userId.toString() === actorHex);
    if (!member) {
      throw new HttpError(404, 'NOT_FOUND', 'Conversation not found');
    }
    member.clearedBefore = new Date();
    member.markedUnread = false;
    await conv.save();
    const dto = await toDTO(conv, actorHex);
    emitter.toUser(actorHex, 'conversation:updated', dto);
    return dto;
  }

  async function deleteChat(actorId: string, conversationId: string): Promise<void> {
    const actorHex = parseObjectId(actorId, 'user ID').toString();
    const conv = await assertMember(conversationId, actorHex);
    if (conv.type === 'group') {
      await removeMember(actorId, conversationId, actorId);
      return;
    }
    const member = conv.members.find((m) => m.userId.toString() === actorHex);
    if (!member) {
      throw new HttpError(404, 'NOT_FOUND', 'Conversation not found');
    }
    const now = new Date();
    member.hiddenAt = now;
    member.clearedBefore = now;
    member.pinnedAt = null;
    member.archived = false;
    member.markedUnread = false;
    await conv.save();
    emitter.toUser(actorHex, 'conversation:removed', { conversationId: conv._id.toString() });
  }

  async function updateSettings(
    actorId: string,
    conversationId: string,
    input: GroupSettingsInput,
  ): Promise<ConversationDTO> {
    const actorHex = parseObjectId(actorId, 'user ID').toString();
    const conv = await assertMember(conversationId, actorHex);
    requireGroupAdmin(conv, actorHex, 'update group settings');
    if (input.onlyAdminsCanPost !== undefined) {
      conv.onlyAdminsCanPost = input.onlyAdminsCanPost;
    }
    if (input.requireApproval !== undefined) {
      conv.requireApproval = input.requireApproval;
    }
    if (input.rotateInviteCode || !conv.inviteCode) {
      conv.inviteCode = crypto.randomBytes(6).toString('base64url');
    }
    await conv.save();
    const memberIds = conv.members.map((m) => m.userId.toString());
    const dtoByUser = await toDTOsPerRecipient(conv, memberIds);
    for (const memberId of memberIds) {
      emitter.toUser(memberId, 'conversation:updated', dtoByUser.get(memberId)!);
    }
    return dtoByUser.get(actorHex)!;
  }

  async function joinByInviteCode(
    actorId: string,
    inviteCode: string,
  ): Promise<{ status: 'joined' | 'pending'; conversation?: ConversationDTO }> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const actorHex = actorOid.toString();
    const conv = await Conversation.findOne({ inviteCode: inviteCode.trim(), type: 'group' }).exec();
    if (!conv) {
      throw new HttpError(404, 'NOT_FOUND', 'Invite link is invalid or expired');
    }
    if (conv.isEphemeralRoom && conv.expiresAt && conv.expiresAt.getTime() <= Date.now()) {
      throw new HttpError(410, 'ROOM_EXPIRED', 'This allgood? Room has expired');
    }
    if (conv.members.some((m) => m.userId.toString() === actorHex)) {
      return { status: 'joined', conversation: await toDTO(conv, actorHex) };
    }
    const existingOids = conv.members.map((m) => m.userId);
    const [actorDoc, existingUsers] = await Promise.all([
      User.findById(actorOid).exec(),
      User.find({ _id: { $in: existingOids } }).exec(),
    ]);
    if (!actorDoc) throw new HttpError(401, 'UNAUTHORIZED', 'User not found');
    if (actorDoc.isBot) throw new HttpError(403, 'FORBIDDEN', 'Bots cannot join via invite links');
    for (const eu of existingUsers) {
      if (!canTalk(actorDoc, eu)) {
        throw new HttpError(403, 'FORBIDDEN', 'Cannot join conversation outside scope');
      }
    }
    if (conv.requireApproval) {
      await Conversation.updateOne(
        { _id: conv._id },
        { $addToSet: { pendingMemberIds: actorOid } },
      ).exec();
      const updated = (await Conversation.findById(conv._id).exec()) ?? conv;
      const adminIds = updated.members.filter((m) => m.role === 'admin').map((m) => m.userId.toString());
      const dtoByUser = await toDTOsPerRecipient(updated, adminIds);
      for (const adminId of adminIds) {
        emitter.toUser(adminId, 'conversation:updated', dtoByUser.get(adminId)!);
      }
      return { status: 'pending' };
    }
    const added = await Conversation.findOneAndUpdate(
      { _id: conv._id, 'members.userId': { $ne: actorOid } },
      {
        $push: {
          members: { userId: actorOid, role: 'member', lastReadMessageId: null, joinedAt: new Date() },
        },
        $pull: { pendingMemberIds: actorOid },
      },
      { new: true },
    ).exec();
    const updatedConv = added ?? (await Conversation.findById(conv._id).exec()) ?? conv;
    await emitter.joinConversation([actorHex], conv._id.toString());
    if (added) {
      const sysMsg = await messageService.addSystemMessage(
        conv._id.toString(),
        `${actorDoc.name} joined via invite link`,
      );
      emitter.toConversation(conv._id.toString(), 'message:new', sysMsg);
    }
    const refreshed = (await Conversation.findById(conv._id).exec()) ?? updatedConv;
    const memberIds = refreshed.members.map((m) => m.userId.toString());
    const dtoByUser = await toDTOsPerRecipient(refreshed, memberIds);
    for (const memberId of memberIds) {
      emitter.toUser(memberId, memberId === actorHex ? 'conversation:new' : 'conversation:updated', dtoByUser.get(memberId)!);
    }
    return { status: 'joined', conversation: dtoByUser.get(actorHex)! };
  }

  async function approvePendingMember(
    actorId: string,
    conversationId: string,
    targetUserId: string,
  ): Promise<ConversationDTO> {
    const actorHex = parseObjectId(actorId, 'user ID').toString();
    const targetOid = parseObjectId(targetUserId, 'target user ID');
    const targetHex = targetOid.toString();
    const conv = await assertMember(conversationId, actorHex);
    requireGroupAdmin(conv, actorHex, 'approve members');
    const pendingIdx = (conv.pendingMemberIds ?? []).findIndex((id) => id.toString() === targetHex);
    if (pendingIdx === -1) {
      throw new HttpError(404, 'NOT_FOUND', 'Pending join request not found');
    }
    conv.pendingMemberIds!.splice(pendingIdx, 1);
    if (!conv.members.some((m) => m.userId.toString() === targetHex)) {
      conv.members.push({ userId: targetOid, role: 'member', lastReadMessageId: null, joinedAt: new Date() });
    }
    await conv.save();
    await emitter.joinConversation([targetHex], conv._id.toString());
    const targetDoc = await User.findById(targetOid, { name: 1 }).lean();
    const sysMsg = await messageService.addSystemMessage(
      conv._id.toString(),
      `${targetDoc?.name ?? 'Someone'} was approved to join`,
    );
    emitter.toConversation(conv._id.toString(), 'message:new', sysMsg);
    const updated = (await Conversation.findById(conv._id).exec()) ?? conv;
    const memberIds = updated.members.map((m) => m.userId.toString());
    const dtoByUser = await toDTOsPerRecipient(updated, memberIds);
    for (const memberId of memberIds) {
      emitter.toUser(memberId, memberId === targetHex ? 'conversation:new' : 'conversation:updated', dtoByUser.get(memberId)!);
    }
    return dtoByUser.get(actorHex)!;
  }

  async function rejectPendingMember(
    actorId: string,
    conversationId: string,
    targetUserId: string,
  ): Promise<ConversationDTO> {
    const actorHex = parseObjectId(actorId, 'user ID').toString();
    const targetOid = parseObjectId(targetUserId, 'target user ID');
    const conv = await assertMember(conversationId, actorHex);
    requireGroupAdmin(conv, actorHex, 'reject join requests');
    await Conversation.updateOne(
      { _id: conv._id },
      { $pull: { pendingMemberIds: targetOid } },
    ).exec();
    const updated = (await Conversation.findById(conv._id).exec()) ?? conv;
    return toDTO(updated, actorHex);
  }

  async function createSelf(actorId: string): Promise<CreateDirectResult> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const actorHex = actorOid.toString();
    const actor = await User.findById(actorOid).exec();
    if (!actor) throw new HttpError(401, 'UNAUTHORIZED', 'User not found');

    const directKey = `self:${actorHex}`;
    const existing = await Conversation.findOne({ directKey }).exec();
    if (existing) {
      const mem = existing.members.find((m) => m.userId.toString() === actorHex);
      if (mem?.hiddenAt) {
        mem.hiddenAt = null;
        await existing.save();
        const dto = await toDTO(existing, actorHex);
        emitter.toUser(actorHex, 'conversation:new', dto);
        return { conversation: dto, created: false };
      }
      return { conversation: await toDTO(existing, actorHex), created: false };
    }

    const now = new Date();
    const created = await Conversation.create({
      type: 'direct',
      directKey,
      name: 'Message Yourself',
      members: [{ userId: actorOid, role: 'member', joinedAt: now }],
    });
    const convId = created._id.toString();
    await emitter.joinConversation([actorHex], convId);
    const dto = await toDTO(created, actorHex);
    emitter.toUser(actorHex, 'conversation:new', dto);
    return { conversation: dto, created: true };
  }

  async function setMemberTag(
    actorId: string,
    conversationId: string,
    targetUserId: string,
    tag: string | null,
  ): Promise<ConversationDTO> {
    const actorHex = parseObjectId(actorId, 'user ID').toString();
    const targetHex = parseObjectId(targetUserId, 'target user ID').toString();
    const conv = await assertMember(conversationId, actorHex);
    if (conv.type !== 'group') {
      throw new HttpError(400, 'BAD_REQUEST', 'Member tags are only supported in group chats');
    }
    const actorMember = conv.members.find((m) => m.userId.toString() === actorHex);
    if (actorHex !== targetHex && actorMember?.role !== 'admin') {
      throw new HttpError(403, 'FORBIDDEN', 'Only admins can edit other members’ tags');
    }
    const targetMember = conv.members.find((m) => m.userId.toString() === targetHex);
    if (!targetMember) {
      throw new HttpError(404, 'NOT_FOUND', 'Member not found in conversation');
    }
    targetMember.customTag = tag && tag.trim() ? tag.trim().slice(0, 24) : null;
    await conv.save();

    const memberIds = conv.members.map((m) => m.userId.toString());
    const dtoByUser = await toDTOsPerRecipient(conv, memberIds);
    for (const memberId of memberIds) {
      emitter.toUser(memberId, 'conversation:updated', dtoByUser.get(memberId)!);
    }
    return dtoByUser.get(actorHex)!;
  }

  return {
    canTalk,
    assertMember,
    toDTO,
    listForUser,
    getPeerUserIds,
    createDirect,
    createSelf,
    createGroup,
    renameGroup,
    updateGroup,
    pinMessage,
    setMarkedUnread,
    updateMemberMeta,
    setDisappearingTimer,
    clearChat,
    deleteChat,
    addMembers,
    removeMember,
    promoteAdmin,
    setMemberTag,
    updateSettings,
    joinByInviteCode,
    approvePendingMember,
    rejectPendingMember,
  };
}
