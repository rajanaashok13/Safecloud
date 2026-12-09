import path from 'node:path';

export const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

const PDF_MAGIC = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

function sanitizeFilename(rawName) {
  const base = path.basename(String(rawName || 'document')).replace(/[\x00-\x1f\x7f]/g, '');
  const trimmed = base.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    return 'document';
  }
  return trimmed.slice(0, 255);
}

function isValidUtf8PlainText(buffer) {
  for (let i = 0; i < buffer.length; i += 1) {
    const byte = buffer[i];
    if (byte === 0x00) {
      return false;
    }
    // Reject ASCII control characters other than \t (0x09), \n (0x0A), \r (0x0D)
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) {
      return false;
    }
    if (byte === 0x7f) {
      return false;
    }
  }

  try {
    utf8FatalDecoder.decode(buffer);
    return true;
  } catch {
    return false;
  }
}

function detectBinaryType(buffer) {
  if (buffer.length >= PDF_MAGIC.length && buffer.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
    return { mimeType: 'application/pdf', extensions: new Set(['.pdf']) };
  }
  if (buffer.length >= PNG_MAGIC.length && buffer.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    return { mimeType: 'image/png', extensions: new Set(['.png']) };
  }
  if (buffer.length >= JPG_MAGIC.length && buffer.subarray(0, JPG_MAGIC.length).equals(JPG_MAGIC)) {
    return { mimeType: 'image/jpeg', extensions: new Set(['.jpg', '.jpeg']) };
  }
  return null;
}

/**
 * Validates uploaded file size, extension, and actual byte content.
 * @param {{ originalname?: string, buffer?: Buffer }} file
 * @returns {{ valid: true, originalName: string, mimeType: string, size: number } | { valid: false, error: string }}
 */
export function validateUploadedFile(file) {
  if (!file || !Buffer.isBuffer(file.buffer)) {
    return { valid: false, error: 'A file is required.' };
  }

  if (file.buffer.length === 0) {
    return { valid: false, error: 'Empty files are not allowed.' };
  }

  if (file.buffer.length > MAX_FILE_SIZE_BYTES) {
    return { valid: false, error: 'File exceeds the 5 MB size limit.' };
  }

  const originalName = sanitizeFilename(file.originalname);
  const ext = path.extname(originalName).toLowerCase();

  const binaryDetected = detectBinaryType(file.buffer);
  if (binaryDetected) {
    if (!binaryDetected.extensions.has(ext)) {
      return {
        valid: false,
        error: 'File extension does not match detected file content.',
      };
    }
    return {
      valid: true,
      originalName,
      mimeType: binaryDetected.mimeType,
      size: file.buffer.length,
    };
  }

  if (ext === '.txt' && isValidUtf8PlainText(file.buffer)) {
    return {
      valid: true,
      originalName,
      mimeType: 'text/plain',
      size: file.buffer.length,
    };
  }

  return {
    valid: false,
    error: 'Unsupported or invalid file content. Allowed types: PDF, PNG, JPG, and TXT.',
  };
}
