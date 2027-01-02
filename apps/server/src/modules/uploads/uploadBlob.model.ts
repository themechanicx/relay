import mongoose, { Schema, type HydratedDocument, type Model } from 'mongoose';

export interface IUploadBlob {
  key: string;
  mime: string;
  size: number;
  data: Buffer;
  ownerId: string;
  fileName: string;
  referencedAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
}

export type UploadBlobModel = Model<IUploadBlob>;
export type UploadBlobDocument = HydratedDocument<IUploadBlob>;

const uploadBlobSchema = new Schema<IUploadBlob, UploadBlobModel>(
  {
    key: {
      type: String,
      required: true,
      unique: true,
    },
    mime: {
      type: String,
      required: true,
    },
    size: {
      type: Number,
      required: true,
    },
    data: {
      type: Buffer,
      required: true,
    },
    ownerId: {
      type: String,
      required: true,
      index: true,
    },
    fileName: {
      type: String,
      required: true,
      default: 'file',
    },
    referencedAt: {
      type: Date,
      default: null,
    },
    expiresAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  },
);

uploadBlobSchema.index({ ownerId: 1, createdAt: -1 });
uploadBlobSchema.index({ referencedAt: 1, expiresAt: 1 });

export const UploadBlob: UploadBlobModel =
  (mongoose.models.UploadBlob as UploadBlobModel | undefined) ??
  mongoose.model<IUploadBlob, UploadBlobModel>('UploadBlob', uploadBlobSchema);
