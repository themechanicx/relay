import crypto from 'node:crypto';
import type {
  AttachmentInput,
  CallInfoDTO,
  ChecklistActionInput,
  ChecklistInput,
  ContactCardDTO,
  EncryptedPayloadDTO,
  EventInput,
  GlobalSearchResultDTO,
  InlineButtonDTO,
  LocationDTO,
  LocationInput,
  MessageDTO,
  MessageReminderDTO,
  MessageType,
  PollInput,
  ScheduledMessageDTO,
  StickerDTO,
  VaultCaptureAlertDTO,
  VaultInput,
} from '@chat/shared';
import mongoose, { type Types } from 'mongoose';
import { HttpError } from '../../lib/errors.js';
import { recordSecurityAudit } from '../../lib/audit.js';
import { assertKeyOwnedBy, type StorageService } from '../../lib/storage.js';
import type { RealtimeEmitter } from '../../realtime/types.js';
import { Conversation } from '../conversations/conversation.model.js';
import type { PushService } from '../push/push.service.js';
import { areUsersBlocked } from '../safety/blocks.js';
import { User } from '../users/user.model.js';
import { Message, type IMessageReplyTo, type MessageDocument } from './message.model.js';
import { MessageReminder } from './reminder.model.js';
import { ScheduledMessage } from './scheduledMessage.model.js';

const HEX_OBJECT_ID = /^[a-fA-F0-9]{24}$/;
const BEFORE_PAGE_SIZE = 30;
const AFTER_PAGE_CAP = 100;
const SEARCH_LIMIT = 40;
const EDIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_REACTIONS_PER_MESSAGE = 12;

export function parseObjectId(id: string, label = 'ID'): Types.ObjectId {
  if (!HEX_OBJECT_ID.test(id) || !mongoose.isValidObjectId(id)) {
    throw new HttpError(400, 'INVALID_ID', `Invalid ${label}`);
  }
  return new mongoose.Types.ObjectId(id);
}

export function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 11000;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildLastMessageSnapshot(doc: MessageDocument) {
  const fallbackText = doc.encryptedPayload
    ? 'Encrypted message'
    : doc.vault
      ? 'Zero-Leak Vault file'
      : doc.viewOnce
        ? doc.type === 'video'
          ? 'View-once video'
          : doc.type === 'audio'
            ? 'View-once voice note'
            : 'View-once photo'
      : doc.type === 'checklist'
        ? doc.checklist?.title
          ? `Checklist: ${doc.checklist.title}`
          : 'Checklist'
        : doc.type === 'video'
          ? 'Video'
          : doc.type === 'event'
            ? doc.event?.title
              ? `Event: ${doc.event.title}`
              : 'Event'
            : doc.type === 'location'
              ? doc.location?.label || 'Location'
              : doc.type === 'contact'
                ? doc.contactCard?.name
                  ? `Contact: ${doc.contactCard.name}`
                  : 'Contact'
                : doc.type === 'sticker'
                  ? doc.sticker?.emoji || 'Sticker'
                  : '';
  return {
    id: doc._id,
    senderId: doc.senderId,
    type: doc.type,
    text: doc.deletedAt ? '' : doc.text || fallbackText,
    clientId: doc.clientId,
    createdAt: doc.createdAt,
    deliveredTo: doc.deliveredTo,
    attachmentName: doc.deletedAt ? null : (doc.attachment?.name ?? null),
    deletedAt: doc.deletedAt ?? null,
    ephemeral: doc.ephemeral
      ? {
          ttlSeconds: doc.ephemeral.ttlSeconds,
          expiresAt: doc.ephemeral.expiresAt ?? null,
        }
      : null,
    silent: Boolean(doc.silent),
  };
}

export interface CreateMessageInput {
  conversationId: string;
  senderId: string | null;
  clientId: string;
  text: string;
  type: MessageType;
  attachment?: AttachmentInput;
  poll?: PollInput;
  checklist?: ChecklistInput;
  viewOnce?: boolean;
  vault?: VaultInput;
  event?: EventInput;
  location?: LocationInput;
  contactCard?: ContactCardDTO;
  sticker?: StickerDTO;
  encryptedPayload?: EncryptedPayloadDTO;
  inlineButtons?: InlineButtonDTO[][];
  botId?: string;
  forwarded?: boolean;
  skipOwnerCheck?: boolean;
  replyToId?: string;
  callInfo?: CallInfoDTO;
  ephemeralTtlSec?: number;
  silent?: boolean;
}

export interface CreateMessageResult {
  message: MessageDTO;
  created: boolean;
}

export interface ListMessagesOptions {
  before?: string;
  after?: string;
  viewerUserId?: string;
}

export interface ListMessagesResult {
  messages: MessageDTO[];
  hasMore: boolean;
}

export interface MessageServiceDeps {
  storage?: StorageService;
  emitter?: RealtimeEmitter;
  pushService?: PushService;
}

export function redactUnrevealedWhisper(dto: MessageDTO): MessageDTO {
  return {
    ...dto,
    text: '',
    attachment: null,
    poll: null,
    checklist: null,
    event: null,
    location: null,
    contactCard: null,
    sticker: null,
    encryptedPayload: null,
  };
}

export interface MessageService {
  create(input: CreateMessageInput): Promise<CreateMessageResult>;
  addSystemMessage(conversationId: string, text: string): Promise<MessageDTO>;
  listMessages(conversationId: string, options?: ListMessagesOptions): Promise<ListMessagesResult>;
  searchMessages(conversationId: string, query: string, viewerUserId?: string): Promise<MessageDTO[]>;
  searchAllConversations(
    actorId: string,
    opts: { q?: string; type?: string; from?: string; to?: string },
  ): Promise<GlobalSearchResultDTO[]>;
  listConversationMedia(
    actorId: string,
    conversationId: string,
    tab: 'media' | 'docs' | 'links',
  ): Promise<MessageDTO[]>;
  hydrateMessage(doc: MessageDocument, viewerUserId?: string): Promise<MessageDTO>;
  hydrateMessages(docs: MessageDocument[], viewerUserId?: string): Promise<MessageDTO[]>;
  editMessage(actorId: string, conversationId: string, messageId: string, text: string): Promise<MessageDTO>;
  deleteMessage(actorId: string, conversationId: string, messageId: string): Promise<MessageDTO>;
  deleteMessageForMe(actorId: string, conversationId: string, messageId: string): Promise<void>;
  updateChecklist(
    actorId: string,
    conversationId: string,
    messageId: string,
    action: ChecklistActionInput,
  ): Promise<MessageDTO>;
  openViewOnce(
    actorId: string,
    conversationId: string,
    messageId: string,
  ): Promise<{ url: string; mime: string; name: string; message: MessageDTO }>;
  openVaultMedia(
    actorId: string,
    conversationId: string,
    messageId: string,
  ): Promise<{
    url: string;
    mime: string;
    name: string;
    watermarkText: string;
    spotlightMode: boolean;
    watermark: boolean;
    lockOnCapture: boolean;
    message: MessageDTO;
  }>;
  revokeVaultMedia(
    actorId: string,
    conversationId: string,
    messageId: string,
  ): Promise<MessageDTO>;
  reportVaultCaptureAttempt(
    actorId: string,
    conversationId: string,
    messageId: string,
    reason: VaultCaptureAlertDTO['reason'],
  ): Promise<MessageDTO>;
  createReminder(
    actorId: string,
    conversationId: string,
    messageId: string,
    input: { remindAt: string; note?: string },
  ): Promise<MessageReminderDTO>;
  listReminders(actorId: string): Promise<MessageReminderDTO[]>;
  cancelReminder(actorId: string, reminderId: string): Promise<void>;
  processDueReminders(now?: Date): Promise<number>;
  toggleReaction(
    actorId: string,
    conversationId: string,
    messageId: string,
    emoji: string,
  ): Promise<MessageDTO>;
  votePoll(
    actorId: string,
    conversationId: string,
    messageId: string,
    optionId: string,
  ): Promise<MessageDTO>;
  rsvpEvent(
    actorId: string,
    conversationId: string,
    messageId: string,
    status: 'going' | 'maybe' | 'declined',
    withGuest?: boolean,
  ): Promise<MessageDTO>;
  updateLiveLocation(
    actorId: string,
    conversationId: string,
    messageId: string,
    coords: { latitude: number; longitude: number },
  ): Promise<MessageDTO>;
  revealEphemeral(
    actorId: string,
    conversationId: string,
    messageId: string,
  ): Promise<MessageDTO & { newlyRevealed?: boolean }>;
  forwardMessage(
    actorId: string,
    sourceConversationId: string,
    messageId: string,
    targetConversationIds: string[],
  ): Promise<MessageDTO[]>;
  burnExpiredEphemerals(now?: Date): Promise<number>;
  setStarred(actorId: string, conversationId: string, messageId: string, starred: boolean): Promise<void>;
  listStarred(actorId: string): Promise<MessageDTO[]>;
  createScheduled(
    actorId: string,
    conversationId: string,
    input: { text: string; scheduledFor: string; silent?: boolean },
  ): Promise<ScheduledMessageDTO>;
  listScheduled(actorId: string, conversationId: string): Promise<ScheduledMessageDTO[]>;
  cancelScheduled(actorId: string, conversationId: string, scheduledId: string): Promise<void>;
  processDueScheduled(now?: Date): Promise<number>;
}

export function createMessageService(deps: MessageServiceDeps = {}): MessageService {
  const { storage, emitter, pushService } = deps;

  async function hydrateMessages(
    docs: MessageDocument[],
    viewerUserId?: string,
    options?: { skipStarredLookup?: boolean },
  ): Promise<MessageDTO[]> {
    if (docs.length === 0) return [];

    const keys = docs
      .filter((d) => !d.deletedAt && !d.viewOnce && !d.vault && d.attachment?.key)
      .map((d) => d.attachment!.key);

    const [urlMap, starredSet] = await Promise.all([
      storage && keys.length > 0 ? storage.getDownloadUrls(keys) : Promise.resolve(new Map<string, string>()),
      !options?.skipStarredLookup && viewerUserId && HEX_OBJECT_ID.test(viewerUserId)
        ? User.findById(viewerUserId, { starredMessageIds: 1 })
            .lean()
            .then((u) => new Set((u?.starredMessageIds ?? []).map((id) => id.toString())))
        : Promise.resolve(new Set<string>()),
    ]);

    return docs.map((doc) => {
      const isLockedForViewer =
        Boolean(viewerUserId) &&
        Boolean(doc.ephemeral) &&
        !doc.ephemeral?.expiresAt &&
        doc.senderId?.toString() !== viewerUserId;
      const isViewOnce = Boolean(doc.viewOnce) && !doc.deletedAt;
      const isVault = Boolean(doc.vault) && !doc.deletedAt;
      const isSender = Boolean(viewerUserId) && doc.senderId?.toString() === viewerUserId;
      const attachmentUrl =
        !doc.deletedAt && !isLockedForViewer && !isViewOnce && !isVault && doc.attachment?.key
          ? (urlMap.get(doc.attachment.key) ?? '')
          : null;
      const dto = doc.toDTO({
        attachmentUrl,
        starredByMe: viewerUserId ? starredSet.has(doc._id.toString()) : undefined,
      });
      // Redact unrevealed whisper content server-side so recipients cannot sniff any payload before reveal.
      if (isLockedForViewer) {
        return redactUnrevealedWhisper(dto);
      }
      if (isVault && dto.attachment) {
        dto.attachment = { ...dto.attachment, url: '' };
      }
      if (isViewOnce) {
        if (dto.attachment) {
          dto.attachment = { ...dto.attachment, url: '' };
        }
        const viewedIds = (doc.viewedBy ?? []).map((id) => id.toString());
        if (isSender) {
          dto.viewOnceState = viewedIds.length > 0 ? 'opened' : 'sent';
        } else if (viewerUserId) {
          dto.viewOnceState = viewedIds.includes(viewerUserId) ? 'opened' : 'unopened';
        } else {
          dto.viewOnceState = 'unopened';
        }
      }
      return dto;
    });
  }

  async function hydrateMessage(doc: MessageDocument, viewerUserId?: string): Promise<MessageDTO> {
    const [dto] = await hydrateMessages([doc], viewerUserId);
    return dto!;
  }

  async function create(input: CreateMessageInput): Promise<CreateMessageResult> {
    const convOid = parseObjectId(input.conversationId, 'conversation ID');
    const senderOid = input.senderId === null ? null : parseObjectId(input.senderId, 'sender ID');

    if (input.attachment && !input.skipOwnerCheck) {
      if (!senderOid) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Attachments require a sender');
      }
      const expectedKind = input.type === 'audio' ? 'voice' : 'attachment';
      assertKeyOwnedBy(input.attachment.key, senderOid.toString(), expectedKind);
    }

    let replyTo: IMessageReplyTo | null = null;
    if (input.replyToId) {
      const replyOid = parseObjectId(input.replyToId, 'reply message ID');
      const target = await Message.findOne({ _id: replyOid, conversationId: convOid }).lean();
      if (!target) {
        throw new HttpError(404, 'NOT_FOUND', 'Message being replied to not found');
      }
      replyTo = {
        id: target._id,
        senderId: target.senderId,
        type: target.type,
        text: target.deletedAt ? '' : (target.ephemeral ? '' : target.text.slice(0, 200)),
        attachmentName: target.deletedAt ? null : (target.attachment?.name ?? null),
        deleted: Boolean(target.deletedAt),
      };
    }

    const pollData = input.poll
      ? {
          question: input.poll.question,
          allowMultiple: input.poll.allowMultiple,
          options: input.poll.options.map((text, idx) => ({
            id: `opt_${idx}_${crypto.randomBytes(3).toString('hex')}`,
            text,
            voterIds: [],
          })),
        }
      : null;

    const checklistData = input.checklist
      ? {
          title: input.checklist.title,
          items: input.checklist.items.map((text, idx) => ({
            id: `chk_${idx}_${crypto.randomBytes(3).toString('hex')}`,
            text,
            done: false,
            doneBy: null,
          })),
        }
      : null;

    const callInfoData = input.callInfo
      ? {
          callId: input.callInfo.callId,
          kind: input.callInfo.kind,
          status: input.callInfo.status,
          durationSec: input.callInfo.durationSec,
          participantIds: input.callInfo.participantIds.map((id) =>
            parseObjectId(id, 'participant ID'),
          ),
        }
      : null;

    const vaultData =
      input.vault &&
      (input.type === 'image' || input.type === 'file' || input.type === 'video') &&
      input.attachment
        ? {
            spotlightMode: input.vault.spotlightMode ?? true,
            watermark: input.vault.watermark ?? true,
            maxViews: input.vault.maxViews ?? null,
            expiresAt: input.vault.ttlMinutes
              ? new Date(Date.now() + input.vault.ttlMinutes * 60_000)
              : null,
            revokedAt: null,
            revokedReason: null,
            lockOnCapture: input.vault.lockOnCapture ?? true,
            viewCount: 0,
            captureAlerts: [],
          }
        : null;

    const ephemeralData =
      input.ephemeralTtlSec && (input.ephemeralTtlSec === 30 || input.ephemeralTtlSec === 300)
        ? { ttlSeconds: input.ephemeralTtlSec, expiresAt: null }
        : null;

    const eventData = input.event
      ? {
          title: input.event.title,
          startsAt: input.event.startsAt,
          endsAt: input.event.endsAt ?? null,
          allowGuests: Boolean(input.event.allowGuests),
          location: input.event.location ?? null,
          description: input.event.description ?? null,
          rsvps: { going: [], maybe: [], declined: [], plusOnes: [] },
        }
      : null;

    const locationData: LocationDTO | null = input.location
      ? {
          latitude: input.location.latitude,
          longitude: input.location.longitude,
          label: input.location.label ?? null,
          liveUntil: input.location.liveMinutes
            ? new Date(Date.now() + input.location.liveMinutes * 60_000).toISOString()
            : null,
          updatedAt: input.location.liveMinutes ? new Date().toISOString() : null,
        }
      : null;

    const existingIdem = senderOid
      ? await Message.findOne({ senderId: senderOid, clientId: input.clientId })
      : null;
    if (existingIdem) {
      if (existingIdem.conversationId.toString() !== convOid.toString()) {
        throw new HttpError(409, 'CONFLICT', 'clientId already used in another conversation');
      }
      return { message: await hydrateMessage(existingIdem, senderOid?.toString()), created: false };
    }

    const seqDoc = await Conversation.findOneAndUpdate(
      { _id: convOid },
      { $inc: { messageSeq: 1 } },
      {
        new: true,
        timestamps: false,
        projection: { messageSeq: 1, isSecretChat: 1, disappearingTtlSec: 1 },
      },
    ).lean();
    const resolvedEphemeral =
      ephemeralData ??
      (!input.viewOnce &&
      input.type !== 'system' &&
      input.type !== 'call' &&
      seqDoc?.disappearingTtlSec &&
      seqDoc.disappearingTtlSec > 0
        ? {
            ttlSeconds: seqDoc.disappearingTtlSec,
            expiresAt: new Date(Date.now() + seqDoc.disappearingTtlSec * 1000),
          }
        : null);
    if (seqDoc?.isSecretChat && input.type !== 'system') {
      if (input.text && input.text.length > 0) {
        throw new HttpError(
          400,
          'PLAINTEXT_NOT_ALLOWED_IN_SECRET_CHAT',
          'Secret chats accept only end-to-end encrypted payloads',
        );
      }
      if (!input.encryptedPayload) {
        throw new HttpError(
          400,
          'ENCRYPTION_REQUIRED',
          'Secret chats require an encryptedPayload',
        );
      }
    }
    const nextSequence = typeof seqDoc?.messageSeq === 'number' ? seqDoc.messageSeq : undefined;

    let message: MessageDocument;
    try {
      message = await Message.create({
        conversationId: convOid,
        senderId: senderOid,
        type: input.type,
        text: seqDoc?.isSecretChat ? '' : input.text,
        clientId: input.clientId,
        deliveredTo: [],
        attachment: input.attachment ?? null,
        replyTo,
        poll: pollData,
        checklist: checklistData,
        viewOnce: Boolean(
          !vaultData &&
            input.viewOnce &&
            (input.type === 'image' || input.type === 'video' || input.type === 'audio'),
        ),
        viewedBy: [],
        vault: vaultData,
        event: eventData,
        callInfo: callInfoData,
        ephemeral: resolvedEphemeral,
        silent: Boolean(input.silent),
        forwarded: Boolean(input.forwarded),
        location: locationData,
        contactCard: input.contactCard ?? null,
        sticker: input.sticker ?? null,
        encryptedPayload: input.encryptedPayload ?? null,
        inlineButtons: input.inlineButtons ?? null,
        botId: input.botId ? parseObjectId(input.botId, 'bot ID') : null,
        ...(nextSequence !== undefined ? { sequence: nextSequence } : {}),
      });
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        const existing = await Message.findOne({
          senderId: senderOid,
          clientId: input.clientId,
        });
        if (!existing) {
          throw err;
        }
        if (existing.conversationId.toString() !== convOid.toString()) {
          throw new HttpError(409, 'CONFLICT', 'clientId already used in another conversation');
        }
        return { message: await hydrateMessage(existing, senderOid?.toString()), created: false };
      }
      throw err;
    }

    if (input.attachment?.key && storage) {
      await storage.markReferenced([input.attachment.key]).catch(() => undefined);
    }

    const clearSenderMarkedUnread = Boolean(
      senderOid && input.type !== 'system' && input.type !== 'call',
    );
    const [convUpdateRes, [hydrated]] = await Promise.all([
      Conversation.updateOne(
        {
          _id: convOid,
          $or: [
            { lastMessage: null },
            { lastMessage: { $exists: false } },
            { 'lastMessage.id': { $lte: message._id } },
          ],
        },
        {
          $set: {
            lastMessage: buildLastMessageSnapshot(message),
            updatedAt: message.createdAt,
            ...(input.type !== 'system' ? { 'members.$[].hiddenAt': null } : {}),
            ...(clearSenderMarkedUnread ? { 'members.$[senderMember].markedUnread': false } : {}),
          },
        },
        {
          timestamps: false,
          ...(clearSenderMarkedUnread ? { arrayFilters: [{ 'senderMember.userId': senderOid }] } : {}),
        },
      ),
      // Brand-new message cannot already be starred; skip redundant User.findById(starredMessageIds) round trip.
      hydrateMessages([message], senderOid?.toString(), { skipStarredLookup: true }),
    ]);

    if (convUpdateRes.matchedCount === 0 && (clearSenderMarkedUnread || input.type !== 'system')) {
      await Conversation.updateOne(
        { _id: convOid },
        {
          $set: {
            ...(input.type !== 'system' ? { 'members.$[].hiddenAt': null } : {}),
            ...(clearSenderMarkedUnread ? { 'members.$[senderMember].markedUnread': false } : {}),
          },
        },
        {
          timestamps: false,
          ...(clearSenderMarkedUnread ? { arrayFilters: [{ 'senderMember.userId': senderOid }] } : {}),
        },
      );
    }

    return { message: hydrated!, created: true };
  }

  async function addSystemMessage(conversationId: string, text: string): Promise<MessageDTO> {
    const result = await create({
      conversationId,
      senderId: null,
      clientId: crypto.randomUUID(),
      text,
      type: 'system',
    });
    return result.message;
  }

  async function getClearedBeforeForViewer(
    convOid: Types.ObjectId,
    viewerUserId?: string,
  ): Promise<Date | null> {
    if (!viewerUserId || !HEX_OBJECT_ID.test(viewerUserId)) return null;
    const conv = await Conversation.findById(convOid, { members: 1 }).lean();
    const member = conv?.members.find((m) => m.userId.toString() === viewerUserId);
    return member?.clearedBefore ?? null;
  }

  async function listMessages(
    conversationId: string,
    options: ListMessagesOptions = {},
  ): Promise<ListMessagesResult> {
    const convOid = parseObjectId(conversationId, 'conversation ID');

    if (options.before !== undefined && options.after !== undefined) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Cannot specify both before and after');
    }

    const viewerOid =
      options.viewerUserId && HEX_OBJECT_ID.test(options.viewerUserId)
        ? parseObjectId(options.viewerUserId, 'user ID')
        : null;
    const clearedBefore = await getClearedBeforeForViewer(convOid, options.viewerUserId);

    const baseFilter: Record<string, unknown> = { conversationId: convOid };
    if (viewerOid) {
      baseFilter.deletedFor = { $ne: viewerOid };
    }
    if (clearedBefore) {
      baseFilter.createdAt = { $gt: clearedBefore };
    }

    if (options.after !== undefined) {
      const afterOid = parseObjectId(options.after, 'after cursor');
      const docs = await Message.find({ ...baseFilter, _id: { $gt: afterOid } })
        .sort({ _id: 1 })
        .limit(AFTER_PAGE_CAP + 1)
        .exec();

      const hasMore = docs.length > AFTER_PAGE_CAP;
      const page = hasMore ? docs.slice(0, AFTER_PAGE_CAP) : docs;
      return {
        messages: await hydrateMessages(page, options.viewerUserId),
        hasMore,
      };
    }

    const now = new Date();
    const filter: Record<string, unknown> = {
      ...baseFilter,
      $or: [
        { ephemeral: null },
        { 'ephemeral.expiresAt': null },
        { 'ephemeral.expiresAt': { $gt: now } },
      ],
    };
    if (options.before !== undefined) {
      filter._id = { $lt: parseObjectId(options.before, 'before cursor') };
    }

    const docs = await Message.find(filter)
      .sort({ _id: -1 })
      .limit(BEFORE_PAGE_SIZE + 1)
      .exec();

    const hasMore = docs.length > BEFORE_PAGE_SIZE;
    const page = (hasMore ? docs.slice(0, BEFORE_PAGE_SIZE) : docs).reverse();
    return {
      messages: await hydrateMessages(page, options.viewerUserId),
      hasMore,
    };
  }

  async function searchMessages(
    conversationId: string,
    query: string,
    viewerUserId?: string,
  ): Promise<MessageDTO[]> {
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const trimmed = query.trim().slice(0, 100);
    if (!trimmed) return [];

    const viewerOid =
      viewerUserId && HEX_OBJECT_ID.test(viewerUserId) ? parseObjectId(viewerUserId, 'user ID') : null;
    const clearedBefore = await getClearedBeforeForViewer(convOid, viewerUserId);

    const regex = new RegExp(escapeRegExp(trimmed), 'i');
    const filter: Record<string, unknown> = {
      conversationId: convOid,
      deletedAt: null,
      ephemeral: null,
      $or: [
        { text: regex },
        { 'attachment.name': regex },
        { 'poll.question': regex },
        { 'checklist.title': regex },
      ],
    };
    if (viewerOid) {
      filter.deletedFor = { $ne: viewerOid };
    }
    if (clearedBefore) {
      filter.createdAt = { $gt: clearedBefore };
    }

    const docs = await Message.find(filter)
      .sort({ _id: -1 })
      .limit(SEARCH_LIMIT)
      .exec();

    return hydrateMessages(docs, viewerUserId);
  }

  async function searchAllConversations(
    actorId: string,
    opts: { q?: string; type?: string; from?: string; to?: string },
  ): Promise<GlobalSearchResultDTO[]> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const convs = await Conversation.find({
      members: {
        $elemMatch: {
          userId: actorOid,
          locked: { $ne: true },
          $or: [{ hiddenAt: null }, { hiddenAt: { $exists: false } }],
        },
      },
    })
      .select({ _id: 1, type: 1, name: 1, members: 1 })
      .lean();
    if (convs.length === 0) return [];

    const peerIds = new Set<string>();
    for (const c of convs) {
      if (c.type === 'direct') {
        const peer = c.members.find((m) => m.userId.toString() !== actorId);
        if (peer) peerIds.add(peer.userId.toString());
      }
    }
    const peerUsers =
      peerIds.size > 0
        ? await User.find({ _id: { $in: Array.from(peerIds) } }, { name: 1 }).lean()
        : [];
    const peerNameMap = new Map(peerUsers.map((u) => [u._id.toString(), u.name]));
    const convTitleMap = new Map<string, { title: string; type: 'direct' | 'group' }>();
    const perConvClauses: Record<string, unknown>[] = [];
    for (const c of convs) {
      const cid = c._id.toString();
      const me = c.members.find((m) => m.userId.toString() === actorId);
      const clause: Record<string, unknown> = { conversationId: c._id };
      if (me?.clearedBefore) clause.createdAt = { $gt: me.clearedBefore };
      perConvClauses.push(clause);
      let title = c.name || 'Group';
      if (c.type === 'direct') {
        const peer = c.members.find((m) => m.userId.toString() !== actorId);
        title = (peer ? peerNameMap.get(peer.userId.toString()) : null) ?? 'Direct chat';
      }
      convTitleMap.set(cid, { title, type: c.type });
    }

    const andFilters: Record<string, unknown>[] = [
      { $or: perConvClauses },
      { deletedAt: null },
      { deletedFor: { $ne: actorOid } },
      {
        $or: [
          { ephemeral: null },
          { 'ephemeral.expiresAt': { $gt: new Date() } },
        ],
      },
    ];

    const trimmed = opts.q?.trim().slice(0, 100);
    if (trimmed) {
      const regex = new RegExp(escapeRegExp(trimmed), 'i');
      andFilters.push({
        $or: [
          { text: regex },
          { 'attachment.name': regex },
          { 'poll.question': regex },
          { 'checklist.title': regex },
        ],
      });
    }
    if (opts.type === 'link') {
      andFilters.push({ text: /https?:\/\//i });
    } else if (
      opts.type === 'image' ||
      opts.type === 'video' ||
      opts.type === 'audio' ||
      opts.type === 'file'
    ) {
      andFilters.push({ type: opts.type });
    }
    if (opts.from) {
      const d = new Date(opts.from);
      if (!Number.isNaN(d.getTime())) andFilters.push({ createdAt: { $gte: d } });
    }
    if (opts.to) {
      const d = new Date(opts.to);
      if (!Number.isNaN(d.getTime())) andFilters.push({ createdAt: { $lte: d } });
    }

    const docs = await Message.find({ $and: andFilters })
      .sort({ _id: -1 })
      .limit(SEARCH_LIMIT)
      .exec();
    const dtos = await hydrateMessages(docs, actorId);
    return dtos.map((message) => {
      const info = convTitleMap.get(message.conversationId) ?? {
        title: 'Chat',
        type: 'direct' as const,
      };
      return {
        message,
        conversationTitle: info.title,
        conversationType: info.type,
      };
    });
  }

  async function listConversationMedia(
    actorId: string,
    conversationId: string,
    tab: 'media' | 'docs' | 'links',
  ): Promise<MessageDTO[]> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const clearedBefore = await getClearedBeforeForViewer(convOid, actorId);

    const filter: Record<string, unknown> = {
      conversationId: convOid,
      deletedAt: null,
      deletedFor: { $ne: actorOid },
      viewOnce: { $ne: true },
      $or: [{ ephemeral: null }, { 'ephemeral.expiresAt': { $gt: new Date() } }],
    };
    if (clearedBefore) {
      filter.createdAt = { $gt: clearedBefore };
    }
    if (tab === 'media') {
      filter.type = { $in: ['image', 'video'] };
    } else if (tab === 'docs') {
      filter.type = { $in: ['file', 'audio'] };
    } else {
      filter.text = /https?:\/\//i;
    }

    const docs = await Message.find(filter).sort({ _id: -1 }).limit(100).exec();
    return hydrateMessages(docs, actorId);
  }

  async function syncLastMessageIfMatching(doc: MessageDocument): Promise<void> {
    await Conversation.updateOne(
      { _id: doc.conversationId, 'lastMessage.id': doc._id },
      { $set: { lastMessage: buildLastMessageSnapshot(doc) } },
      { timestamps: false },
    );
  }

  async function editMessage(
    actorId: string,
    conversationId: string,
    messageId: string,
    text: string,
  ): Promise<MessageDTO> {
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const msgOid = parseObjectId(messageId, 'message ID');
    const actorOid = parseObjectId(actorId, 'user ID');

    const msg = await Message.findOne({ _id: msgOid, conversationId: convOid });
    if (!msg) throw new HttpError(404, 'NOT_FOUND', 'Message not found');
    if (!msg.senderId || msg.senderId.toString() !== actorOid.toString()) {
      throw new HttpError(403, 'FORBIDDEN', 'You can only edit your own messages');
    }
    if (msg.type !== 'text' || msg.deletedAt) {
      throw new HttpError(400, 'BAD_REQUEST', 'Only active text messages can be edited');
    }
    if (msg.ephemeral && !msg.ephemeral.expiresAt) {
      throw new HttpError(400, 'BAD_REQUEST', 'Unrevealed whisper messages cannot be edited');
    }
    const convCheck = await Conversation.findById(convOid, { isSecretChat: 1 }).lean();
    if (convCheck?.isSecretChat) {
      throw new HttpError(400, 'BAD_REQUEST', 'Encrypted secret chat messages cannot be edited');
    }
    if (Date.now() - msg.createdAt.getTime() > EDIT_WINDOW_MS) {
      throw new HttpError(400, 'EDIT_WINDOW_EXPIRED', 'Messages can only be edited within 15 minutes');
    }

    if (msg.text !== text) {
      const revisions = msg.revisions ?? [];
      revisions.push({ text: msg.text, editedAt: new Date().toISOString() });
      msg.revisions = revisions.slice(-20);
      msg.markModified('revisions');
    }
    msg.text = text;
    msg.editedAt = new Date();
    await msg.save();
    await syncLastMessageIfMatching(msg);
    return hydrateMessage(msg);
  }

  async function deleteMessage(
    actorId: string,
    conversationId: string,
    messageId: string,
  ): Promise<MessageDTO> {
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const msgOid = parseObjectId(messageId, 'message ID');
    const actorOid = parseObjectId(actorId, 'user ID');

    const msg = await Message.findOne({ _id: msgOid, conversationId: convOid });
    if (!msg) throw new HttpError(404, 'NOT_FOUND', 'Message not found');
    if (!msg.senderId || msg.senderId.toString() !== actorOid.toString()) {
      throw new HttpError(403, 'FORBIDDEN', 'You can only delete your own messages');
    }

    if (msg.attachment?.key && storage) {
      await storage.deleteKeys([msg.attachment.key]).catch(() => undefined);
    }

    msg.deletedAt = new Date();
    msg.text = '';
    msg.attachment = null;
    msg.poll = null;
    msg.checklist = null;
    msg.reactions = [];
    await msg.save();
    await Promise.all([
      syncLastMessageIfMatching(msg),
      Conversation.updateOne(
        { _id: msg.conversationId, pinnedMessageId: msg._id },
        { $set: { pinnedMessageId: null } },
        { timestamps: false },
      ).exec(),
    ]);
    return hydrateMessage(msg);
  }

  async function deleteMessageForMe(
    actorId: string,
    conversationId: string,
    messageId: string,
  ): Promise<void> {
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const msgOid = parseObjectId(messageId, 'message ID');
    const actorOid = parseObjectId(actorId, 'user ID');
    const res = await Message.updateOne(
      { _id: msgOid, conversationId: convOid },
      { $addToSet: { deletedFor: actorOid } },
    ).exec();
    if (res.matchedCount === 0) {
      throw new HttpError(404, 'NOT_FOUND', 'Message not found');
    }
  }

  async function updateChecklist(
    actorId: string,
    conversationId: string,
    messageId: string,
    action: ChecklistActionInput,
  ): Promise<MessageDTO> {
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const msgOid = parseObjectId(messageId, 'message ID');
    const actorOid = parseObjectId(actorId, 'user ID');

    const msg = await Message.findOne({ _id: msgOid, conversationId: convOid });
    if (!msg || msg.type !== 'checklist' || !msg.checklist || msg.deletedAt) {
      throw new HttpError(404, 'NOT_FOUND', 'Checklist not found');
    }

    if (action.action === 'toggle') {
      const updated = await Message.findOneAndUpdate(
        {
          _id: msgOid,
          conversationId: convOid,
          type: 'checklist',
          deletedAt: null,
          'checklist.items.id': action.itemId,
        },
        [
          {
            $set: {
              'checklist.items': {
                $map: {
                  input: '$checklist.items',
                  as: 'it',
                  in: {
                    $cond: [
                      { $eq: ['$$it.id', action.itemId] },
                      {
                        id: '$$it.id',
                        text: '$$it.text',
                        done: { $not: ['$$it.done'] },
                        doneBy: { $cond: ['$$it.done', null, actorOid] },
                      },
                      '$$it',
                    ],
                  },
                },
              },
            },
          },
        ],
        { new: true },
      ).exec();
      if (!updated) throw new HttpError(404, 'NOT_FOUND', 'Checklist item not found');
      const dto = await hydrateMessage(updated, actorId);
      emitter?.toConversation(convOid.toString(), 'message:updated', dto);
      return dto;
    }

    if (action.action === 'add') {
      const newItem = {
        id: `chk_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        text: action.text,
        done: false,
        doneBy: null,
      };
      const updated = await Message.findOneAndUpdate(
        {
          _id: msgOid,
          conversationId: convOid,
          type: 'checklist',
          deletedAt: null,
          $expr: { $lt: [{ $size: '$checklist.items' }, 30] },
        },
        { $push: { 'checklist.items': newItem } },
        { new: true },
      ).exec();
      if (!updated) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Checklist can have at most 30 items');
      }
      const dto = await hydrateMessage(updated, actorId);
      emitter?.toConversation(convOid.toString(), 'message:updated', dto);
      return dto;
    }

    // Atomic remove keeping at least 1 item.
    const existsItem = msg.checklist.items.some((it) => it.id === action.itemId);
    if (!existsItem) throw new HttpError(404, 'NOT_FOUND', 'Checklist item not found');
    const updated = await Message.findOneAndUpdate(
      {
        _id: msgOid,
        conversationId: convOid,
        type: 'checklist',
        deletedAt: null,
        'checklist.items.id': action.itemId,
        $expr: { $gt: [{ $size: '$checklist.items' }, 1] },
      },
      { $pull: { 'checklist.items': { id: action.itemId } } },
      { new: true },
    ).exec();
    if (!updated) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Checklist must keep at least 1 item');
    }
    const dto = await hydrateMessage(updated, actorId);
    emitter?.toConversation(convOid.toString(), 'message:updated', dto);
    return dto;
  }

  async function openViewOnce(
    actorId: string,
    conversationId: string,
    messageId: string,
  ): Promise<{ url: string; mime: string; name: string; message: MessageDTO }> {
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const msgOid = parseObjectId(messageId, 'message ID');
    const actorOid = parseObjectId(actorId, 'user ID');
    const actorHex = actorOid.toString();

    const msg = await Message.findOne({ _id: msgOid, conversationId: convOid }).exec();
    if (!msg || !msg.viewOnce || msg.deletedAt || !msg.attachment?.key) {
      throw new HttpError(404, 'NOT_FOUND', 'View-once media not found');
    }

    const isSender = msg.senderId?.toString() === actorHex;
    let updatedDoc = msg;
    if (!isSender) {
      const atomicallyMarked = await Message.findOneAndUpdate(
        { _id: msgOid, conversationId: convOid, viewedBy: { $ne: actorOid } },
        { $addToSet: { viewedBy: actorOid } },
        { new: true },
      ).exec();
      if (!atomicallyMarked) {
        throw new HttpError(410, 'ALREADY_VIEWED', 'This view-once media has already been opened');
      }
      updatedDoc = atomicallyMarked;
    }

    const url = storage
      ? await storage.getDownloadUrl(updatedDoc.attachment!.key, { expiresInSeconds: 120 })
      : '';
    const dtoForActor = await hydrateMessage(updatedDoc, actorHex);
    if (!isSender && updatedDoc.senderId) {
      const dtoForSender = await hydrateMessage(updatedDoc, updatedDoc.senderId.toString());
      emitter?.toUser(updatedDoc.senderId.toString(), 'message:updated', dtoForSender);
      emitter?.toUser(actorHex, 'message:updated', dtoForActor);
    }

    return {
      url,
      mime: updatedDoc.attachment!.mime,
      name: updatedDoc.attachment!.name,
      message: dtoForActor,
    };
  }

  async function openVaultMedia(
    actorId: string,
    conversationId: string,
    messageId: string,
  ): Promise<{
    url: string;
    mime: string;
    name: string;
    watermarkText: string;
    spotlightMode: boolean;
    watermark: boolean;
    lockOnCapture: boolean;
    message: MessageDTO;
  }> {
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const msgOid = parseObjectId(messageId, 'message ID');
    const actorOid = parseObjectId(actorId, 'user ID');
    const actorHex = actorOid.toString();

    const msg = await Message.findOne({ _id: msgOid, conversationId: convOid }).exec();
    if (!msg || !msg.vault || msg.deletedAt || !msg.attachment?.key) {
      throw new HttpError(404, 'NOT_FOUND', 'Zero-Leak Vault file not found');
    }
    if (msg.vault.revokedAt) {
      throw new HttpError(410, 'VAULT_REVOKED', 'Access to this Zero-Leak Vault file was revoked');
    }
    if (msg.vault.expiresAt && msg.vault.expiresAt.getTime() <= Date.now()) {
      throw new HttpError(410, 'VAULT_EXPIRED', 'This Zero-Leak Vault file has expired');
    }

    const isSender = msg.senderId?.toString() === actorHex;
    let updatedDoc = msg;
    if (!isSender) {
      const guardFilter: Record<string, unknown> = {
        _id: msgOid,
        conversationId: convOid,
        'vault.revokedAt': null,
      };
      if (typeof msg.vault.maxViews === 'number' && msg.vault.maxViews > 0) {
        guardFilter['vault.viewCount'] = { $lt: msg.vault.maxViews };
      }
      const bumped = await Message.findOneAndUpdate(
        guardFilter,
        { $inc: { 'vault.viewCount': 1 } },
        { new: true },
      ).exec();
      if (!bumped) {
        throw new HttpError(
          410,
          'VAULT_LIMIT_REACHED',
          'Maximum view limit reached for this Zero-Leak Vault file',
        );
      }
      updatedDoc = bumped;
    }

    const viewer = await User.findById(actorOid, { name: 1 }).lean();
    const viewerName = (viewer?.name || 'Viewer').trim();
    const ts = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    const watermarkText = `${viewerName} • ${actorHex.slice(-6).toUpperCase()} • ${ts}`;

    const url = storage
      ? await storage.getDownloadUrl(updatedDoc.attachment!.key, { expiresInSeconds: 120 })
      : '';
    const dto = await hydrateMessage(updatedDoc, actorHex);
    if (!isSender) {
      emitter?.toConversation(convOid.toString(), 'message:updated', dto);
    }

    return {
      url,
      mime: updatedDoc.attachment!.mime,
      name: updatedDoc.attachment!.name,
      watermarkText,
      spotlightMode: Boolean(updatedDoc.vault!.spotlightMode),
      watermark: Boolean(updatedDoc.vault!.watermark),
      lockOnCapture: Boolean(updatedDoc.vault!.lockOnCapture),
      message: dto,
    };
  }

  async function revokeVaultMedia(
    actorId: string,
    conversationId: string,
    messageId: string,
  ): Promise<MessageDTO> {
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const msgOid = parseObjectId(messageId, 'message ID');
    const msg = await Message.findOne({ _id: msgOid, conversationId: convOid }).exec();
    if (!msg || !msg.vault || msg.deletedAt) {
      throw new HttpError(404, 'NOT_FOUND', 'Zero-Leak Vault file not found');
    }
    if (!msg.senderId || msg.senderId.toString() !== actorId) {
      throw new HttpError(403, 'FORBIDDEN', 'Only the sender can revoke a Zero-Leak Vault file');
    }
    const keyToDelete = msg.attachment?.key;
    msg.vault.revokedAt = new Date();
    msg.vault.revokedReason = 'sender_revoked';
    msg.markModified('vault');
    await msg.save();
    recordSecurityAudit({ actorId, targetId: msg._id.toString(), action: 'vault_revoked', outcome: 'success' });
    if (keyToDelete && storage) {
      await storage.deleteKeys([keyToDelete]).catch(() => undefined);
    }
    const dto = await hydrateMessage(msg, actorId);
    emitter?.toConversation(convOid.toString(), 'message:updated', dto);
    return dto;
  }

  async function reportVaultCaptureAttempt(
    actorId: string,
    conversationId: string,
    messageId: string,
    reason: VaultCaptureAlertDTO['reason'],
  ): Promise<MessageDTO> {
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const msgOid = parseObjectId(messageId, 'message ID');
    const actorOid = parseObjectId(actorId, 'user ID');
    const msg = await Message.findOne({ _id: msgOid, conversationId: convOid }).exec();
    if (!msg || !msg.vault || msg.deletedAt) {
      throw new HttpError(404, 'NOT_FOUND', 'Zero-Leak Vault file not found');
    }
    const viewer = await User.findById(actorOid, { name: 1 }).lean();
    const viewerName = (viewer?.name || 'Viewer').trim();
    const isSender = msg.senderId?.toString() === actorId;

    const alerts = [
      ...(msg.vault.captureAlerts ?? []).slice(-19),
      { userId: actorId, userName: viewerName, reason, at: new Date() },
    ];
    msg.vault.captureAlerts = alerts;

    let keyToDelete: string | undefined;
    if (!isSender && msg.vault.lockOnCapture && !msg.vault.revokedAt) {
      msg.vault.revokedAt = new Date();
      msg.vault.revokedReason = 'capture_locked';
      keyToDelete = msg.attachment?.key;
    }
    msg.markModified('vault');
    await msg.save();
    recordSecurityAudit({ actorId, targetId: msg._id.toString(), action: 'vault_capture_alert', outcome: 'blocked', meta: { reason, locked: Boolean(keyToDelete) } });
    if (keyToDelete && storage) {
      await storage.deleteKeys([keyToDelete]).catch(() => undefined);
    }

    const dto = await hydrateMessage(msg, actorId);
    emitter?.toConversation(convOid.toString(), 'message:updated', dto);

    if (!isSender && msg.senderId && pushService?.enabled) {
      void pushService
        .notifyUser(msg.senderId.toString(), {
          title: 'Zero-Leak Vault Alert',
          body: `${viewerName} triggered a capture alert (${reason.replace('_', ' ')}).${msg.vault.lockOnCapture ? ' File auto-locked.' : ''}`,
          url: `/chat/${convOid.toString()}`,
          tag: `vault-${msg._id.toString()}`,
          urgency: 'high',
          ttl: 600,
        })
        .catch(() => undefined);
    }
    return dto;
  }

  async function createReminder(
    actorId: string,
    conversationId: string,
    messageId: string,
    input: { remindAt: string; note?: string },
  ): Promise<MessageReminderDTO> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const msgOid = parseObjectId(messageId, 'message ID');

    const remindAt = new Date(input.remindAt);
    if (Number.isNaN(remindAt.getTime()) || remindAt.getTime() <= Date.now() + 5_000) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Reminder time must be in the future');
    }
    const maxFutureMs = 90 * 24 * 60 * 60 * 1000;
    if (remindAt.getTime() > Date.now() + maxFutureMs) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Cannot set a reminder more than 90 days ahead');
    }

    const msg = await Message.findOne({ _id: msgOid, conversationId: convOid }).lean();
    if (!msg) throw new HttpError(404, 'NOT_FOUND', 'Message not found');

    const isUnrevealedForActor =
      Boolean(msg.ephemeral) && !msg.ephemeral?.expiresAt && msg.senderId?.toString() !== actorId;
    const preview = isUnrevealedForActor
      ? 'Whisper message'
      : msg.viewOnce
        ? msg.type === 'video'
          ? 'View-once video'
          : msg.type === 'audio'
            ? 'View-once voice note'
            : 'View-once photo'
        : (msg.deletedAt
            ? 'Message'
            : msg.text || msg.attachment?.name || msg.checklist?.title || msg.poll?.question || msg.type
          ).slice(0, 140);

    const doc = await MessageReminder.create({
      userId: actorOid,
      conversationId: convOid,
      messageId: msgOid,
      messagePreview: preview,
      note: (input.note ?? '').trim().slice(0, 160),
      remindAt,
      status: 'pending',
    });
    return doc.toDTO();
  }

  async function listReminders(actorId: string): Promise<MessageReminderDTO[]> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const docs = await MessageReminder.find({ userId: actorOid, status: 'pending' })
      .sort({ remindAt: 1 })
      .limit(50)
      .exec();
    return docs.map((d) => d.toDTO());
  }

  async function cancelReminder(actorId: string, reminderId: string): Promise<void> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const remOid = parseObjectId(reminderId, 'reminder ID');
    const res = await MessageReminder.updateOne(
      { _id: remOid, userId: actorOid, status: 'pending' },
      { $set: { status: 'cancelled' } },
    ).exec();
    if (res.matchedCount === 0) {
      throw new HttpError(404, 'NOT_FOUND', 'Reminder not found');
    }
  }

  async function processDueReminders(now: Date = new Date()): Promise<number> {
    let fired = 0;
    for (let i = 0; i < 30; i += 1) {
      const due = await MessageReminder.findOneAndUpdate(
        { status: 'pending', remindAt: { $lte: now } },
        { $set: { status: 'sent' } },
        { sort: { remindAt: 1 }, new: true },
      ).exec();
      if (!due) break;

      const dto = due.toDTO();
      const uid = due.userId.toString();
      emitter?.toUser(uid, 'reminder:due', dto);
      if (pushService?.enabled) {
        await pushService
          .notifyUser(uid, {
            title: 'allgood? Reminder',
            body: dto.note || dto.messagePreview || 'You asked to be reminded about a message',
            url: `/chat/${dto.conversationId}`,
            tag: `rem-${dto.id}`,
            urgency: 'high',
            ttl: 3600,
          })
          .catch(() => undefined);
      }
      fired += 1;
    }
    return fired;
  }

  async function toggleReaction(
    actorId: string,
    conversationId: string,
    messageId: string,
    emoji: string,
  ): Promise<MessageDTO> {
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const msgOid = parseObjectId(messageId, 'message ID');
    const actorOid = parseObjectId(actorId, 'user ID');
    const actorHex = actorOid.toString();

    const msg = await Message.findOne({ _id: msgOid, conversationId: convOid });
    if (!msg) throw new HttpError(404, 'NOT_FOUND', 'Message not found');
    if (msg.deletedAt || msg.type === 'system') {
      throw new HttpError(400, 'BAD_REQUEST', 'Cannot react to this message');
    }
    if (msg.ephemeral && !msg.ephemeral.expiresAt) {
      throw new HttpError(400, 'BAD_REQUEST', 'Cannot react to an unrevealed whisper message');
    }

    const reactions = msg.reactions ?? [];
    const existingIdx = reactions.findIndex((r) => r.emoji === emoji);
    if (existingIdx !== -1) {
      const group = reactions[existingIdx]!;
      const userIdx = group.userIds.findIndex((id) => id.toString() === actorHex);
      if (userIdx !== -1) {
        group.userIds.splice(userIdx, 1);
        if (group.userIds.length === 0) {
          reactions.splice(existingIdx, 1);
        }
      } else {
        group.userIds.push(actorOid);
      }
    } else {
      if (reactions.length >= MAX_REACTIONS_PER_MESSAGE) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Too many reactions on this message');
      }
      reactions.push({ emoji, userIds: [actorOid] });
    }

    msg.reactions = reactions;
    msg.markModified('reactions');
    await msg.save();
    return hydrateMessage(msg);
  }

  async function votePoll(
    actorId: string,
    conversationId: string,
    messageId: string,
    optionId: string,
  ): Promise<MessageDTO> {
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const msgOid = parseObjectId(messageId, 'message ID');
    const actorOid = parseObjectId(actorId, 'user ID');
    const actorHex = actorOid.toString();

    const msg = await Message.findOne({ _id: msgOid, conversationId: convOid });
    if (!msg || msg.type !== 'poll' || !msg.poll || msg.deletedAt) {
      throw new HttpError(404, 'NOT_FOUND', 'Poll not found');
    }

    const target = msg.poll.options.find((opt) => opt.id === optionId);
    if (!target) {
      throw new HttpError(404, 'NOT_FOUND', 'Poll option not found');
    }

    const alreadyVoted = target.voterIds.some((id) => id.toString() === actorHex);
    if (!msg.poll.allowMultiple) {
      for (const opt of msg.poll.options) {
        opt.voterIds = opt.voterIds.filter((id) => id.toString() !== actorHex);
      }
    }
    if (!alreadyVoted) {
      target.voterIds.push(actorOid);
    } else if (msg.poll.allowMultiple) {
      target.voterIds = target.voterIds.filter((id) => id.toString() !== actorHex);
    }

    msg.markModified('poll');
    await msg.save();
    return hydrateMessage(msg);
  }

  async function rsvpEvent(
    actorId: string,
    conversationId: string,
    messageId: string,
    status: 'going' | 'maybe' | 'declined',
    withGuest?: boolean,
  ): Promise<MessageDTO> {
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const msgOid = parseObjectId(messageId, 'message ID');
    const actorHex = parseObjectId(actorId, 'user ID').toString();

    const msg = await Message.findOne({ _id: msgOid, conversationId: convOid });
    if (!msg || msg.type !== 'event' || !msg.event || msg.deletedAt) {
      throw new HttpError(404, 'NOT_FOUND', 'Event not found');
    }

    const rsvps = {
      going: (msg.event.rsvps?.going ?? []).filter((id) => id !== actorHex),
      maybe: (msg.event.rsvps?.maybe ?? []).filter((id) => id !== actorHex),
      declined: (msg.event.rsvps?.declined ?? []).filter((id) => id !== actorHex),
      plusOnes: (msg.event.rsvps?.plusOnes ?? []).filter((id) => id !== actorHex),
    };
    rsvps[status].push(actorHex);
    if (status === 'going' && msg.event.allowGuests && withGuest) {
      rsvps.plusOnes.push(actorHex);
    }
    msg.event.rsvps = rsvps;
    msg.markModified('event');
    await msg.save();
    const dto = await hydrateMessage(msg);
    emitter?.toConversation(convOid.toString(), 'message:updated', dto);
    return dto;
  }

  async function updateLiveLocation(
    actorId: string,
    conversationId: string,
    messageId: string,
    coords: { latitude: number; longitude: number },
  ): Promise<MessageDTO> {
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const msgOid = parseObjectId(messageId, 'message ID');
    const actorHex = parseObjectId(actorId, 'user ID').toString();

    const msg = await Message.findOne({ _id: msgOid, conversationId: convOid });
    if (!msg || msg.type !== 'location' || !msg.location || msg.deletedAt) {
      throw new HttpError(404, 'NOT_FOUND', 'Location message not found');
    }
    if (!msg.senderId || msg.senderId.toString() !== actorHex) {
      throw new HttpError(403, 'FORBIDDEN', 'Only the sender can update live location');
    }
    if (!msg.location.liveUntil || new Date(msg.location.liveUntil).getTime() <= Date.now()) {
      throw new HttpError(400, 'LIVE_LOCATION_EXPIRED', 'Live location sharing has ended');
    }
    msg.location.latitude = coords.latitude;
    msg.location.longitude = coords.longitude;
    msg.location.updatedAt = new Date().toISOString();
    msg.markModified('location');
    await msg.save();
    const dto = await hydrateMessage(msg);
    emitter?.toConversation(convOid.toString(), 'message:updated', dto);
    return dto;
  }

  async function revealEphemeral(
    actorId: string,
    conversationId: string,
    messageId: string,
  ): Promise<MessageDTO> {
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const msgOid = parseObjectId(messageId, 'message ID');
    const actorOid = parseObjectId(actorId, 'user ID');

    const msg = await Message.findOne({ _id: msgOid, conversationId: convOid });
    if (!msg || !msg.ephemeral || msg.deletedAt) {
      throw new HttpError(404, 'NOT_FOUND', 'Whisper message not found');
    }
    if (msg.ephemeral.expiresAt && msg.ephemeral.expiresAt.getTime() <= Date.now()) {
      throw new HttpError(410, 'MESSAGE_EXPIRED', 'This whisper message has already burned');
    }

    if (msg.ephemeral.expiresAt || msg.senderId?.toString() === actorOid.toString()) {
      const dto = await hydrateMessage(msg, actorId);
      return Object.assign(dto, { newlyRevealed: false });
    }

    const expiresAt = new Date(Date.now() + msg.ephemeral.ttlSeconds * 1000);
    const updated = await Message.findOneAndUpdate(
      { _id: msgOid, conversationId: convOid, 'ephemeral.expiresAt': null },
      { $set: { 'ephemeral.expiresAt': expiresAt } },
      { new: true },
    );
    const finalDoc = updated ?? msg;
    await syncLastMessageIfMatching(finalDoc);
    const dto = await hydrateMessage(finalDoc, actorId);
    return Object.assign(dto, { newlyRevealed: Boolean(updated) });
  }

  async function burnExpiredEphemerals(now: Date = new Date()): Promise<number> {
    const expired = await Message.find({ 'ephemeral.expiresAt': { $lte: now } }).exec();
    if (expired.length === 0) return 0;

    const keys = expired.filter((m) => m.attachment?.key).map((m) => m.attachment!.key);
    if (keys.length > 0 && storage) {
      await storage.deleteKeys(keys).catch(() => undefined);
    }

    const expiredIds = expired.map((m) => m._id);
    const affectedConvIds = Array.from(new Set(expired.map((m) => m.conversationId.toString())));
    await Message.deleteMany({ _id: { $in: expiredIds } }).exec();

    for (const msg of expired) {
      emitter?.toConversation(msg.conversationId.toString(), 'message:burned', {
        conversationId: msg.conversationId.toString(),
        messageId: msg._id.toString(),
      });
    }

    if (expiredIds.length > 0) {
      await User.updateMany(
        { starredMessageIds: { $in: expiredIds } },
        { $pull: { starredMessageIds: { $in: expiredIds } } },
      ).exec();
    }

    for (const convId of affectedConvIds) {
      const latest = await Message.findOne({ conversationId: convId }).sort({ _id: -1 }).exec();
      await Promise.all([
        Conversation.updateOne(
          { _id: convId, 'lastMessage.id': { $in: expiredIds } },
          { $set: { lastMessage: latest ? buildLastMessageSnapshot(latest) : null } },
          { timestamps: false },
        ).exec(),
        Conversation.updateOne(
          { _id: convId, pinnedMessageId: { $in: expiredIds } },
          { $set: { pinnedMessageId: null } },
          { timestamps: false },
        ).exec(),
      ]);
    }

    return expired.length;
  }

  async function setStarred(
    actorId: string,
    conversationId: string,
    messageId: string,
    starred: boolean,
  ): Promise<void> {
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const msgOid = parseObjectId(messageId, 'message ID');
    const actorOid = parseObjectId(actorId, 'user ID');

    const exists = await Message.exists({ _id: msgOid, conversationId: convOid });
    if (!exists) throw new HttpError(404, 'NOT_FOUND', 'Message not found');

    if (starred) {
      await User.updateOne({ _id: actorOid }, { $addToSet: { starredMessageIds: msgOid } }).exec();
    } else {
      await User.updateOne({ _id: actorOid }, { $pull: { starredMessageIds: msgOid } }).exec();
    }
  }

  async function listStarred(actorId: string): Promise<MessageDTO[]> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const user = await User.findById(actorOid, { starredMessageIds: 1 }).lean();
    const starredIds = user?.starredMessageIds ?? [];
    if (starredIds.length === 0) return [];

    const memberConvs = await Conversation.find({ 'members.userId': actorOid }, { _id: 1 }).lean();
    const convIds = memberConvs.map((c) => c._id);
    if (convIds.length === 0) return [];

    const docs = await Message.find({
      _id: { $in: starredIds },
      conversationId: { $in: convIds },
      deletedAt: null,
    })
      .sort({ _id: -1 })
      .limit(100)
      .exec();

    return hydrateMessages(docs, actorHexSafe(actorOid));
  }

  function actorHexSafe(id: Types.ObjectId): string {
    return id.toString();
  }

  async function createScheduled(
    actorId: string,
    conversationId: string,
    input: { text: string; scheduledFor: string; silent?: boolean },
  ): Promise<ScheduledMessageDTO> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const sendAt = new Date(input.scheduledFor);
    if (Number.isNaN(sendAt.getTime()) || sendAt.getTime() <= Date.now() + 5_000) {
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        'Scheduled time must be at least a few seconds in the future',
      );
    }
    const maxFutureMs = 30 * 24 * 60 * 60 * 1000;
    if (sendAt.getTime() > Date.now() + maxFutureMs) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Cannot schedule more than 30 days ahead');
    }

    const convMeta = await Conversation.findById(convOid, {
      type: 1,
      members: 1,
      onlyAdminsCanPost: 1,
      isSecretChat: 1,
    }).lean();
    if (!convMeta) throw new HttpError(404, 'NOT_FOUND', 'Conversation not found');
    if (convMeta.isSecretChat) {
      throw new HttpError(400, 'BAD_REQUEST', 'Scheduled messages are not supported in Secret Chats');
    }
    if (convMeta.onlyAdminsCanPost) {
      const m = convMeta.members.find((x) => x.userId.toString() === actorId);
      if (!m || m.role !== 'admin') {
        throw new HttpError(403, 'ADMINS_ONLY', 'Only group admins can schedule messages here');
      }
    }
    if (convMeta.type === 'direct') {
      const other = convMeta.members.find((x) => x.userId.toString() !== actorId);
      if (other && (await areUsersBlocked(actorId, other.userId.toString()))) {
        throw new HttpError(403, 'BLOCKED', 'Cannot schedule a message while blocked');
      }
    }

    const doc = await ScheduledMessage.create({
      conversationId: convOid,
      senderId: actorOid,
      text: input.text,
      silent: Boolean(input.silent),
      scheduledFor: sendAt,
      status: 'pending',
    });
    return doc.toDTO();
  }

  async function listScheduled(actorId: string, conversationId: string): Promise<ScheduledMessageDTO[]> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const docs = await ScheduledMessage.find({
      conversationId: convOid,
      senderId: actorOid,
      status: 'pending',
    })
      .sort({ scheduledFor: 1 })
      .exec();
    return docs.map((d) => d.toDTO());
  }

  async function cancelScheduled(
    actorId: string,
    conversationId: string,
    scheduledId: string,
  ): Promise<void> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const convOid = parseObjectId(conversationId, 'conversation ID');
    const schedOid = parseObjectId(scheduledId, 'scheduled message ID');

    const res = await ScheduledMessage.updateOne(
      { _id: schedOid, conversationId: convOid, senderId: actorOid, status: 'pending' },
      { $set: { status: 'cancelled' } },
    ).exec();
    if (res.matchedCount === 0) {
      throw new HttpError(404, 'NOT_FOUND', 'Scheduled message not found');
    }
  }

  async function processDueScheduled(now: Date = new Date()): Promise<number> {
    let sent = 0;
    for (let i = 0; i < 20; i += 1) {
      const due = await ScheduledMessage.findOneAndUpdate(
        { status: 'pending', scheduledFor: { $lte: now } },
        { $set: { status: 'sent' } },
        { sort: { scheduledFor: 1 }, new: true },
      ).exec();
      if (!due) break;

      const convDoc = await Conversation.findOne(
        { _id: due.conversationId, 'members.userId': due.senderId },
        { type: 1, members: 1, isEphemeralRoom: 1, expiresAt: 1, isSecretChat: 1, onlyAdminsCanPost: 1 },
      ).lean();
      if (!convDoc || convDoc.isSecretChat) continue;
      if (convDoc.isEphemeralRoom && convDoc.expiresAt && convDoc.expiresAt.getTime() <= now.getTime()) {
        continue;
      }
      if (convDoc.onlyAdminsCanPost) {
        const mem = convDoc.members.find((m) => m.userId.toString() === due.senderId.toString());
        if (!mem || mem.role !== 'admin') continue;
      }
      if (convDoc.type === 'direct') {
        const other = convDoc.members.find((m) => m.userId.toString() !== due.senderId.toString());
        if (other && (await areUsersBlocked(due.senderId.toString(), other.userId.toString()))) {
          continue;
        }
      }

      try {
        const { message, created } = await create({
          conversationId: due.conversationId.toString(),
          senderId: due.senderId.toString(),
          clientId: crypto.randomUUID(),
          text: due.text,
          type: 'text',
          silent: due.silent,
        });
        if (created) {
          emitter?.toConversation(due.conversationId.toString(), 'message:new', message);
          sent += 1;
        }
      } catch {
        // Keep processing remaining scheduled messages if one fails.
      }
    }
    return sent;
  }

  async function forwardMessage(
    actorId: string,
    sourceConversationId: string,
    messageId: string,
    targetConversationIds: string[],
  ): Promise<MessageDTO[]> {
    const actorOid = parseObjectId(actorId, 'user ID');
    const sourceConvOid = parseObjectId(sourceConversationId, 'conversation ID');
    const msgOid = parseObjectId(messageId, 'message ID');

    const source = await Message.findOne({
      _id: msgOid,
      conversationId: sourceConvOid,
      deletedFor: { $ne: actorOid },
    }).lean();
    if (!source) {
      throw new HttpError(404, 'NOT_FOUND', 'Message not found');
    }
    if (source.deletedAt) {
      throw new HttpError(400, 'BAD_REQUEST', 'Deleted messages cannot be forwarded');
    }
    if (source.viewOnce) {
      throw new HttpError(400, 'BAD_REQUEST', 'View-once media cannot be forwarded');
    }
    if (source.vault) {
      throw new HttpError(400, 'BAD_REQUEST', 'Zero-Leak Vault files cannot be forwarded');
    }
    if (source.ephemeral) {
      throw new HttpError(400, 'BAD_REQUEST', 'Whisper messages cannot be forwarded');
    }
    if (source.encryptedPayload) {
      throw new HttpError(400, 'BAD_REQUEST', 'Encrypted secret chat messages cannot be forwarded');
    }
    if (source.type === 'system' || source.type === 'call') {
      throw new HttpError(400, 'BAD_REQUEST', 'System and call entries cannot be forwarded');
    }

    const uniqueTargetIds = Array.from(
      new Set(targetConversationIds.map((id) => parseObjectId(id, 'target conversation ID').toString())),
    ).slice(0, 5);

    const results: MessageDTO[] = [];
    for (const targetId of uniqueTargetIds) {
      const targetConv = await Conversation.findOne({
        _id: parseObjectId(targetId, 'target conversation ID'),
        'members.userId': actorOid,
      }).lean();
      if (!targetConv) {
        throw new HttpError(403, 'FORBIDDEN', 'You are not a member of a target conversation');
      }
      if (
        targetConv.isEphemeralRoom &&
        targetConv.expiresAt &&
        targetConv.expiresAt.getTime() <= Date.now()
      ) {
        throw new HttpError(410, 'ROOM_EXPIRED', 'Target allgood? Room has expired');
      }
      if (targetConv.onlyAdminsCanPost) {
        const mem = targetConv.members.find((m) => m.userId.toString() === actorOid.toString());
        if (!mem || mem.role !== 'admin') {
          throw new HttpError(403, 'ADMINS_ONLY', 'Only group admins can post in this group');
        }
      }
      if (targetConv.type === 'direct') {
        const other = targetConv.members.find((m) => m.userId.toString() !== actorOid.toString());
        if (other && (await areUsersBlocked(actorOid.toString(), other.userId.toString()))) {
          throw new HttpError(403, 'BLOCKED', 'Cannot forward message to a blocked conversation');
        }
      }

      const { message, created } = await create({
        conversationId: targetId,
        senderId: actorOid.toString(),
        clientId: crypto.randomUUID(),
        type: source.type,
        text: source.text,
        attachment: source.attachment
          ? {
              key: source.attachment.key,
              name: source.attachment.name,
              size: source.attachment.size,
              mime: source.attachment.mime,
              durationSec: source.attachment.durationSec,
            }
          : undefined,
        poll: source.poll
          ? {
              question: source.poll.question,
              options: source.poll.options.map((o) => o.text),
              allowMultiple: Boolean(source.poll.allowMultiple),
            }
          : undefined,
        checklist: source.checklist
          ? {
              title: source.checklist.title,
              items: source.checklist.items.map((it) => it.text),
            }
          : undefined,
        location: source.location
          ? {
              latitude: source.location.latitude,
              longitude: source.location.longitude,
              label: source.location.label ?? undefined,
            }
          : undefined,
        event: source.event
          ? {
              title: source.event.title,
              startsAt: source.event.startsAt,
              location: source.event.location ?? undefined,
              description: source.event.description ?? undefined,
            }
          : undefined,
        contactCard: source.contactCard ?? undefined,
        sticker: source.sticker ?? undefined,
        forwarded: true,
        skipOwnerCheck: true,
      });
      if (created) {
        emitter?.toConversation(targetId, 'message:new', message);
      }
      results.push(message);
    }

    return results;
  }

  return {
    create,
    addSystemMessage,
    listMessages,
    searchMessages,
    searchAllConversations,
    listConversationMedia,
    hydrateMessage,
    hydrateMessages,
    editMessage,
    deleteMessage,
    deleteMessageForMe,
    updateChecklist,
    openViewOnce,
    openVaultMedia,
    revokeVaultMedia,
    reportVaultCaptureAttempt,
    createReminder,
    listReminders,
    cancelReminder,
    processDueReminders,
    toggleReaction,
    votePoll,
    rsvpEvent,
    updateLiveLocation,
    revealEphemeral,
    forwardMessage,
    burnExpiredEphemerals,
    setStarred,
    listStarred,
    createScheduled,
    listScheduled,
    cancelScheduled,
    processDueScheduled,
  };
}
