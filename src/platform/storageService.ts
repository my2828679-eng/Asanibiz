/**
 * Dual-Compatible R2 Storage & Document Validation Service
 * Shared by Cloudflare Worker (DOCUMENTS_BUCKET) and Express Preview (LocalR2CompatibleStorage).
 * Enforces strict MIME allowlist, magic-byte inspection, size limits, and business-prefix isolation.
 */

import type { PlatformDatabase, PlatformObjectStorage, StoredObjectMetadata } from './contracts.ts';
import { sha256Hex } from './authCrypto.ts';

export type AttachmentSourceChannel =
  | 'paperclip_gallery'
  | 'paperclip_camera'
  | 'paperclip_pdf'
  | 'paperclip_document'
  | 'receipt_scanner'
  | 'logo'
  | 'product_photo'
  | 'backup';

export type AttachmentDocType =
  | 'purchase_bill'
  | 'sale_receipt'
  | 'stock_list'
  | 'ledger_document'
  | 'expense_bill'
  | 'logo'
  | 'product_photo'
  | 'backup'
  | 'unknown';

export const ALLOWED_UPLOAD_MIMES: Record<string, { ext: string; maxBytes: number }> = {
  'image/jpeg': { ext: 'jpg', maxBytes: 10 * 1024 * 1024 },
  'image/jpg': { ext: 'jpg', maxBytes: 10 * 1024 * 1024 },
  'image/png': { ext: 'png', maxBytes: 10 * 1024 * 1024 },
  'image/webp': { ext: 'webp', maxBytes: 10 * 1024 * 1024 },
  'application/pdf': { ext: 'pdf', maxBytes: 12 * 1024 * 1024 },
  'text/plain': { ext: 'txt', maxBytes: 2 * 1024 * 1024 },
  'text/csv': { ext: 'csv', maxBytes: 5 * 1024 * 1024 },
  'application/json': { ext: 'json', maxBytes: 15 * 1024 * 1024 },
};

export function normalizeMimeType(raw: string): string {
  const clean = (raw || '').split(';')[0].trim().toLowerCase();
  if (clean === 'image/jpg') return 'image/jpeg';
  return clean;
}

export function sanitizeFilename(raw: string): string {
  const base = (raw || 'document')
    .replace(/[/\\]/g, '_')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 96);
  return base || 'document';
}

export function decodeBase64OrDataUrl(input: string, fallbackMime: string = 'application/octet-stream'): {
  bytes: Uint8Array;
  mimeType: string;
} {
  let mimeType = fallbackMime;
  let b64 = (input || '').trim();
  const dataUrlMatch = /^data:([^;,]+)(?:;charset=[^;,]+)?(?:;base64)?,(.*)$/is.exec(b64);
  if (dataUrlMatch) {
    mimeType = normalizeMimeType(dataUrlMatch[1]) || fallbackMime;
    const body = dataUrlMatch[2];
    if (!/;base64,/i.test(input.slice(0, 80))) {
      const text = decodeURIComponent(body);
      return { bytes: new TextEncoder().encode(text), mimeType };
    }
    b64 = body;
  }

  const binary = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return { bytes, mimeType: normalizeMimeType(mimeType) };
}

/**
 * Validate binary magic bytes for images and PDFs to prevent spoofed Content-Type uploads.
 */
export function validateMagicBytes(bytes: Uint8Array, mimeType: string): boolean {
  if (bytes.byteLength === 0) return false;
  if (mimeType === 'image/jpeg') {
    return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mimeType === 'image/png') {
    return (
      bytes.byteLength >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    );
  }
  if (mimeType === 'image/webp') {
    return (
      bytes.byteLength >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  if (mimeType === 'application/pdf') {
    // Allow leading whitespace before %PDF-
    const head = new TextDecoder().decode(bytes.slice(0, 32)).trimStart();
    return head.startsWith('%PDF-');
  }
  if (mimeType === 'application/json') {
    const head = new TextDecoder().decode(bytes.slice(0, 64)).trimStart();
    return head.startsWith('{') || head.startsWith('[');
  }
  if (mimeType === 'text/plain' || mimeType === 'text/csv') {
    // Reject obvious binary NUL bytes
    const sample = bytes.slice(0, Math.min(512, bytes.byteLength));
    for (let i = 0; i < sample.length; i++) {
      if (sample[i] === 0) return false;
    }
    return true;
  }
  return false;
}

export function assertValidStorageKeyForBusiness(key: string, businessId: string): string {
  const cleanKey = (key || '').replace(/^\/+/, '').replace(/\\/g, '/');
  if (!cleanKey || cleanKey.includes('..') || cleanKey.includes('\0')) {
    throw Object.assign(new Error('Invalid storage key'), { statusCode: 400 });
  }
  if (!cleanKey.startsWith(`${businessId}/`)) {
    throw Object.assign(new Error('Forbidden: object belongs to another business'), { statusCode: 403 });
  }
  return cleanKey;
}

function genStorageId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export interface StoredAttachmentResult {
  attachmentId: string;
  key: string;
  url: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  originalFilename: string;
  metadata: StoredObjectMetadata;
}

export async function storeBusinessAttachment(
  db: PlatformDatabase,
  storage: PlatformObjectStorage,
  params: {
    businessId: string;
    folder: 'documents' | 'receipts' | 'logos' | 'products' | 'backups';
    filename: string;
    mimeType: string;
    bytes: Uint8Array;
    sourceChannel: AttachmentSourceChannel;
    documentType?: AttachmentDocType;
    createdBy?: string;
  }
): Promise<StoredAttachmentResult> {
  const mime = normalizeMimeType(params.mimeType);
  const spec = ALLOWED_UPLOAD_MIMES[mime];
  if (!spec) {
    throw Object.assign(
      new Error(`Unsupported file type "${mime}". Allowed: JPG, PNG, WebP, PDF, CSV, TXT, JSON.`),
      { statusCode: 400 }
    );
  }

  const maxLimit =
    params.folder === 'logos' || params.folder === 'products'
      ? Math.min(spec.maxBytes, 3 * 1024 * 1024)
      : spec.maxBytes;

  if (params.bytes.byteLength <= 0 || params.bytes.byteLength > maxLimit) {
    throw Object.assign(
      new Error(`File size must be between 1 byte and ${Math.round(maxLimit / (1024 * 1024))} MB`),
      { statusCode: 413 }
    );
  }

  if (!validateMagicBytes(params.bytes, mime)) {
    throw Object.assign(
      new Error(`File content does not match declared type (${mime}). Upload rejected.`),
      { statusCode: 400 }
    );
  }

  const safeName = sanitizeFilename(params.filename);
  const attachmentId = genStorageId('att');
  const key = `${params.businessId}/${params.folder}/${Date.now()}_${attachmentId}.${spec.ext}`;
  const sha256 = await sha256Hex(params.bytes);
  const now = new Date().toISOString();

  const metadata = await storage.put(key, params.bytes, {
    contentType: mime,
    sha256,
    customMetadata: {
      businessId: params.businessId,
      originalFilename: safeName,
      sourceChannel: params.sourceChannel,
      attachmentId,
    },
  });

  await db.execute(
    `INSERT INTO document_attachments (
      id, business_id, r2_key, original_filename, mime_type, file_size_bytes,
      sha256_hash, source_channel, document_type, status, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploaded', ?, ?, ?)`,
    [
      attachmentId,
      params.businessId,
      key,
      safeName,
      mime,
      params.bytes.byteLength,
      sha256,
      params.sourceChannel,
      params.documentType || 'unknown',
      params.createdBy || 'Owner',
      now,
      now,
    ]
  );

  return {
    attachmentId,
    key,
    url: `/api/storage/file?key=${encodeURIComponent(key)}`,
    sha256,
    sizeBytes: params.bytes.byteLength,
    mimeType: mime,
    originalFilename: safeName,
    metadata,
  };
}
