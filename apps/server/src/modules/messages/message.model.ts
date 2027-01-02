import type {
  CallKind,
  ContactCardDTO,
  EncryptedPayloadDTO,
  EventDTO,
  InlineButtonDTO,
  LocationDTO,
  MessageDTO,
  MessageRevisionDTO,
  MessageType,
  StickerDTO,
  VaultCaptureAlertDTO,
  VaultDTO,
} from '@chat/shared';
import mongoose, { Schema, type HydratedDocument, type Model, type Types } from 'mongoose';

const MESSAGE_TYPES: MessageType[] = [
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
  'call',
  'system',
];

export interface IMessageAttachment {
  key: string;
  name: string;
  size: number;
  mime: string;
  durationSec?: number;
  isVideoNote?: boolean;
  transcript?: string | null;
}

export interface IMessageReplyTo {
  id: Types.ObjectId;
  senderId: Types.ObjectId | null;
  type: MessageType;
  text: string;
  attachmentName?: string | null;
  deleted?: boolean;
}

export interface IMessageReaction {
  emoji: string;
  userIds: Types.ObjectId[];
}

export interface IMessagePollOption {
  id: string;
  text: string;
  voterIds: Types.ObjectId[];
}

export interface IMessagePoll {
  question: string;
  options: IMessagePollOption[];
  allowMultiple: boolean;
}

export interface IMessageCallInfo {
  callId: string;
  kind: CallKind;
  status: 'completed' | 'missed' | 'declined' | 'canceled';
  durationSec: number;
  participantIds: Types.ObjectId[];
}

export interface IMessageEphemeral {
  ttlSeconds: number;
  expiresAt?: Date | null;
}

export interface IMessageChecklistItem {
  id: string;
  text: string;
  done: boolean;
  doneBy?: Types.ObjectId | null;
}

export interface IMessageVaultCaptureAlert {
  userId: string;
  userName: string;
  reason: VaultCaptureAlertDTO['reason'];
  at: Date;
}

export interface IMessageVault {
  spotlightMode: boolean;
  watermark: boolean;
  maxViews?: number | null;
  expiresAt?: Date | null;
  revokedAt?: Date | null;
  revokedReason?: 'sender_revoked' | 'capture_locked' | null;
  lockOnCapture: boolean;
  viewCount: number;
  captureAlerts: IMessageVaultCaptureAlert[];
}

export interface IMessageChecklist {
  title: string;
  items: IMessageChecklistItem[];
}

export interface IMessage {
  conversationId: Types.ObjectId;
  senderId: Types.ObjectId | null;
  type: MessageType;
  text: string;
  clientId: string;
  deliveredTo: Types.ObjectId[];
  deletedFor?: Types.ObjectId[];
  attachment?: IMessageAttachment | null;
  replyTo?: IMessageReplyTo | null;
  reactions: IMessageReaction[];
  editedAt?: Date | null;
  deletedAt?: Date | null;
  poll?: IMessagePoll | null;
  checklist?: IMessageChecklist | null;
  viewOnce?: boolean;
  viewedBy?: Types.ObjectId[];
  vault?: IMessageVault | null;
  callInfo?: IMessageCallInfo | null;
  ephemeral?: IMessageEphemeral | null;
  silent?: boolean;
  forwarded?: boolean;
  location?: LocationDTO | null;
  contactCard?: ContactCardDTO | null;
  sticker?: StickerDTO | null;
  event?: EventDTO | null;
  sequence?: number;
  revisions?: MessageRevisionDTO[];
  encryptedPayload?: EncryptedPayloadDTO | null;
  inlineButtons?: InlineButtonDTO[][] | null;
  botId?: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface IMessageMethods {
  toDTO(opts?: { attachmentUrl?: string | null; starredByMe?: boolean }): MessageDTO;
}

export type MessageModel = Model<IMessage, object, IMessageMethods>;
export type MessageDocument = HydratedDocument<IMessage, IMessageMethods>;

const messageSchema = new Schema<IMessage, MessageModel, IMessageMethods>(
  {
    conversationId: {
      type: Schema.Types.ObjectId,
      ref: 'Conversation',
      required: true,
    },
    senderId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    type: {
      type: String,
      enum: MESSAGE_TYPES,
      required: true,
    },
    text: {
      type: String,
      default: '',
    },
    clientId: {
      type: String,
      required: true,
    },
    deliveredTo: {
      type: [Schema.Types.ObjectId],
      default: [],
      required: true,
    },
    deletedFor: {
      type: [Schema.Types.ObjectId],
      default: [],
    },
    attachment: {
      type: new Schema<IMessageAttachment>(
        {
          key: { type: String, required: true },
          name: { type: String, required: true },
          size: { type: Number, required: true },
          mime: { type: String, required: true },
          durationSec: { type: Number },
          isVideoNote: { type: Boolean, default: false },
          transcript: { type: String, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    replyTo: {
      type: new Schema<IMessageReplyTo>(
        {
          id: { type: Schema.Types.ObjectId, required: true },
          senderId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
          type: { type: String, enum: MESSAGE_TYPES, required: true },
          text: { type: String, default: '' },
          attachmentName: { type: String, default: null },
          deleted: { type: Boolean, default: false },
        },
        { _id: false },
      ),
      default: null,
    },
    reactions: {
      type: [
        new Schema<IMessageReaction>(
          {
            emoji: { type: String, required: true },
            userIds: { type: [Schema.Types.ObjectId], default: [] },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    editedAt: {
      type: Date,
      default: null,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    poll: {
      type: new Schema<IMessagePoll>(
        {
          question: { type: String, required: true },
          allowMultiple: { type: Boolean, default: false },
          options: {
            type: [
              new Schema<IMessagePollOption>(
                {
                  id: { type: String, required: true },
                  text: { type: String, required: true },
                  voterIds: { type: [Schema.Types.ObjectId], default: [] },
                },
                { _id: false },
              ),
            ],
            default: [],
          },
        },
        { _id: false },
      ),
      default: null,
    },
    checklist: {
      type: new Schema<IMessageChecklist>(
        {
          title: { type: String, required: true },
          items: {
            type: [
              new Schema<IMessageChecklistItem>(
                {
                  id: { type: String, required: true },
                  text: { type: String, required: true },
                  done: { type: Boolean, default: false },
                  doneBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
                },
                { _id: false },
              ),
            ],
            default: [],
          },
        },
        { _id: false },
      ),
      default: null,
    },
    viewOnce: {
      type: Boolean,
      default: false,
    },
    viewedBy: {
      type: [Schema.Types.ObjectId],
      default: [],
    },
    vault: {
      type: new Schema<IMessageVault>(
        {
          spotlightMode: { type: Boolean, default: true },
          watermark: { type: Boolean, default: true },
          maxViews: { type: Number, default: null },
          expiresAt: { type: Date, default: null },
          revokedAt: { type: Date, default: null },
          revokedReason: {
            type: String,
            enum: ['sender_revoked', 'capture_locked'],
            default: null,
          },
          lockOnCapture: { type: Boolean, default: true },
          viewCount: { type: Number, default: 0 },
          captureAlerts: {
            type: [
              new Schema<IMessageVaultCaptureAlert>(
                {
                  userId: { type: String, required: true },
                  userName: { type: String, required: true },
                  reason: {
                    type: String,
                    enum: ['screenshot_key', 'visibility_hidden', 'context_menu', 'copy_attempt'],
                    required: true,
                  },
                  at: { type: Date, required: true, default: () => new Date() },
                },
                { _id: false },
              ),
            ],
            default: [],
          },
        },
        { _id: false },
      ),
      default: null,
    },
    callInfo: {
      type: new Schema<IMessageCallInfo>(
        {
          callId: { type: String, required: true },
          kind: { type: String, enum: ['audio', 'video'], required: true },
          status: { type: String, enum: ['completed', 'missed', 'declined', 'canceled'], required: true },
          durationSec: { type: Number, required: true, default: 0 },
          participantIds: { type: [Schema.Types.ObjectId], default: [] },
        },
        { _id: false },
      ),
      default: null,
    },
    ephemeral: {
      type: new Schema<IMessageEphemeral>(
        {
          ttlSeconds: { type: Number, required: true },
          expiresAt: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    silent: {
      type: Boolean,
      default: false,
    },
    forwarded: {
      type: Boolean,
      default: false,
    },
    location: {
      type: new Schema<LocationDTO>(
        {
          latitude: { type: Number, required: true },
          longitude: { type: Number, required: true },
          label: { type: String, default: null },
          liveUntil: { type: String, default: null },
          updatedAt: { type: String, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    event: {
      type: new Schema<EventDTO>(
        {
          title: { type: String, required: true },
          startsAt: { type: String, required: true },
          endsAt: { type: String, default: null },
          allowGuests: { type: Boolean, default: false },
          location: { type: String, default: null },
          description: { type: String, default: null },
          rsvps: {
            type: new Schema(
              {
                going: { type: [String], default: [] },
                maybe: { type: [String], default: [] },
                declined: { type: [String], default: [] },
                plusOnes: { type: [String], default: [] },
              },
              { _id: false },
            ),
            default: () => ({ going: [], maybe: [], declined: [], plusOnes: [] }),
          },
        },
        { _id: false },
      ),
      default: null,
    },
    sequence: {
      type: Number,
    },
    revisions: {
      type: [
        new Schema<MessageRevisionDTO>(
          {
            text: { type: String, required: true },
            editedAt: { type: String, required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    encryptedPayload: {
      type: Schema.Types.Mixed,
      default: null,
    },
    inlineButtons: {
      type: Schema.Types.Mixed,
      default: null,
    },
    botId: {
      type: Schema.Types.ObjectId,
      default: null,
    },
    contactCard: {
      type: new Schema<ContactCardDTO>(
        {
          userId: { type: String, required: true },
          name: { type: String, required: true },
          email: { type: String, default: null },
          avatarUrl: { type: String, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    sticker: {
      type: new Schema<StickerDTO>(
        {
          packId: { type: String, required: true },
          stickerId: { type: String, required: true },
          emoji: { type: String, required: true },
          label: { type: String, required: true },
        },
        { _id: false },
      ),
      default: null,
    },
  },
  {
    timestamps: true,
  },
);

messageSchema.index({ senderId: 1, clientId: 1 }, { unique: true });
messageSchema.index({ conversationId: 1, _id: -1 });
messageSchema.index(
  { conversationId: 1, sequence: 1 },
  { unique: true, partialFilterExpression: { sequence: { $type: 'number' } } },
);
messageSchema.index({ 'ephemeral.expiresAt': 1 }, { sparse: true });
messageSchema.index(
  { 'attachment.key': 1 },
  { partialFilterExpression: { 'attachment.key': { $type: 'string' } } },
);

messageSchema.method(
  'toDTO',
  function toDTO(
    this: MessageDocument,
    opts?: { attachmentUrl?: string | null; starredByMe?: boolean },
  ): MessageDTO {
    const isDeleted = Boolean(this.deletedAt);
    const dto: MessageDTO = {
      id: this._id.toString(),
      conversationId: this.conversationId.toString(),
      senderId: this.senderId ? this.senderId.toString() : null,
      type: this.type,
      text: isDeleted ? '' : this.text,
      clientId: this.clientId,
      createdAt: this.createdAt.toISOString(),
      deliveredTo: this.deliveredTo.map((id) => id.toString()),
      attachment:
        !isDeleted && this.attachment
          ? {
              key: this.attachment.key,
              url: opts?.attachmentUrl ?? '',
              name: this.attachment.name,
              size: this.attachment.size,
              mime: this.attachment.mime,
              durationSec: this.attachment.durationSec,
              ...(this.attachment.isVideoNote ? { isVideoNote: true } : {}),
              ...(this.attachment.transcript ? { transcript: this.attachment.transcript } : {}),
            }
          : null,
      replyTo: this.replyTo
        ? {
            id: this.replyTo.id.toString(),
            senderId: this.replyTo.senderId ? this.replyTo.senderId.toString() : null,
            type: this.replyTo.type,
            text: this.replyTo.text,
            attachmentName: this.replyTo.attachmentName ?? null,
            deleted: Boolean(this.replyTo.deleted),
          }
        : null,
      reactions: isDeleted
        ? []
        : (this.reactions ?? []).map((r) => ({
            emoji: r.emoji,
            userIds: r.userIds.map((id) => id.toString()),
          })),
      editedAt: this.editedAt ? this.editedAt.toISOString() : null,
      deletedAt: this.deletedAt ? this.deletedAt.toISOString() : null,
      poll:
        !isDeleted && this.poll
          ? {
              question: this.poll.question,
              allowMultiple: Boolean(this.poll.allowMultiple),
              options: this.poll.options.map((opt) => ({
                id: opt.id,
                text: opt.text,
                voterIds: opt.voterIds.map((id) => id.toString()),
              })),
            }
          : null,
      checklist:
        !isDeleted && this.checklist
          ? {
              title: this.checklist.title,
              items: this.checklist.items.map((item) => ({
                id: item.id,
                text: item.text,
                done: Boolean(item.done),
                doneBy: item.doneBy ? item.doneBy.toString() : null,
              })),
            }
          : null,
      ...(this.viewOnce
        ? {
            viewOnce: true,
            viewedBy: (this.viewedBy ?? []).map((id) => id.toString()),
          }
        : {}),
      ...(this.vault
        ? {
            vault: {
              spotlightMode: Boolean(this.vault.spotlightMode),
              watermark: Boolean(this.vault.watermark),
              maxViews: this.vault.maxViews ?? null,
              expiresAt: this.vault.expiresAt ? this.vault.expiresAt.toISOString() : null,
              revokedAt: this.vault.revokedAt ? this.vault.revokedAt.toISOString() : null,
              revokedReason: this.vault.revokedReason ?? null,
              lockOnCapture: Boolean(this.vault.lockOnCapture),
              viewCount: this.vault.viewCount ?? 0,
              captureAlerts: (this.vault.captureAlerts ?? []).map((a) => ({
                userId: a.userId,
                userName: a.userName,
                reason: a.reason,
                at: a.at instanceof Date ? a.at.toISOString() : String(a.at),
              })),
            } satisfies VaultDTO,
          }
        : {}),
      callInfo: this.callInfo
        ? {
            callId: this.callInfo.callId,
            kind: this.callInfo.kind,
            status: this.callInfo.status,
            durationSec: this.callInfo.durationSec,
            participantIds: this.callInfo.participantIds.map((id) => id.toString()),
          }
        : null,
      ephemeral: this.ephemeral
        ? {
            ttlSeconds: this.ephemeral.ttlSeconds,
            expiresAt: this.ephemeral.expiresAt ? this.ephemeral.expiresAt.toISOString() : null,
          }
        : null,
      silent: Boolean(this.silent),
      forwarded: Boolean(this.forwarded),
      location:
        !isDeleted && this.location
          ? {
              latitude: this.location.latitude,
              longitude: this.location.longitude,
              label: this.location.label ?? null,
              liveUntil: this.location.liveUntil ?? null,
              updatedAt: this.location.updatedAt ?? null,
            }
          : null,
      event:
        !isDeleted && this.event
          ? {
              title: this.event.title,
              startsAt: this.event.startsAt,
              endsAt: this.event.endsAt ?? null,
              allowGuests: Boolean(this.event.allowGuests),
              location: this.event.location ?? null,
              description: this.event.description ?? null,
              rsvps: {
                going: [...(this.event.rsvps?.going ?? [])],
                maybe: [...(this.event.rsvps?.maybe ?? [])],
                declined: [...(this.event.rsvps?.declined ?? [])],
                plusOnes: [...(this.event.rsvps?.plusOnes ?? [])],
              },
            }
          : null,
      ...(typeof this.sequence === 'number' ? { sequence: this.sequence } : {}),
      ...(this.revisions && this.revisions.length > 0
        ? {
            revisions: this.revisions.map((r) => ({
              text: r.text,
              editedAt: r.editedAt,
            })),
          }
        : {}),
      ...(this.encryptedPayload ? { encryptedPayload: this.encryptedPayload } : {}),
      ...(this.inlineButtons ? { inlineButtons: this.inlineButtons } : {}),
      ...(this.botId ? { botId: this.botId.toString() } : {}),
      contactCard:
        !isDeleted && this.contactCard
          ? {
              userId: this.contactCard.userId,
              name: this.contactCard.name,
              email: this.contactCard.email ?? null,
              avatarUrl: this.contactCard.avatarUrl ?? null,
            }
          : null,
      sticker:
        !isDeleted && this.sticker
          ? {
              packId: this.sticker.packId,
              stickerId: this.sticker.stickerId,
              emoji: this.sticker.emoji,
              label: this.sticker.label,
            }
          : null,
    };
    if (opts?.starredByMe !== undefined) {
      dto.starredByMe = opts.starredByMe;
    }
    return dto;
  },
);

export const Message: MessageModel =
  (mongoose.models.Message as MessageModel | undefined) ??
  mongoose.model<IMessage, MessageModel>('Message', messageSchema);
