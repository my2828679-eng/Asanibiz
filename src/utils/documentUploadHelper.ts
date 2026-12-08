/**
 * Browser-side document preparation utility for AI Munshi Paperclip OCR and document uploads.
 * Handles mobile camera captures, gallery images (resized/compressed to max 1600px JPEG),
 * digital PDF text pre-extraction, and CSV/TXT document reading.
 */

export type AttachmentSourceChannel =
  | 'paperclip_gallery'
  | 'paperclip_camera'
  | 'paperclip_pdf'
  | 'paperclip_document';

export interface PreparedDocumentAttachment {
  id: string;
  file: File;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  base64Data: string;
  previewDataUrl: string | null;
  extractedText?: string;
  sourceChannel: AttachmentSourceChannel;
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(blob);
  });
}

function readAsText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read text file'));
    reader.readAsText(blob, 'utf-8');
  });
}

function compressImageFile(file: File, maxDim = 1600, quality = 0.84): Promise<{
  blob: Blob;
  dataUrl: string;
  mimeType: string;
}> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const objUrl = URL.createObjectURL(file);
    img.onload = () => {
      try {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width >= height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, width);
        canvas.height = Math.max(1, height);
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          URL.revokeObjectURL(objUrl);
          reject(new Error('Canvas context unavailable'));
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const outMime = 'image/jpeg';
        const dataUrl = canvas.toDataURL(outMime, quality);
        canvas.toBlob(
          (blob) => {
            URL.revokeObjectURL(objUrl);
            if (!blob) {
              reject(new Error('Image compression failed'));
              return;
            }
            resolve({ blob, dataUrl, mimeType: outMime });
          },
          outMime,
          quality
        );
      } catch (err) {
        URL.revokeObjectURL(objUrl);
        reject(err);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      reject(new Error('Unable to load image for preview'));
    };
    img.src = objUrl;
  });
}

function extractPdfTextLiteralsClient(buffer: ArrayBuffer): string {
  try {
    const slice = new Uint8Array(buffer.slice(0, Math.min(buffer.byteLength, 768 * 1024)));
    const raw = new TextDecoder('latin1').decode(slice);
    const chunks: string[] = [];
    const regex = /\(([^()\\]{2,140})\)\s*Tj/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(raw)) !== null && chunks.length < 250) {
      const cleaned = m[1].replace(/[^\x20-\x7E]/g, ' ').trim();
      if (cleaned.length >= 2) chunks.push(cleaned);
    }
    return chunks.join('\n').slice(0, 8000);
  } catch {
    return '';
  }
}

export async function prepareDocumentAttachment(
  file: File,
  sourceChannel: AttachmentSourceChannel
): Promise<PreparedDocumentAttachment> {
  const lowerName = (file.name || '').toLowerCase();
  const rawMime = (file.type || '').toLowerCase();

  const isImage =
    rawMime.startsWith('image/') || /\.(jpg|jpeg|png|webp)$/i.test(lowerName);
  const isPdf = rawMime === 'application/pdf' || lowerName.endsWith('.pdf');
  const isCsv = rawMime === 'text/csv' || lowerName.endsWith('.csv');
  const isTxt = rawMime === 'text/plain' || lowerName.endsWith('.txt');

  if (!isImage && !isPdf && !isCsv && !isTxt) {
    throw new Error(
      `Unsupported file format (${file.type || lowerName}). Supported: JPG, PNG, WebP, PDF, CSV, TXT.`
    );
  }

  if (file.size > 12 * 1024 * 1024) {
    throw new Error('File exceeds maximum allowed size of 12 MB.');
  }

  const id = `att_prep_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  if (isImage) {
    try {
      const compressed = await compressImageFile(file);
      const compressedFile = new File(
        [compressed.blob],
        file.name.replace(/\.[^.]+$/, '.jpg') || 'capture.jpg',
        { type: compressed.mimeType }
      );
      return {
        id,
        file: compressedFile,
        filename: compressedFile.name,
        mimeType: compressed.mimeType,
        sizeBytes: compressedFile.size,
        base64Data: compressed.dataUrl,
        previewDataUrl: compressed.dataUrl,
        sourceChannel,
      };
    } catch {
      const dataUrl = await readAsDataUrl(file);
      return {
        id,
        file,
        filename: file.name,
        mimeType: rawMime || 'image/jpeg',
        sizeBytes: file.size,
        base64Data: dataUrl,
        previewDataUrl: dataUrl,
        sourceChannel,
      };
    }
  }

  if (isPdf) {
    const [dataUrl, arrBuf] = await Promise.all([readAsDataUrl(file), file.arrayBuffer()]);
    const extractedText = extractPdfTextLiteralsClient(arrBuf);
    return {
      id,
      file,
      filename: file.name,
      mimeType: 'application/pdf',
      sizeBytes: file.size,
      base64Data: dataUrl,
      previewDataUrl: null,
      extractedText: extractedText || undefined,
      sourceChannel: 'paperclip_pdf',
    };
  }

  // CSV or TXT
  const [dataUrl, text] = await Promise.all([readAsDataUrl(file), readAsText(file)]);
  const mimeType = isCsv ? 'text/csv' : 'text/plain';
  return {
    id,
    file,
    filename: file.name,
    mimeType,
    sizeBytes: file.size,
    base64Data: dataUrl,
    previewDataUrl: null,
    extractedText: text.slice(0, 12000),
    sourceChannel: 'paperclip_document',
  };
}
