import crypto from 'node:crypto';
import type {
  CreateStoryInput,
  StoryDTO,
  StoryGroupDTO,
  StoryViewerDTO,
} from '@chat/shared';
import { Types } from 'mongoose';
import { HttpError } from '../../lib/errors.js';
import { assertKeyOwnedBy, type StorageService } from '../../lib/storage.js';
import type { RealtimeEmitter } from '../../realtime/types.js';
import { Channel } from '../channels/channel.model.js';
import { Conversation } from '../conversations/conversation.model.js';
import type { ConversationService } from '../conversations/conversation.service.js';
import { parseObjectId, type MessageService } from '../messages/message.service.js';
import { areUsersBlocked } from '../safety/blocks.js';
import { User, sanitizePeerUser, type UserDocument } from '../users/user.model.js';
import { Story, type StoryDocument } from './story.model.js';

export interface StoryServiceDeps {
  storage?: StorageService;
  conversationService: ConversationService;
  messageService: MessageService;
  emitter: RealtimeEmitter;
}

export function createStoryService({
  storage,
  conversationService,
  messageService,
  emitter,
}: StoryServiceDeps) {
  async function toDTO(
    doc: StoryDocument,
    author: UserDocument,
    viewerId: string,
    mediaUrls: Map<string, string>,
    avatarUrls: Map<string, string>,
  ): Promise<StoryDTO> {
    const rawAuthor = author.toPublic(author.avatarKey ? (avatarUrls.get(author.avatarKey) ?? null) : null);
    return {
      id: doc._id.toString(),
      author: author._id.toString() === viewerId ? rawAuthor : sanitizePeerUser(rawAuthor),
      channelId: doc.channelId ? doc.channelId.toString() : null,
      kind: doc.kind,
      text: doc.text,
      backgroundGradient: doc.backgroundGradient,
      mediaUrl: doc.mediaKey ? (mediaUrls.get(doc.mediaKey) ?? null) : null,
      mediaMime: doc.mediaMime ?? null,
      stickerOverlay: doc.stickerOverlay ?? null,
      musicLabel: doc.musicLabel ?? null,
      privacy: doc.privacy,
      mentionedUserIds: (doc.mentionedUserIds ?? []).map((id) => id.toString()),
      albumName: doc.albumName ?? null,
      viewCount: doc.viewers.length,
      viewedByMe: doc.viewers.some((v) => v.userId.toString() === viewerId),
      reactions: (doc.reactions ?? []).map((r) => ({
        emoji: r.emoji,
        userIds: r.userIds.map((id) => id.toString()),
      })),
      publishAt: doc.publishAt.toISOString(),
      expiresAt: doc.expiresAt.toISOString(),
      createdAt: doc.createdAt.toISOString(),
    };
  }

  interface ViewerLean {
    _id: Types.ObjectId;
    contactUserIds?: Types.ObjectId[];
    blockedUserIds?: Types.ObjectId[];
    isDemo: boolean;
    demoPairId?: string;
  }

  interface ChannelVisLean {
    _id: Types.ObjectId;
    isPublic: boolean;
    ownerId: Types.ObjectId;
    adminIds?: Types.ObjectId[];
    followerIds?: Types.ObjectId[];
  }

  async function getDirectPeerIds(userOid: Types.ObjectId): Promise<Set<string>> {
    const userHex = userOid.toString();
    const convs = await Conversation.find({
      type: 'direct',
      'members.userId': userOid,
    })
      .select({ 'members.userId': 1 })
      .lean();
    const peers = new Set<string>();
    for (const c of convs) {
      for (const m of c.members) {
        const id = m.userId.toString();
        if (id !== userHex) peers.add(id);
      }
    }
    return peers;
  }

  function canViewStory(
    doc: Pick<StoryDocument, 'authorId' | 'channelId' | 'privacy' | 'excludedUserIds' | 'allowedUserIds' | 'mentionedUserIds'>,
    author: Pick<UserDocument, '_id' | 'isDemo' | 'demoPairId' | 'contactUserIds' | 'closeFriendIds' | 'blockedUserIds'>,
    viewerDoc: ViewerLean,
    viewerDirectPeerIds: Set<string>,
    channelDoc?: ChannelVisLean | null,
  ): boolean {
    const viewerId = viewerDoc._id.toString();
    const authorId = doc.authorId.toString();
    if (authorId === viewerId) return true;

    if (doc.channelId) {
      if (!channelDoc) return false;
      if (channelDoc.isPublic) return true;
      if (channelDoc.ownerId.toString() === viewerId) return true;
      if (channelDoc.adminIds?.some((id) => id.toString() === viewerId)) return true;
      return Boolean(channelDoc.followerIds?.some((id) => id.toString() === viewerId));
    }

    if (!conversationService.canTalk(viewerDoc, author)) return false;
    if (viewerDoc.blockedUserIds?.some((b) => b.toString() === authorId)) return false;
    if (author.blockedUserIds?.some((b) => b.toString() === viewerId)) return false;
    if (viewerDoc.isDemo && author.isDemo) return true;

    if (doc.mentionedUserIds?.some((id) => id.toString() === viewerId)) {
      return true;
    }
    if (doc.privacy === 'close_friends') {
      return Boolean(author.closeFriendIds?.some((id) => id.toString() === viewerId));
    }
    if (doc.privacy === 'only_share_with') {
      return Boolean(doc.allowedUserIds?.some((id) => id.toString() === viewerId));
    }

    // Personal statuses (including legacy privacy === 'everyone' and 'contacts_except') require mutual contacts or direct chat.
    const viewerHasAuthor =
      Boolean(viewerDoc.contactUserIds?.some((id) => id.toString() === authorId)) ||
      viewerDirectPeerIds.has(authorId);
    const authorHasViewer =
      Boolean(author.contactUserIds?.some((id) => id.toString() === viewerId)) ||
      viewerDirectPeerIds.has(authorId);
    if (!(viewerHasAuthor && authorHasViewer)) return false;

    if (doc.privacy === 'contacts_except') {
      if (doc.excludedUserIds?.some((id) => id.toString() === viewerId)) return false;
    }
    return true;
  }

  async function assertCanInteractWithStory(
    actorId: string,
    doc: Pick<StoryDocument, 'authorId' | 'channelId' | 'privacy' | 'excludedUserIds' | 'allowedUserIds' | 'mentionedUserIds'>,
  ): Promise<void> {
    if (doc.authorId.toString() === actorId) return;
    const actorOid = parseObjectId(actorId, 'user ID');
    const [author, viewerDoc, viewerDirectPeerIds, channelDoc] = await Promise.all([
      User.findById(doc.authorId).exec(),
      User.findById(actorOid, {
        contactUserIds: 1,
        blockedUserIds: 1,
        isDemo: 1,
        demoPairId: 1,
      }).lean(),
      getDirectPeerIds(actorOid),
      doc.channelId
        ? Channel.findById(doc.channelId, {
            isPublic: 1,
            ownerId: 1,
            adminIds: 1,
            followerIds: 1,
          }).lean()
        : Promise.resolve(null),
    ]);
    if (!author || !viewerDoc || !canViewStory(doc, author, viewerDoc, viewerDirectPeerIds, channelDoc)) {
      throw new HttpError(403, 'FORBIDDEN', 'You do not have permission to view this status');
    }
  }

  async function listFeed(
    viewerId: string,
    opts?: { channelId?: string; album?: string },
  ): Promise<StoryGroupDTO[]> {
    const viewerOid = parseObjectId(viewerId, 'user ID');
    const viewerDoc = await User.findById(viewerOid, {
      contactUserIds: 1,
      blockedUserIds: 1,
      mutedStatusUserIds: 1,
      isDemo: 1,
      demoPairId: 1,
    }).lean();
    if (!viewerDoc) return [];
    const mutedSet = new Set(
      ((viewerDoc as { mutedStatusUserIds?: Types.ObjectId[] }).mutedStatusUserIds ?? []).map((id) =>
        id.toString(),
      ),
    );

    const now = new Date();
    const filter: Record<string, unknown> = {
      expiresAt: { $gt: now },
      $or: [{ publishAt: { $lte: now } }, { authorId: viewerOid }],
    };
    let channelDoc: ChannelVisLean | null = null;
    let viewerDirectPeerIds = new Set<string>();

    if (opts?.channelId) {
      const channelOid = parseObjectId(opts.channelId, 'channel ID');
      filter.channelId = channelOid;
      channelDoc = await Channel.findById(channelOid, {
        isPublic: 1,
        ownerId: 1,
        adminIds: 1,
        followerIds: 1,
      }).lean();
      if (!channelDoc) return [];
    } else {
      filter.channelId = null;
      const [directPeers, closeFriendOwners, demoPeers, allowedAuthors, mentionedAuthors] = await Promise.all([
        getDirectPeerIds(viewerOid),
        User.find({ closeFriendIds: viewerOid }, { _id: 1 }).lean(),
        viewerDoc.isDemo && viewerDoc.demoPairId
          ? User.find({ isDemo: true, demoPairId: viewerDoc.demoPairId }, { _id: 1 }).lean()
          : Promise.resolve([]),
        Story.distinct('authorId', { allowedUserIds: viewerOid, expiresAt: { $gt: now } }),
        Story.distinct('authorId', { mentionedUserIds: viewerOid, expiresAt: { $gt: now } }),
      ]);
      viewerDirectPeerIds = directPeers;
      const candidateSet = new Set<string>([viewerId]);
      for (const id of viewerDoc.contactUserIds ?? []) candidateSet.add(id.toString());
      for (const id of viewerDirectPeerIds) candidateSet.add(id);
      for (const u of closeFriendOwners) candidateSet.add(u._id.toString());
      for (const u of demoPeers) candidateSet.add(u._id.toString());
      for (const id of allowedAuthors) candidateSet.add(String(id));
      for (const id of mentionedAuthors) candidateSet.add(String(id));
      filter.authorId = { $in: Array.from(candidateSet).map((id) => new Types.ObjectId(id)) };
    }
    if (opts?.album) {
      filter.albumName = opts.album;
    }

    const docs = await Story.find(filter).sort({ createdAt: 1 }).limit(200).exec();
    if (docs.length === 0) return [];

    const authorIds = Array.from(new Set(docs.map((d) => d.authorId.toString())));
    const authors = await User.find({ _id: { $in: authorIds } }).exec();
    const authorMap = new Map(authors.map((a) => [a._id.toString(), a]));

    const visibleDocs: StoryDocument[] = [];
    for (const doc of docs) {
      const aid = doc.authorId.toString();
      if (aid === viewerId) {
        visibleDocs.push(doc);
        continue;
      }
      const author = authorMap.get(aid);
      if (!author) continue;
      if (!canViewStory(doc, author, viewerDoc, viewerDirectPeerIds, channelDoc)) continue;
      visibleDocs.push(doc);
    }

    if (visibleDocs.length === 0) return [];

    const mediaKeys = visibleDocs.map((d) => d.mediaKey).filter((k): k is string => Boolean(k));
    const avatarKeys = authors.map((a) => a.avatarKey).filter((k): k is string => Boolean(k));
    const [mediaUrls, avatarUrls] = await Promise.all([
      storage && mediaKeys.length > 0 ? storage.getDownloadUrls(mediaKeys) : Promise.resolve(new Map<string, string>()),
      storage && avatarKeys.length > 0 ? storage.getDownloadUrls(avatarKeys) : Promise.resolve(new Map<string, string>()),
    ]);

    const grouped = new Map<string, StoryGroupDTO>();
    for (const doc of visibleDocs) {
      const aid = doc.authorId.toString();
      const author = authorMap.get(aid);
      if (!author) continue;
      const dto = await toDTO(doc, author, viewerId, mediaUrls, avatarUrls);
      const existing = grouped.get(aid);
      if (existing) {
        existing.stories.push(dto);
        if (!dto.viewedByMe && aid !== viewerId) existing.hasUnviewed = true;
      } else {
        grouped.set(aid, {
          author: dto.author,
          stories: [dto],
          hasUnviewed: !dto.viewedByMe && aid !== viewerId,
          muted: aid !== viewerId && mutedSet.has(aid),
        });
      }
    }

    return Array.from(grouped.values()).sort((a, b) => {
      if (a.author.id === viewerId) return -1;
      if (b.author.id === viewerId) return 1;
      if (Boolean(a.muted) !== Boolean(b.muted)) return a.muted ? 1 : -1;
      if (a.hasUnviewed !== b.hasUnviewed) return a.hasUnviewed ? -1 : 1;
      return 0;
    });
  }

  async function create(actorId: string, input: CreateStoryInput): Promise<StoryDTO> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const author = await User.findById(actorOid).exec();
    if (!author) throw new HttpError(404, 'NOT_FOUND', 'User not found');

    if (input.mediaKey) {
      assertKeyOwnedBy(input.mediaKey, actorId, input.kind === 'audio' ? 'voice' : 'attachment');
    }

    let channelOid = null;
    if (input.channelId) {
      channelOid = parseObjectId(input.channelId, 'channel ID');
      const ch = await Channel.findById(channelOid, { adminIds: 1 }).lean();
      if (!ch || !ch.adminIds.some((id) => id.toString() === actorId)) {
        throw new HttpError(403, 'FORBIDDEN', 'Only channel admins can post channel stories');
      }
    }

    const publishAt = input.publishAt ? new Date(input.publishAt) : new Date();
    if (Number.isNaN(publishAt.getTime())) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid publish time');
    }
    const expiresAt = new Date(publishAt.getTime() + input.ttlHours * 60 * 60 * 1000);

    const doc = await Story.create({
      authorId: actorOid,
      channelId: channelOid,
      kind: input.kind,
      text: input.text,
      backgroundGradient: input.backgroundGradient,
      mediaKey: input.mediaKey ?? null,
      mediaMime: input.mediaMime ?? null,
      stickerOverlay: input.stickerOverlay ?? null,
      musicLabel: input.musicLabel ?? null,
      privacy: input.privacy,
      excludedUserIds: (input.excludedUserIds ?? []).map((id) => parseObjectId(id, 'excluded user ID')),
      allowedUserIds: (input.allowedUserIds ?? []).map((id) => parseObjectId(id, 'allowed user ID')),
      mentionedUserIds: Array.from(new Set(input.mentionedUserIds ?? []))
        .filter((id) => id !== actorId)
        .map((id) => parseObjectId(id, 'mentioned user ID')),
      albumName: input.albumName ?? null,
      publishAt,
      expiresAt,
      viewers: [],
      reactions: [],
    });

    if (input.mediaKey && storage) {
      await storage.markReferenced([input.mediaKey]).catch(() => undefined);
    }

    // Notify privately mentioned users via DM.
    if (doc.mentionedUserIds.length > 0 && !channelOid) {
      for (const targetOid of doc.mentionedUserIds) {
        const targetId = targetOid.toString();
        try {
          const { conversation } = await conversationService.createDirect(actorId, targetId);
          const { message, created } = await messageService.create({
            conversationId: conversation.id,
            senderId: actorId,
            clientId: crypto.randomUUID(),
            type: 'text',
            text: `Mentioned you in their status${input.text ? `: "${input.text.slice(0, 80)}"` : ''}`,
          });
          if (created) {
            emitter.toConversation(conversation.id, 'message:new', message);
          }
        } catch {
          // Ignore blocked or unavailable mentioned users.
        }
      }
    }

    const [mediaUrls, avatarUrls] = await Promise.all([
      storage && doc.mediaKey ? storage.getDownloadUrls([doc.mediaKey]) : Promise.resolve(new Map<string, string>()),
      storage && author.avatarKey ? storage.getDownloadUrls([author.avatarKey]) : Promise.resolve(new Map<string, string>()),
    ]);
    return toDTO(doc, author, actorId, mediaUrls, avatarUrls);
  }

  async function markViewed(actorId: string, storyId: string): Promise<{ viewCount: number }> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const storyOid = parseObjectId(storyId, 'story ID');
    const doc = await Story.findById(storyOid).exec();
    if (
      !doc ||
      doc.expiresAt.getTime() <= Date.now() ||
      (doc.publishAt && doc.publishAt.getTime() > Date.now() && doc.authorId.toString() !== actorId)
    ) {
      throw new HttpError(404, 'NOT_FOUND', 'Story not found or expired');
    }
    if (doc.authorId.toString() !== actorId) {
      await assertCanInteractWithStory(actorId, doc);
      const already = doc.viewers.some((v) => v.userId.toString() === actorId);
      if (!already) {
        doc.viewers.push({ userId: actorOid, viewedAt: new Date() });
        await doc.save();
      }
    }
    return { viewCount: doc.viewers.length };
  }

  async function listViewers(actorId: string, storyId: string): Promise<StoryViewerDTO[]> {
    const storyOid = parseObjectId(storyId, 'story ID');
    const doc = await Story.findById(storyOid).lean();
    if (!doc) throw new HttpError(404, 'NOT_FOUND', 'Story not found');
    if (doc.authorId.toString() !== actorId) {
      throw new HttpError(403, 'FORBIDDEN', 'Only the story author can view viewers');
    }
    if (doc.viewers.length === 0) return [];
    const users = await User.find({ _id: { $in: doc.viewers.map((v) => v.userId) } }).exec();
    const userMap = new Map(users.map((u) => [u._id.toString(), u]));
    const avatarKeys = users.map((u) => u.avatarKey).filter((k): k is string => Boolean(k));
    const avatarUrls =
      storage && avatarKeys.length > 0 ? await storage.getDownloadUrls(avatarKeys) : new Map<string, string>();
    return doc.viewers
      .map((v) => {
        const u = userMap.get(v.userId.toString());
        if (!u) return null;
        return {
          user: sanitizePeerUser(u.toPublic(u.avatarKey ? (avatarUrls.get(u.avatarKey) ?? null) : null)),
          viewedAt: v.viewedAt.toISOString(),
        };
      })
      .filter((item): item is StoryViewerDTO => item !== null)
      .sort((a, b) => b.viewedAt.localeCompare(a.viewedAt));
  }

  async function toggleReaction(actorId: string, storyId: string, emoji: string): Promise<StoryDTO> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const storyOid = parseObjectId(storyId, 'story ID');
    const doc = await Story.findById(storyOid).exec();
    if (
      !doc ||
      doc.expiresAt.getTime() <= Date.now() ||
      (doc.publishAt && doc.publishAt.getTime() > Date.now() && doc.authorId.toString() !== actorId)
    ) {
      throw new HttpError(404, 'NOT_FOUND', 'Story not found');
    }
    await assertCanInteractWithStory(actorId, doc);
    const existing = doc.reactions.find((r) => r.emoji === emoji);
    if (existing) {
      const idx = existing.userIds.findIndex((id) => id.toString() === actorId);
      if (idx !== -1) {
        existing.userIds.splice(idx, 1);
        if (existing.userIds.length === 0) {
          doc.reactions = doc.reactions.filter((r) => r.emoji !== emoji);
        }
      } else {
        existing.userIds.push(actorOid);
      }
    } else {
      doc.reactions.push({ emoji, userIds: [actorOid] });
    }
    doc.markModified('reactions');
    await doc.save();
    const author = await User.findById(doc.authorId).exec();
    if (!author) throw new HttpError(404, 'NOT_FOUND', 'Story author not found');
    const [mediaUrls, avatarUrls] = await Promise.all([
      storage && doc.mediaKey ? storage.getDownloadUrls([doc.mediaKey]) : Promise.resolve(new Map<string, string>()),
      storage && author.avatarKey ? storage.getDownloadUrls([author.avatarKey]) : Promise.resolve(new Map<string, string>()),
    ]);
    return toDTO(doc, author, actorId, mediaUrls, avatarUrls);
  }

  async function replyToStory(actorId: string, storyId: string, text: string) {
    const storyOid = parseObjectId(storyId, 'story ID');
    const doc = await Story.findById(storyOid).lean();
    if (
      !doc ||
      doc.expiresAt.getTime() <= Date.now() ||
      (doc.publishAt && doc.publishAt.getTime() > Date.now() && doc.authorId.toString() !== actorId)
    ) {
      throw new HttpError(404, 'NOT_FOUND', 'Story not found or expired');
    }
    const authorId = doc.authorId.toString();
    if (authorId === actorId) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Cannot reply to your own story');
    }
    if (await areUsersBlocked(actorId, authorId)) {
      throw new HttpError(403, 'BLOCKED', 'Cannot reply to a blocked user');
    }
    await assertCanInteractWithStory(actorId, doc);
    const { conversation } = await conversationService.createDirect(actorId, authorId);
    const snippet = doc.text ? ` "${doc.text.slice(0, 60)}"` : '';
    const { message } = await messageService.create({
      conversationId: conversation.id,
      senderId: actorId,
      clientId: crypto.randomUUID(),
      type: 'text',
      text: `Replied to your story${snippet}: ${text}`,
    });
    emitter.toConversation(conversation.id, 'message:new', message);
    return { conversationId: conversation.id, message };
  }

  async function remove(actorId: string, storyId: string): Promise<void> {
    const storyOid = parseObjectId(storyId, 'story ID');
    const doc = await Story.findById(storyOid).exec();
    if (!doc) throw new HttpError(404, 'NOT_FOUND', 'Story not found');
    if (doc.authorId.toString() !== actorId) {
      throw new HttpError(403, 'FORBIDDEN', 'You can only delete your own stories');
    }
    if (doc.mediaKey && storage) {
      await storage.deleteKeys([doc.mediaKey]).catch(() => undefined);
    }
    await Story.deleteOne({ _id: doc._id }).exec();
  }

  async function muteAuthor(actorId: string, targetUserId: string): Promise<void> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const targetOid = parseObjectId(targetUserId, 'target user ID');
    if (actorOid.toString() === targetOid.toString()) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Cannot mute your own status');
    }
    await User.updateOne(
      { _id: actorOid },
      { $addToSet: { mutedStatusUserIds: targetOid } },
    ).exec();
  }

  async function unmuteAuthor(actorId: string, targetUserId: string): Promise<void> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const targetOid = parseObjectId(targetUserId, 'target user ID');
    await User.updateOne(
      { _id: actorOid },
      { $pull: { mutedStatusUserIds: targetOid } },
    ).exec();
  }

  return {
    listFeed,
    create,
    markViewed,
    listViewers,
    toggleReaction,
    replyToStory,
    remove,
    muteAuthor,
    unmuteAuthor,
  };
}

export type StoryService = ReturnType<typeof createStoryService>;
