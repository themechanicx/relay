import crypto from 'node:crypto';
import type {
  ChannelAnalyticsDTO,
  ChannelCommentDTO,
  ChannelDTO,
  ChannelPostDTO,
  CreateChannelInput,
  CreateChannelPostInput,
  UpdateChannelInput,
} from '@chat/shared';
import { HttpError } from '../../lib/errors.js';
import { assertKeyOwnedBy, type StorageService } from '../../lib/storage.js';
import { Conversation } from '../conversations/conversation.model.js';
import { isDuplicateKeyError, parseObjectId } from '../messages/message.service.js';
import { User, sanitizePeerUser } from '../users/user.model.js';
import { Channel, type ChannelDocument } from './channel.model.js';
import { ChannelComment } from './channelComment.model.js';
import { ChannelPost, type ChannelPostDocument } from './channelPost.model.js';

function escapeRegExp(v: string): string {
  return v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const ROOM_CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
function makeLiveCode(): string {
  const bytes = crypto.randomBytes(8);
  let raw = '';
  for (let i = 0; i < 8; i += 1) {
    raw += ROOM_CODE_ALPHABET[bytes[i]! % ROOM_CODE_ALPHABET.length]!;
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

export function createChannelService({
  storage,
}: {
  storage?: StorageService;
}) {
  async function toChannelDTO(ch: ChannelDocument, viewerId: string): Promise<ChannelDTO> {
    const avatarUrl =
      ch.avatarKey && storage ? await storage.getDownloadUrl(ch.avatarKey) : null;
    const isAdmin = ch.adminIds.some((id) => id.toString() === viewerId);
    const isFollowing = isAdmin || ch.followerIds.some((id) => id.toString() === viewerId);
    let liveRoomCode: string | null = ch.liveRoomCode ?? null;
    if (liveRoomCode) {
      const activeRoom = await Conversation.findOne(
        { roomCode: liveRoomCode, isEphemeralRoom: true, expiresAt: { $gt: new Date() } },
        { _id: 1 },
      ).lean();
      if (!activeRoom) {
        liveRoomCode = null;
        await Channel.updateOne({ _id: ch._id, liveRoomCode: ch.liveRoomCode }, { $set: { liveRoomCode: null } }).exec();
      }
    }
    return {
      id: ch._id.toString(),
      handle: ch.handle,
      title: ch.title,
      description: ch.description,
      category: ch.category ?? 'general',
      avatarUrl,
      isPublic: ch.isPublic,
      ownerId: ch.ownerId.toString(),
      adminIds: ch.adminIds.map((id) => id.toString()),
      followerCount: ch.followerIds.length,
      isFollowing,
      isAdmin,
      allowComments: ch.allowComments,
      postsCount: ch.postsCount,
      liveRoomCode,
      createdAt: ch.createdAt.toISOString(),
      updatedAt: ch.updatedAt.toISOString(),
    };
  }

  async function toPostDTOs(posts: ChannelPostDocument[]): Promise<ChannelPostDTO[]> {
    if (posts.length === 0) return [];
    const authorIds = Array.from(new Set(posts.map((p) => p.authorId.toString())));
    const mediaKeys = posts.map((p) => p.mediaKey).filter((k): k is string => Boolean(k));
    const [authors, mediaUrls] = await Promise.all([
      User.find({ _id: { $in: authorIds } }, { name: 1 }).lean(),
      storage && mediaKeys.length > 0 ? storage.getDownloadUrls(mediaKeys) : Promise.resolve(new Map<string, string>()),
    ]);
    const nameMap = new Map(authors.map((a) => [a._id.toString(), a.name]));
    return posts.map((p) => ({
      id: p._id.toString(),
      channelId: p.channelId.toString(),
      authorId: p.authorId.toString(),
      authorName: nameMap.get(p.authorId.toString()) ?? 'Admin',
      text: p.text,
      mediaUrl: p.mediaKey ? (mediaUrls.get(p.mediaKey) ?? null) : null,
      mediaMime: p.mediaMime ?? null,
      mediaName: p.mediaName ?? null,
      poll: p.poll
        ? {
            question: p.poll.question,
            allowMultiple: Boolean(p.poll.allowMultiple),
            options: p.poll.options.map((o) => ({
              id: o.id,
              text: o.text,
              voterIds: o.voterIds.map((id) => id.toString()),
            })),
          }
        : null,
      viewCount: p.viewerIds.length,
      commentCount: p.commentCount,
      reactions: (p.reactions ?? []).map((r) => ({
        emoji: r.emoji,
        userIds: r.userIds.map((id) => id.toString()),
      })),
      publishAt: p.publishAt.toISOString(),
      createdAt: p.createdAt.toISOString(),
    }));
  }

  function assertAdmin(ch: ChannelDocument, actorId: string): void {
    if (!ch.adminIds.some((id) => id.toString() === actorId)) {
      throw new HttpError(403, 'FORBIDDEN', 'Only channel admins can perform this action');
    }
  }

  function assertCanReadChannel(
    ch: { isPublic: boolean; adminIds: Array<{ toString(): string }>; followerIds: Array<{ toString(): string }> },
    actorId: string,
  ): boolean {
    const isAdmin = ch.adminIds.some((id) => id.toString() === actorId);
    const isFollower = ch.followerIds.some((id) => id.toString() === actorId);
    if (!ch.isPublic && !isAdmin && !isFollower) {
      throw new HttpError(403, 'FORBIDDEN', 'This channel is private');
    }
    return isAdmin;
  }

  async function assertCanReadChannelPost(
    channelId: string,
    postId: string,
    actorId: string,
  ): Promise<{ ch: ChannelDocument; isAdmin: boolean }> {
    const ch = await Channel.findById(parseObjectId(channelId, 'channel ID')).exec();
    if (!ch) throw new HttpError(404, 'NOT_FOUND', 'Channel not found');
    const isAdmin = assertCanReadChannel(ch, actorId);
    const post = await ChannelPost.findOne(
      { _id: parseObjectId(postId, 'post ID'), channelId: ch._id },
      { publishAt: 1 },
    ).lean();
    if (!post) throw new HttpError(404, 'NOT_FOUND', 'Post not found');
    if (post.publishAt && post.publishAt.getTime() > Date.now() && !isAdmin) {
      throw new HttpError(404, 'NOT_FOUND', 'Post not found');
    }
    return { ch, isAdmin };
  }

  async function list(
    viewerId: string,
    opts: { q?: string; scope?: string; category?: string },
  ): Promise<ChannelDTO[]> {
    const viewerOid = parseObjectId(viewerId, 'user ID');
    const filter: Record<string, unknown> = {};
    if (opts.scope === 'following') {
      filter.$or = [{ followerIds: viewerOid }, { adminIds: viewerOid }];
    } else if (opts.scope === 'mine') {
      filter.adminIds = viewerOid;
    } else {
      filter.$or = [{ isPublic: true }, { followerIds: viewerOid }, { adminIds: viewerOid }];
    }
    if (
      opts.category &&
      ['general', 'news', 'tech', 'sports', 'entertainment', 'education', 'lifestyle'].includes(
        opts.category,
      )
    ) {
      filter.category = opts.category;
    }
    if (opts.q && opts.q.trim().length > 0) {
      const rx = new RegExp(escapeRegExp(opts.q.trim().slice(0, 60)), 'i');
      filter.$and = [{ $or: [{ title: rx }, { handle: rx }, { description: rx }] }];
    }
    const docs = await Channel.find(filter).sort({ updatedAt: -1 }).limit(50).exec();
    return Promise.all(docs.map((d) => toChannelDTO(d, viewerId)));
  }

  async function create(actorId: string, input: CreateChannelInput): Promise<ChannelDTO> {
    const actorOid = parseObjectId(actorId, 'user ID');
    try {
      const doc = await Channel.create({
        handle: input.handle,
        title: input.title,
        description: input.description,
        category: input.category ?? 'general',
        isPublic: input.isPublic,
        allowComments: input.allowComments,
        ownerId: actorOid,
        adminIds: [actorOid],
        followerIds: [actorOid],
        postsCount: 0,
      });
      return toChannelDTO(doc, actorId);
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        throw new HttpError(409, 'HANDLE_TAKEN', 'Channel handle is already taken');
      }
      throw err;
    }
  }

  async function getById(viewerId: string, channelId: string): Promise<ChannelDTO> {
    const ch = await Channel.findById(parseObjectId(channelId, 'channel ID')).exec();
    if (!ch) throw new HttpError(404, 'NOT_FOUND', 'Channel not found');
    const isAdmin = ch.adminIds.some((id) => id.toString() === viewerId);
    const isFollower = ch.followerIds.some((id) => id.toString() === viewerId);
    if (!ch.isPublic && !isAdmin && !isFollower) {
      throw new HttpError(403, 'FORBIDDEN', 'This channel is private');
    }
    return toChannelDTO(ch, viewerId);
  }

  async function update(
    actorId: string,
    channelId: string,
    input: UpdateChannelInput,
  ): Promise<ChannelDTO> {
    const ch = await Channel.findById(parseObjectId(channelId, 'channel ID')).exec();
    if (!ch) throw new HttpError(404, 'NOT_FOUND', 'Channel not found');
    assertAdmin(ch, actorId);
    if (input.title !== undefined) ch.title = input.title;
    if (input.description !== undefined) ch.description = input.description;
    if (input.category !== undefined) ch.category = input.category;
    if (input.isPublic !== undefined) ch.isPublic = input.isPublic;
    if (input.allowComments !== undefined) ch.allowComments = input.allowComments;
    await ch.save();
    return toChannelDTO(ch, actorId);
  }

  async function remove(actorId: string, channelId: string): Promise<void> {
    const ch = await Channel.findById(parseObjectId(channelId, 'channel ID')).exec();
    if (!ch) throw new HttpError(404, 'NOT_FOUND', 'Channel not found');
    if (ch.ownerId.toString() !== actorId) {
      throw new HttpError(403, 'FORBIDDEN', 'Only the channel owner can delete this channel');
    }
    await Promise.all([
      ChannelComment.deleteMany({ channelId: ch._id }).exec(),
      ChannelPost.deleteMany({ channelId: ch._id }).exec(),
      Channel.deleteOne({ _id: ch._id }).exec(),
    ]);
  }

  async function setFollowing(
    actorId: string,
    channelId: string,
    follow: boolean,
  ): Promise<ChannelDTO> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const ch = await Channel.findById(parseObjectId(channelId, 'channel ID')).exec();
    if (!ch) throw new HttpError(404, 'NOT_FOUND', 'Channel not found');
    if (follow) {
      if (!ch.isPublic && !ch.adminIds.some((id) => id.toString() === actorId)) {
        throw new HttpError(403, 'FORBIDDEN', 'This channel is private');
      }
      await Channel.updateOne({ _id: ch._id }, { $addToSet: { followerIds: actorOid } }).exec();
    } else {
      await Channel.updateOne({ _id: ch._id }, { $pull: { followerIds: actorOid } }).exec();
    }
    const updated = (await Channel.findById(ch._id).exec()) ?? ch;
    return toChannelDTO(updated, actorId);
  }

  async function listPosts(viewerId: string, channelId: string): Promise<ChannelPostDTO[]> {
    const ch = await Channel.findById(parseObjectId(channelId, 'channel ID')).exec();
    if (!ch) throw new HttpError(404, 'NOT_FOUND', 'Channel not found');
    const isAdmin = ch.adminIds.some((id) => id.toString() === viewerId);
    const isFollower = ch.followerIds.some((id) => id.toString() === viewerId);
    if (!ch.isPublic && !isAdmin && !isFollower) {
      throw new HttpError(403, 'FORBIDDEN', 'This channel is private');
    }
    const filter: Record<string, unknown> = { channelId: ch._id };
    if (!isAdmin) filter.publishAt = { $lte: new Date() };
    const docs = await ChannelPost.find(filter).sort({ createdAt: -1 }).limit(50).exec();
    return toPostDTOs(docs);
  }

  async function createPost(
    actorId: string,
    channelId: string,
    input: CreateChannelPostInput,
  ): Promise<ChannelPostDTO> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const ch = await Channel.findById(parseObjectId(channelId, 'channel ID')).exec();
    if (!ch) throw new HttpError(404, 'NOT_FOUND', 'Channel not found');
    assertAdmin(ch, actorId);

    if (input.mediaKey) {
      const expectedKind = input.mediaMime?.startsWith('audio/') ? 'voice' : 'attachment';
      assertKeyOwnedBy(input.mediaKey, actorId, expectedKind);
    }

    const publishAt = input.publishAt ? new Date(input.publishAt) : new Date();
    const doc = await ChannelPost.create({
      channelId: ch._id,
      authorId: actorOid,
      text: input.text,
      mediaKey: input.mediaKey ?? null,
      mediaMime: input.mediaMime ?? null,
      mediaName: input.mediaName ?? null,
      poll: input.poll
        ? {
            question: input.poll.question,
            allowMultiple: input.poll.allowMultiple,
            options: input.poll.options.map((text, idx) => ({
              id: `copt_${idx}_${crypto.randomBytes(3).toString('hex')}`,
              text,
              voterIds: [],
            })),
          }
        : null,
      viewerIds: [actorOid],
      commentCount: 0,
      reactions: [],
      publishAt,
    });
    if (input.mediaKey && storage) {
      await storage.markReferenced([input.mediaKey]).catch(() => undefined);
    }
    await Channel.updateOne({ _id: ch._id }, { $inc: { postsCount: 1 } }).exec();
    const [dto] = await toPostDTOs([doc]);
    return dto!;
  }

  async function deletePost(actorId: string, channelId: string, postId: string): Promise<void> {
    const ch = await Channel.findById(parseObjectId(channelId, 'channel ID')).exec();
    if (!ch) throw new HttpError(404, 'NOT_FOUND', 'Channel not found');
    assertAdmin(ch, actorId);
    const post = await ChannelPost.findOneAndDelete({
      _id: parseObjectId(postId, 'post ID'),
      channelId: ch._id,
    }).exec();
    if (!post) throw new HttpError(404, 'NOT_FOUND', 'Post not found');
    await Promise.all([
      ChannelComment.deleteMany({ postId: post._id }).exec(),
      Channel.updateOne({ _id: ch._id }, { $inc: { postsCount: -1 } }).exec(),
    ]);
  }

  async function markPostViewed(
    actorId: string,
    channelId: string,
    postId: string,
  ): Promise<{ viewCount: number }> {
    const actorOid = parseObjectId(actorId, 'user ID');
    await assertCanReadChannelPost(channelId, postId, actorId);
    const updated = await ChannelPost.findOneAndUpdate(
      { _id: parseObjectId(postId, 'post ID'), channelId: parseObjectId(channelId, 'channel ID') },
      { $addToSet: { viewerIds: actorOid } },
      { new: true, projection: { viewerIds: 1 } },
    ).lean();
    if (!updated) throw new HttpError(404, 'NOT_FOUND', 'Post not found');
    return { viewCount: updated.viewerIds.length };
  }

  async function togglePostReaction(
    actorId: string,
    channelId: string,
    postId: string,
    emoji: string,
  ): Promise<ChannelPostDTO> {
    const actorOid = parseObjectId(actorId, 'user ID');
    await assertCanReadChannelPost(channelId, postId, actorId);
    const post = await ChannelPost.findOne({
      _id: parseObjectId(postId, 'post ID'),
      channelId: parseObjectId(channelId, 'channel ID'),
    }).exec();
    if (!post) throw new HttpError(404, 'NOT_FOUND', 'Post not found');
    const existing = post.reactions.find((r) => r.emoji === emoji);
    if (existing) {
      const idx = existing.userIds.findIndex((id) => id.toString() === actorId);
      if (idx !== -1) {
        existing.userIds.splice(idx, 1);
        if (existing.userIds.length === 0) {
          post.reactions = post.reactions.filter((r) => r.emoji !== emoji);
        }
      } else {
        existing.userIds.push(actorOid);
      }
    } else {
      post.reactions.push({ emoji, userIds: [actorOid] });
    }
    post.markModified('reactions');
    await post.save();
    const [dto] = await toPostDTOs([post]);
    return dto!;
  }

  async function votePostPoll(
    actorId: string,
    channelId: string,
    postId: string,
    optionId: string,
  ): Promise<ChannelPostDTO> {
    const actorOid = parseObjectId(actorId, 'user ID');
    await assertCanReadChannelPost(channelId, postId, actorId);
    const post = await ChannelPost.findOne({
      _id: parseObjectId(postId, 'post ID'),
      channelId: parseObjectId(channelId, 'channel ID'),
    }).exec();
    if (!post || !post.poll) throw new HttpError(404, 'NOT_FOUND', 'Poll not found');
    const target = post.poll.options.find((o) => o.id === optionId);
    if (!target) throw new HttpError(404, 'NOT_FOUND', 'Option not found');
    const already = target.voterIds.some((id) => id.toString() === actorId);
    if (!post.poll.allowMultiple) {
      for (const opt of post.poll.options) {
        opt.voterIds = opt.voterIds.filter((id) => id.toString() !== actorId);
      }
    }
    if (!already) {
      target.voterIds.push(actorOid);
    } else if (post.poll.allowMultiple) {
      target.voterIds = target.voterIds.filter((id) => id.toString() !== actorId);
    }
    post.markModified('poll');
    await post.save();
    const [dto] = await toPostDTOs([post]);
    return dto!;
  }

  async function listComments(actorId: string, channelId: string, postId: string): Promise<ChannelCommentDTO[]> {
    await assertCanReadChannelPost(channelId, postId, actorId);
    const docs = await ChannelComment.find({
      channelId: parseObjectId(channelId, 'channel ID'),
      postId: parseObjectId(postId, 'post ID'),
    })
      .sort({ createdAt: 1 })
      .limit(100)
      .exec();
    if (docs.length === 0) return [];
    const users = await User.find({ _id: { $in: docs.map((d) => d.authorId) } }).exec();
    const userMap = new Map(users.map((u) => [u._id.toString(), u]));
    const avatarKeys = users.map((u) => u.avatarKey).filter((k): k is string => Boolean(k));
    const avatarUrls =
      storage && avatarKeys.length > 0 ? await storage.getDownloadUrls(avatarKeys) : new Map<string, string>();
    return docs
      .map((d) => {
        const u = userMap.get(d.authorId.toString());
        if (!u) return null;
        const pub = u.toPublic(u.avatarKey ? (avatarUrls.get(u.avatarKey) ?? null) : null);
        return {
          id: d._id.toString(),
          postId: d.postId.toString(),
          author: u._id.toString() === actorId ? pub : sanitizePeerUser(pub),
          text: d.text,
          createdAt: d.createdAt.toISOString(),
        };
      })
      .filter((c): c is ChannelCommentDTO => c !== null);
  }

  async function addComment(
    actorId: string,
    channelId: string,
    postId: string,
    text: string,
  ): Promise<ChannelCommentDTO> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const { ch } = await assertCanReadChannelPost(channelId, postId, actorId);
    if (!ch.allowComments) {
      throw new HttpError(403, 'COMMENTS_DISABLED', 'Comments are disabled on this channel');
    }
    const post = await ChannelPost.findOne({ _id: parseObjectId(postId, 'post ID'), channelId: ch._id }).lean();
    if (!post) throw new HttpError(404, 'NOT_FOUND', 'Post not found');
    const doc = await ChannelComment.create({
      channelId: ch._id,
      postId: post._id,
      authorId: actorOid,
      text,
    });
    await ChannelPost.updateOne({ _id: post._id }, { $inc: { commentCount: 1 } }).exec();
    const author = await User.findById(actorOid).exec();
    if (!author) throw new HttpError(404, 'NOT_FOUND', 'User not found');
    const avatarUrl =
      author.avatarKey && storage ? await storage.getDownloadUrl(author.avatarKey) : null;
    return {
      id: doc._id.toString(),
      postId: doc.postId.toString(),
      author: author.toPublic(avatarUrl),
      text: doc.text,
      createdAt: doc.createdAt.toISOString(),
    };
  }

  async function getAnalytics(actorId: string, channelId: string): Promise<ChannelAnalyticsDTO> {
    const ch = await Channel.findById(parseObjectId(channelId, 'channel ID')).exec();
    if (!ch) throw new HttpError(404, 'NOT_FOUND', 'Channel not found');
    assertAdmin(ch, actorId);
    const posts = await ChannelPost.find({ channelId: ch._id }, { viewerIds: 1, reactions: 1, commentCount: 1 }).lean();
    const totalViews = posts.reduce((acc, p) => acc + p.viewerIds.length, 0);
    const totalReactions = posts.reduce(
      (acc, p) => acc + (p.reactions ?? []).reduce((ra, r) => ra + r.userIds.length, 0),
      0,
    );
    const totalComments = posts.reduce((acc, p) => acc + (p.commentCount ?? 0), 0);
    return {
      followerCount: ch.followerIds.length,
      postsCount: posts.length,
      totalViews,
      avgViewsPerPost: posts.length > 0 ? Math.round((totalViews / posts.length) * 10) / 10 : 0,
      totalReactions,
      totalComments,
    };
  }

  async function toggleLiveBroadcast(
    actorId: string,
    channelId: string,
    active: boolean,
  ): Promise<ChannelDTO> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const ch = await Channel.findById(parseObjectId(channelId, 'channel ID')).exec();
    if (!ch) throw new HttpError(404, 'NOT_FOUND', 'Channel not found');
    assertAdmin(ch, actorId);
    if (!active) {
      if (ch.liveRoomCode) {
        await Conversation.updateOne(
          { roomCode: ch.liveRoomCode, isEphemeralRoom: true },
          { $set: { expiresAt: new Date(Date.now() - 1000) } },
        ).exec();
      }
      ch.liveRoomCode = null;
      await ch.save();
      return toChannelDTO(ch, actorId);
    }
    const code = makeLiveCode();
    await Conversation.create({
      type: 'group',
      name: `${ch.title} Live`,
      isEphemeralRoom: true,
      roomCode: code,
      expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
      members: [{ userId: actorOid, role: 'admin', lastReadMessageId: null, joinedAt: new Date() }],
    });
    ch.liveRoomCode = code;
    await ch.save();
    return toChannelDTO(ch, actorId);
  }

  return {
    list,
    create,
    getById,
    update,
    remove,
    setFollowing,
    listPosts,
    createPost,
    deletePost,
    markPostViewed,
    togglePostReaction,
    votePostPoll,
    listComments,
    addComment,
    getAnalytics,
    toggleLiveBroadcast,
  };
}

export type ChannelService = ReturnType<typeof createChannelService>;
