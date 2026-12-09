import { Readable } from 'node:stream';
import mongoose from 'mongoose';

const BUCKET_NAME = 'documents';

function getBucket() {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
    throw new Error('Database connection is not ready for GridFS.');
  }
  return new mongoose.mongo.GridFSBucket(mongoose.connection.db, {
    bucketName: BUCKET_NAME,
  });
}

/**
 * Stores a validated buffer in GridFS and returns its ObjectId.
 * @param {{ buffer: Buffer, filename: string, contentType: string, metadata?: object }} params
 * @returns {Promise<mongoose.Types.ObjectId>}
 */
export function uploadBufferToGridFS({ buffer, filename, contentType, metadata = {} }) {
  const bucket = getBucket();

  return new Promise((resolve, reject) => {
    const uploadStream = bucket.openUploadStream(filename, {
      contentType,
      metadata,
    });

    uploadStream.on('error', reject);
    uploadStream.on('finish', () => {
      resolve(uploadStream.id);
    });

    Readable.from(buffer).pipe(uploadStream);
  });
}

/**
 * Finds a GridFS file record by ObjectId.
 * @param {mongoose.Types.ObjectId} fileId
 */
export async function findGridFSFile(fileId) {
  const bucket = getBucket();
  const files = await bucket.find({ _id: fileId }).limit(1).toArray();
  return files[0] ?? null;
}

/**
 * Opens a GridFS download stream by ObjectId.
 * @param {mongoose.Types.ObjectId} fileId
 */
export function openGridFSDownloadStream(fileId) {
  const bucket = getBucket();
  return bucket.openDownloadStream(fileId);
}

/**
 * Deletes a stored file from GridFS by ObjectId.
 * @param {mongoose.Types.ObjectId} fileId
 */
export async function deleteGridFSFile(fileId) {
  const bucket = getBucket();
  await bucket.delete(fileId);
}
