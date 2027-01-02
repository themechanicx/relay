import mongoose, { Schema, type HydratedDocument, type Model, type Types } from 'mongoose';

export interface IChannelPostPollOption {
  id: string;
  text: string;
  voterIds: Types.ObjectId[];
}

export interface IChannelPost {
  channelId: Types.ObjectId;
  authorId: Types.ObjectId;
  text: string;
  mediaKey?: string | null;
  mediaMime?: string | null;
  mediaName?: string | null;
  poll?: {
    question: string;
    allowMultiple: boolean;
    options: IChannelPostPollOption[];
  } | null;
  viewerIds: Types.ObjectId[];
  commentCount: number;
  reactions: { emoji: string; userIds: Types.ObjectId[] }[];
  publishAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export type ChannelPostModel = Model<IChannelPost>;
export type ChannelPostDocument = HydratedDocument<IChannelPost>;

const channelPostSchema = new Schema<IChannelPost, ChannelPostModel>(
  {
    channelId: { type: Schema.Types.ObjectId, ref: 'Channel', required: true, index: true },
    authorId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    text: { type: String, default: '', maxlength: 4000 },
    mediaKey: { type: String, default: null },
    mediaMime: { type: String, default: null },
    mediaName: { type: String, default: null },
    poll: {
      type: new Schema(
        {
          question: { type: String, required: true },
          allowMultiple: { type: Boolean, default: false },
          options: {
            type: [
              new Schema(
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
    viewerIds: { type: [Schema.Types.ObjectId], default: [] },
    commentCount: { type: Number, default: 0 },
    reactions: {
      type: [
        new Schema(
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
  },
  { timestamps: true },
);

channelPostSchema.index({ channelId: 1, createdAt: -1 });
channelPostSchema.index({ mediaKey: 1 }, { sparse: true });

export const ChannelPost: ChannelPostModel =
  (mongoose.models.ChannelPost as ChannelPostModel | undefined) ??
  mongoose.model<IChannelPost, ChannelPostModel>('ChannelPost', channelPostSchema);
