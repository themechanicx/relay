import type { StoryKind, StoryPrivacy } from '@chat/shared';
import mongoose, { Schema, type HydratedDocument, type Model, type Types } from 'mongoose';

export interface IStoryViewer {
  userId: Types.ObjectId;
  viewedAt: Date;
}

export interface IStoryReaction {
  emoji: string;
  userIds: Types.ObjectId[];
}

export interface IStory {
  authorId: Types.ObjectId;
  channelId?: Types.ObjectId | null;
  kind: StoryKind;
  text: string;
  backgroundGradient: string;
  mediaKey?: string | null;
  mediaMime?: string | null;
  stickerOverlay?: string | null;
  musicLabel?: string | null;
  privacy: StoryPrivacy;
  excludedUserIds: Types.ObjectId[];
  allowedUserIds: Types.ObjectId[];
  mentionedUserIds: Types.ObjectId[];
  albumName?: string | null;
  viewers: IStoryViewer[];
  reactions: IStoryReaction[];
  publishAt: Date;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export type StoryModel = Model<IStory>;
export type StoryDocument = HydratedDocument<IStory>;

const storySchema = new Schema<IStory, StoryModel>(
  {
    authorId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    channelId: { type: Schema.Types.ObjectId, ref: 'Channel', default: null, index: true },
    kind: { type: String, enum: ['text', 'image', 'video', 'audio'], required: true },
    text: { type: String, default: '', maxlength: 500 },
    backgroundGradient: { type: String, default: 'from-emerald-600 to-teal-700' },
    mediaKey: { type: String, default: null },
    mediaMime: { type: String, default: null },
    stickerOverlay: { type: String, default: null },
    musicLabel: { type: String, default: null },
    privacy: {
      type: String,
      enum: ['everyone', 'contacts', 'contacts_except', 'only_share_with', 'close_friends'],
      default: 'contacts',
    },
    excludedUserIds: { type: [Schema.Types.ObjectId], default: [] },
    allowedUserIds: { type: [Schema.Types.ObjectId], default: [] },
    mentionedUserIds: { type: [Schema.Types.ObjectId], default: [] },
    albumName: { type: String, default: null, maxlength: 40 },
    viewers: {
      type: [
        new Schema<IStoryViewer>(
          {
            userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
            viewedAt: { type: Date, required: true, default: () => new Date() },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    reactions: {
      type: [
        new Schema<IStoryReaction>(
          {
            emoji: { type: String, required: true },
            userIds: { type: [Schema.Types.ObjectId], default: [] },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    publishAt: { type: Date, required: true, default: () => new Date(), index: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

storySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 3600 });
storySchema.index({ mediaKey: 1 }, { sparse: true });

export const Story: StoryModel =
  (mongoose.models.Story as StoryModel | undefined) ??
  mongoose.model<IStory, StoryModel>('Story', storySchema);
