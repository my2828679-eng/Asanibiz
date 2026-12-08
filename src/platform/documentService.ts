/**
 * Dual-Compatible AI Munshi Paperclip Document System + Cloud Backup/Restore Service
 * Shared by Cloudflare Workers (D1 + R2 + env.AI) and Express Preview.
 * ZERO Node-only imports; runs cleanly inside Cloudflare Workers V8 isolates.
 */

import type {
  PlatformAIProvider,
  PlatformDatabase,
  PlatformObjectStorage,
} from './contracts.ts';
import { sha256Hex } from './authCrypto.ts';
import {
  type AttachmentDocType,
  type AttachmentSourceChannel,
  decodeBase64OrDataUrl,
  normalizeMimeType,
  storeBusinessAttachment,
} from './storageService.ts';
import {
  adjustStock,
  createCustomer,
  createExpense,
  createProduct,
  createPurchase,
  createSale,
  ensureBusinessExists,
  generateId,
  pkrToPaisa,
  recordKhataTransaction,
} from './workerRepoCore.ts';

export interface ExtractedDocumentItem {
  id: string;
  name: string;
  quantity: number;
  unit: string;
  rate: number;
  total: number;
  matchedProductId?: string | null;
  matchedProductName?: string | null;
  matchedCurrentStock?: number | null;
  matchConfidence: 'exact' | 'fuzzy' | 'new';
  createNewProduct: boolean;
}

export interface DuplicateWarningInfo {
  isDuplicate: boolean;
  reason?: string;
  matchedAttachmentId?: string;
  matchedEntityType?: 'purchase' | 'sale' | 'document_attachment';
  matchedEntityId?: string;
  matchedReference?: string;
}

export interface DocumentReviewPayload {
  attachmentId: string;
  r2Key: string;
  r2Url: string;
  sha256: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  sourceChannel: AttachmentSourceChannel;
  documentType: AttachmentDocType;
  partyType: 'supplier' | 'customer' | 'none';
  partyName: string;
  partyPhone: string;
  matchedPartyId?: string | null;
  matchedPartyName?: string | null;
  matchedPartyBalancePkr?: number | null;
  invoiceNumber: string;
  date: string;
  paymentMethod: 'cash' | 'credit' | 'bank' | 'easypaisa' | 'jazzcash';
  paidAmount: number;
  discount: number;
  tax: number;
  subtotal: number;
  totalAmount: number;
  aiReportedTotal?: number | null;
  hasMathDiscrepancy: boolean;
  notes: string;
  summaryText: string;
  items: ExtractedDocumentItem[];
  duplicateWarning: DuplicateWarningInfo;
  aiModelUsed: string;
  extractionMode: 'workers_ai_vision' | 'workers_ai_text' | 'deterministic_fallback';
  rawTextSnippet?: string;
  rawText?: string;
}

function normalizeTokenText(s: string): string {
  return (s || '')
    .toLowerCase()
    .replace(/[\u064B-\u065F]/g, '')
    .replace(/[^a-z0-9\u0600-\u06FF]+/g, ' ')
    .trim();
}

function similarityScore(a: string, b: string): number {
  const na = normalizeTokenText(a);
  const nb = normalizeTokenText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) return 0.85;
  const setA = new Set(na.split(/\s+/));
  const setB = new Set(nb.split(/\s+/));
  let inter = 0;
  for (const w of setA) {
    if (setB.has(w)) inter++;
  }
  return inter / Math.max(setA.size, setB.size, 1);
}

function computeInvoiceFingerprint(
  docType: string,
  partyName: string,
  invoiceNo: string,
  totalPaisa: number,
  date: string
): string {
  const p = normalizeTokenText(partyName).replace(/\s+/g, '_') || 'party';
  const inv = normalizeTokenText(invoiceNo).replace(/\s+/g, '_') || 'noinv';
  const d = (date || '').slice(0, 10) || 'nodate';
  return `${docType}|${p}|${inv}|${totalPaisa}|${d}`;
}

function extractTextFromPdfBytesHeuristic(bytes: Uint8Array): string {
  // Lightweight pure-JS PDF text literal extractor for digital PDFs when browser PDF text was not pre-supplied
  try {
    const raw = new TextDecoder('latin1').decode(bytes.slice(0, Math.min(bytes.byteLength, 512 * 1024)));
    const chunks: string[] = [];
    const regex = /\(([^()\\]{2,120})\)\s*Tj/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(raw)) !== null && chunks.length < 200) {
      const cleaned = m[1].replace(/[^\x20-\x7E]/g, ' ').trim();
      if (cleaned.length >= 2) chunks.push(cleaned);
    }
    return chunks.join(' ').slice(0, 8000);
  } catch {
    return '';
  }
}

function deterministicParseDocumentText(
  text: string,
  filename: string
): {
  documentType: AttachmentDocType;
  partyName: string;
  invoiceNumber: string;
  date: string;
  items: Array<{ name: string; quantity: number; unit: string; rate: number }>;
  totalAmount: number;
  notes: string;
} {
  const lines = (text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const lowerAll = (text + ' ' + filename).toLowerCase();

  let documentType: AttachmentDocType = 'purchase_bill';
  if (/\b(?:purchase|supplier|vendor|wholesale|kharidari)\b/.test(lowerAll)) {
    documentType = 'purchase_bill';
  } else if (/\b(?:stock\s*list|inventory|maal\s*list)\b/.test(lowerAll)) {
    documentType = 'stock_list';
  } else if (/\b(?:khata|ledger|statement|udhaar)\b/.test(lowerAll)) {
    documentType = 'ledger_document';
  } else if (/\b(?:expense|electricity|rent|bijli|karaya|kharcha)\b/.test(lowerAll)) {
    documentType = 'expense_bill';
  } else if (/\b(?:sale|sales|customer|pos|receipt|bill\s+to)\b/.test(lowerAll)) {
    documentType = 'sale_receipt';
  }

  const invMatch = /\b(?:inv|invoice|bill\s*no|bill\s*#|no\.?)\s*[:#-]+\s*([a-z0-9-]{2,24})/i.exec(text);
  const dateMatch = /(\d{4}-\d{2}-\d{2}|\d{2}[/-]\d{2}[/-]\d{4})/.exec(text);
  const partyMatch = /\b(?:from|supplier|vendor|party|customer|messrs|m\/s)\s*[:\-–]+\s*([^\n,]{2,60})/i.exec(text);

  const items: Array<{ name: string; quantity: number; unit: string; rate: number }> = [];
  for (const line of lines) {
    // CSV or tabular line: Item Name, qty, rate  OR  "Sugar 5 kg @ 140"
    const csvMatch = /^([^,;]{2,48})[,;\t]\s*(\d+(?:\.\d+)?)\s*(?:[,;\t]\s*(\d+(?:\.\d+)?))?/.exec(line);
    if (csvMatch && !/^(?:item|product|name|qty|quantity|total|subtotal)$/i.test(csvMatch[1].trim())) {
      const name = csvMatch[1].trim();
      const qty = Math.max(0.1, Number(csvMatch[2]) || 1);
      const rate = Math.max(0, Number(csvMatch[3]) || 0);
      items.push({ name, quantity: qty, unit: 'unit', rate });
      continue;
    }
    const textRowMatch = /^([a-zA-Z\u0600-\u06FF\s]{2,40}?)\s+(\d+(?:\.\d+)?)\s*(?:kg|pcs|unit|ltr|pack|box|bag|nag|عدد)?\s*(?:x|@|rs\.?|pkr)?\s*(\d+(?:\.\d+)?)/i.exec(
      line
    );
    if (textRowMatch && !/total|invoice|date|subtotal|tax|discount/i.test(textRowMatch[1])) {
      items.push({
        name: textRowMatch[1].trim(),
        quantity: Math.max(0.1, Number(textRowMatch[2]) || 1),
        unit: 'unit',
        rate: Math.max(0, Number(textRowMatch[3]) || 0),
      });
    }
  }

  const totalMatch = /(?:grand\s*total|net\s*total|total\s*amount|total|kul)[:\s=Rs.]*(\d+(?:,\d{3})*(?:\.\d+)?)/i.exec(
    text
  );
  const parsedTotal = totalMatch ? Number(totalMatch[1].replace(/,/g, '')) || 0 : 0;

  let normalizedDate = new Date().toISOString().split('T')[0];
  if (dateMatch) {
    const rawD = dateMatch[1];
    if (/^\d{4}-\d{2}-\d{2}$/.test(rawD)) normalizedDate = rawD;
    else {
      const parts = rawD.split(/[/-]/);
      if (parts.length === 3 && parts[2].length === 4) {
        normalizedDate = `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
      }
    }
  }

  return {
    documentType,
    partyName: partyMatch ? partyMatch[1].trim() : '',
    invoiceNumber: invMatch ? invMatch[1].trim() : '',
    date: normalizedDate,
    items,
    totalAmount: parsedTotal,
    notes: filename ? `Uploaded file: ${filename}` : '',
  };
}

function safeParseAiJson(raw: string): Record<string, any> | null {
  const cleaned = (raw || '').replace(/```json/gi, '').replace(/```/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

export async function analyzeDocumentAttachment(
  db: PlatformDatabase,
  storage: PlatformObjectStorage,
  ai: PlatformAIProvider | undefined,
  params: {
    businessId: string;
    filename: string;
    mimeType?: string;
    base64Data: string;
    extractedText?: string;
    previewImageBase64?: string;
    sourceChannel: AttachmentSourceChannel;
    userPrompt?: string;
    language?: string;
    createdBy?: string;
  }
): Promise<DocumentReviewPayload> {
  await ensureBusinessExists(db, params.businessId);
  const lang = params.language || 'ur';

  const decoded = decodeBase64OrDataUrl(
    params.base64Data,
    normalizeMimeType(params.mimeType || 'image/jpeg')
  );
  const mime = normalizeMimeType(params.mimeType || decoded.mimeType || 'image/jpeg');

  // 1) Receipt/gallery/camera images are processed in-memory only: never upload
  // their original pixels to R2. Keep a D1 metadata row and the OCR text instead.
  // Other document types and business assets retain the existing R2 workflow.
  const isScannedReceiptImage = mime.startsWith('image/') &&
    ['paperclip_gallery', 'paperclip_camera', 'receipt_scanner'].includes(params.sourceChannel);
  let stored: Awaited<ReturnType<typeof storeBusinessAttachment>>;
  if (isScannedReceiptImage) {
    const safeName = (params.filename || 'receipt').replace(/[\\/\\:*?"<>|]+/g, '_').slice(0, 180);
    const attachmentId = generateId('att');
    const sha256 = await sha256Hex(decoded.bytes);
    const now = new Date().toISOString();
    // Sentinel key satisfies the legacy NOT NULL/UNIQUE schema; it is never an R2 object.
    const key = `no-r2/${params.businessId}/${attachmentId}`;
    await db.execute(
      `INSERT INTO document_attachments (
        id, business_id, r2_key, original_filename, mime_type, file_size_bytes,
        sha256_hash, source_channel, document_type, status, created_by,
        r2_deleted_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown', 'uploaded', ?, ?, ?, ?)`,
      [attachmentId, params.businessId, key, safeName, mime, decoded.bytes.byteLength,
       sha256, params.sourceChannel, params.createdBy || 'Owner', now, now, now]
    );
    stored = {
      attachmentId, key, url: '', sha256, sizeBytes: decoded.bytes.byteLength,
      mimeType: mime, originalFilename: safeName, metadata: {} as any,
    };
  } else {
    stored = await storeBusinessAttachment(db, storage, {
      businessId: params.businessId,
      folder: 'documents',
      filename: params.filename || 'attachment',
      mimeType: mime,
      bytes: decoded.bytes,
      sourceChannel: params.sourceChannel,
      documentType: 'unknown',
      createdBy: params.createdBy || 'Owner',
    });
  }

  // 2) Check exact SHA-256 duplicate against previously processed/approved attachments
  const shaMatch = await db.queryFirst<{
    id: string;
    original_filename: string;
    status: string;
    linked_entity_type: string | null;
    linked_entity_id: string | null;
    created_at: string;
  }>(
    `SELECT id, original_filename, status, linked_entity_type, linked_entity_id, created_at
     FROM document_attachments
     WHERE business_id = ? AND sha256_hash = ? AND id != ? AND status != 'deleted'
     ORDER BY created_at DESC LIMIT 1`,
    [params.businessId, stored.sha256, stored.attachmentId]
  );

  // 3) Gather text or image for Workers AI structured extraction
  let textContent = (params.extractedText || '').trim();
  if (!textContent && (mime === 'text/plain' || mime === 'text/csv' || mime === 'application/json')) {
    textContent = new TextDecoder().decode(decoded.bytes.slice(0, 32 * 1024));
  } else if (!textContent && mime === 'application/pdf') {
    textContent = extractTextFromPdfBytesHeuristic(decoded.bytes);
  }

  const visionImage = mime.startsWith('image/')
    ? params.base64Data
    : params.previewImageBase64 && params.previewImageBase64.trim()
    ? params.previewImageBase64
    : null;

  let extracted: Record<string, any> | null = null;
  let aiModelUsed = 'local-deterministic-parser';
  let extractionMode: DocumentReviewPayload['extractionMode'] = 'deterministic_fallback';

  const systemInstruction = `You are AsaniBiz Document Extraction Accountant. Extract structured business document JSON strictly without inventing numbers.
Respond ONLY with valid JSON:
{
  "documentType": "purchase_bill" | "sale_receipt" | "stock_list" | "ledger_document" | "expense_bill",
  "partyType": "supplier" | "customer" | "none",
  "partyName": string,
  "partyPhone": string,
  "invoiceNumber": string,
  "date": "YYYY-MM-DD",
  "paymentMethod": "cash" | "credit" | "bank" | "easypaisa" | "jazzcash",
  "paidAmount": number,
  "discount": number,
  "tax": number,
  "totalAmount": number,
  "notes": string,
  "rawText": "complete readable transcription of all visible document text; preserve Urdu/English numerals and line breaks; empty only if unreadable",
  "summaryText": "brief clear summary in language ${lang}",
  "items": [{ "name": string, "quantity": number, "unit": string, "rate": number, "total": number }]
}`;

  const promptText = `Extract all line items, totals, party details, invoice number, and date from this business document. Also transcribe all legible text into rawText without omitting lines. Do not guess unreadable content.
User instruction: ${params.userPrompt || 'Analyze document for review'}.
Filename: ${params.filename}
${textContent ? `\nExtracted Document Text:\n${textContent.slice(0, 8000)}` : ''}`;

  if (ai && ai.isConfigured()) {
    try {
      if (visionImage) {
        const res = await ai.analyzeImage({
          imageBase64: visionImage,
          mimeType: mime.startsWith('image/') ? mime : 'image/jpeg',
          systemPrompt: systemInstruction,
          prompt: promptText,
          maxTokens: 1600,
          temperature: 0.1,
        });
        aiModelUsed = res.model;
        extractionMode = 'workers_ai_vision';
        extracted = safeParseAiJson(res.text);
      } else if (textContent) {
        const res = await ai.generateText({
          messages: [
            { role: 'system', content: systemInstruction },
            { role: 'user', content: promptText },
          ],
          maxTokens: 1500,
          temperature: 0.1,
        });
        aiModelUsed = res.model;
        extractionMode = 'workers_ai_text';
        extracted = safeParseAiJson(res.text);
      }
    } catch {
      // Fall back cleanly to deterministic parser
    }
  }

  if (!extracted) {
    const fallback = deterministicParseDocumentText(
      [textContent, params.userPrompt || ''].filter(Boolean).join('\n'),
      params.filename
    );
    extracted = {
      ...fallback,
      partyType: fallback.documentType === 'sale_receipt' ? 'customer' : 'supplier',
      partyPhone: '',
      paymentMethod: 'cash',
      paidAmount: 0,
      discount: 0,
      tax: 0,
      summaryText:
        fallback.items.length > 0
          ? `Extracted ${fallback.items.length} line item(s) from ${params.filename}. Review and confirm before saving.`
          : `Document "${params.filename}" saved securely. Please verify fields or add items before saving.`,
    };
  }

  // Normalize documentType
  const allowedDocTypes: AttachmentDocType[] = [
    'purchase_bill',
    'sale_receipt',
    'stock_list',
    'ledger_document',
    'expense_bill',
  ];
  const documentType: AttachmentDocType = allowedDocTypes.includes(extracted.documentType)
    ? extracted.documentType
    : 'purchase_bill';

  const partyType: 'supplier' | 'customer' | 'none' =
    documentType === 'sale_receipt'
      ? 'customer'
      : documentType === 'purchase_bill'
      ? 'supplier'
      : extracted.partyType === 'customer' || extracted.partyType === 'supplier'
      ? extracted.partyType
      : 'none';

  const partyName = String(extracted.partyName || '').trim();
  const partyPhone = String(extracted.partyPhone || '').trim();
  const invoiceNumber = String(extracted.invoiceNumber || '').trim();
  const docDate = /^\d{4}-\d{2}-\d{2}$/.test(String(extracted.date || ''))
    ? String(extracted.date)
    : new Date().toISOString().split('T')[0];

  const allowedPay = ['cash', 'credit', 'bank', 'easypaisa', 'jazzcash'] as const;
  const paymentMethod = (allowedPay as readonly string[]).includes(String(extracted.paymentMethod || '').toLowerCase())
    ? (String(extracted.paymentMethod).toLowerCase() as DocumentReviewPayload['paymentMethod'])
    : 'cash';

  // 4) Match extracted party against existing customers / suppliers
  let matchedPartyId: string | null = null;
  let matchedPartyName: string | null = null;
  let matchedPartyBalancePkr: number | null = null;

  if (partyName || partyPhone) {
    if (partyType === 'supplier') {
      const suppliers = await db.queryAll<{ id: string; name: string; phone: string; payable_balance_paisa: number }>(
        'SELECT id, name, phone, payable_balance_paisa FROM suppliers WHERE business_id = ?',
        [params.businessId]
      );
      let bestScore = 0;
      for (const s of suppliers) {
        const phoneHit = partyPhone && s.phone && s.phone.replace(/\D/g, '') === partyPhone.replace(/\D/g, '');
        const score = phoneHit ? 1 : similarityScore(partyName, s.name);
        if (score > bestScore && score >= 0.55) {
          bestScore = score;
          matchedPartyId = s.id;
          matchedPartyName = s.name;
          matchedPartyBalancePkr = Number(s.payable_balance_paisa || 0) / 100;
        }
      }
    } else if (partyType === 'customer') {
      const customers = await db.queryAll<{ id: string; name: string; phone: string; current_balance_paisa: number }>(
        'SELECT id, name, phone, current_balance_paisa FROM customers WHERE business_id = ?',
        [params.businessId]
      );
      let bestScore = 0;
      for (const c of customers) {
        const phoneHit = partyPhone && c.phone && c.phone.replace(/\D/g, '') === partyPhone.replace(/\D/g, '');
        const score = phoneHit ? 1 : similarityScore(partyName, c.name);
        if (score > bestScore && score >= 0.55) {
          bestScore = score;
          matchedPartyId = c.id;
          matchedPartyName = c.name;
          matchedPartyBalancePkr = Number(c.current_balance_paisa || 0) / 100;
        }
      }
    }
  }

  // 5) Match extracted items against existing inventory products & verify math
  const dbProducts = await db.queryAll<{
    id: string;
    name: string;
    sku: string;
    unit: string;
    current_stock: number;
    purchase_price_paisa: number;
    selling_price_paisa: number;
  }>(
    'SELECT id, name, sku, unit, current_stock, purchase_price_paisa, selling_price_paisa FROM products WHERE business_id = ? AND is_active = 1',
    [params.businessId]
  );

  const rawItems = Array.isArray(extracted.items) ? extracted.items : [];
  const matchedItems: ExtractedDocumentItem[] = rawItems.map((it: any, idx: number) => {
    const itemName = String(it?.name || `Item #${idx + 1}`).trim();
    const qty = Math.max(0.01, Number(it?.quantity) || 1);
    const rate = Math.max(0, Number(it?.rate ?? it?.unitPrice) || 0);
    const lineTotal = Math.round(qty * rate * 100) / 100;

    let bestProd: (typeof dbProducts)[number] | null = null;
    let bestScore = 0;
    for (const p of dbProducts) {
      const sc = similarityScore(itemName, p.name);
      if (sc > bestScore) {
        bestScore = sc;
        bestProd = p;
      }
    }

    const confidence: ExtractedDocumentItem['matchConfidence'] =
      bestScore >= 0.95 ? 'exact' : bestScore >= 0.55 ? 'fuzzy' : 'new';

    return {
      id: `doc_item_${idx + 1}`,
      name: itemName,
      quantity: qty,
      unit: String(it?.unit || bestProd?.unit || 'unit').trim() || 'unit',
      rate: rate || (bestProd ? (documentType === 'sale_receipt' ? bestProd.selling_price_paisa : bestProd.purchase_price_paisa) / 100 : 0),
      total: lineTotal > 0 ? lineTotal : Number(it?.total) || 0,
      matchedProductId: confidence !== 'new' && bestProd ? bestProd.id : null,
      matchedProductName: confidence !== 'new' && bestProd ? bestProd.name : null,
      matchedCurrentStock: confidence !== 'new' && bestProd ? bestProd.current_stock : null,
      matchConfidence: confidence,
      createNewProduct: confidence === 'new',
    };
  });

  const subtotal = Math.round(matchedItems.reduce((s, i) => s + i.quantity * i.rate, 0) * 100) / 100;
  const discount = Math.max(0, Number(extracted.discount) || 0);
  const tax = Math.max(0, Number(extracted.tax) || 0);
  const computedTotal = Math.max(0, Math.round((subtotal - discount + tax) * 100) / 100);
  const aiReportedTotal = Number.isFinite(Number(extracted.totalAmount)) ? Number(extracted.totalAmount) : null;
  const finalTotal = computedTotal > 0 ? computedTotal : aiReportedTotal || 0;
  const hasMathDiscrepancy =
    aiReportedTotal !== null && computedTotal > 0 && Math.abs(aiReportedTotal - computedTotal) > 1;
  const paidAmount = Math.max(0, Number(extracted.paidAmount ?? (paymentMethod === 'credit' ? 0 : finalTotal)) || 0);

  // 6) Duplicate invoice / document protection checks
  const fingerprint = computeInvoiceFingerprint(
    documentType,
    matchedPartyName || partyName,
    invoiceNumber,
    pkrToPaisa(finalTotal),
    docDate
  );

  let duplicateWarning: DuplicateWarningInfo = { isDuplicate: false };

  if (shaMatch) {
    duplicateWarning = {
      isDuplicate: true,
      reason: `Identical file "${shaMatch.original_filename}" was already uploaded (${shaMatch.status}).`,
      matchedAttachmentId: shaMatch.id,
      matchedEntityType: 'document_attachment',
      matchedEntityId: shaMatch.linked_entity_id || shaMatch.id,
      matchedReference: shaMatch.original_filename,
    };
  } else if (invoiceNumber) {
    if (documentType === 'purchase_bill') {
      const existingPurch = await db.queryFirst<{ id: string; supplier_name: string; date: string }>(
        `SELECT id, supplier_name, date FROM purchases
         WHERE business_id = ? AND LOWER(TRIM(COALESCE(supplier_invoice_no, ''))) = LOWER(TRIM(?)) AND is_voided = 0
         LIMIT 1`,
        [params.businessId, invoiceNumber]
      );
      if (existingPurch) {
        duplicateWarning = {
          isDuplicate: true,
          reason: `Purchase bill #${invoiceNumber} for "${existingPurch.supplier_name}" (${existingPurch.date}) already exists in books.`,
          matchedEntityType: 'purchase',
          matchedEntityId: existingPurch.id,
          matchedReference: invoiceNumber,
        };
      }
    } else if (documentType === 'sale_receipt') {
      const existingSale = await db.queryFirst<{ id: string; customer_name: string }>(
        `SELECT id, customer_name FROM sales
         WHERE business_id = ? AND LOWER(TRIM(invoice_number)) = LOWER(TRIM(?)) AND is_voided = 0
         LIMIT 1`,
        [params.businessId, invoiceNumber]
      );
      if (existingSale) {
        duplicateWarning = {
          isDuplicate: true,
          reason: `Sale invoice #${invoiceNumber} for "${existingSale.customer_name}" already exists.`,
          matchedEntityType: 'sale',
          matchedEntityId: existingSale.id,
          matchedReference: invoiceNumber,
        };
      }
    }
  }

  if (!duplicateWarning.isDuplicate) {
    const fpMatch = await db.queryFirst<{ id: string; linked_entity_id: string | null; original_filename: string }>(
      `SELECT id, linked_entity_id, original_filename FROM document_attachments
       WHERE business_id = ? AND invoice_fingerprint = ? AND status = 'approved' AND id != ?
       LIMIT 1`,
      [params.businessId, fingerprint, stored.attachmentId]
    );
    if (fpMatch) {
      duplicateWarning = {
        isDuplicate: true,
        reason: `A bill with identical party, invoice #, amount, and date was already approved ("${fpMatch.original_filename}").`,
        matchedAttachmentId: fpMatch.id,
        matchedEntityType: 'document_attachment',
        matchedEntityId: fpMatch.linked_entity_id || fpMatch.id,
        matchedReference: fpMatch.original_filename,
      };
    }
  }

  const rawDocumentText = String(extracted.rawText || textContent || "").trim();

  const reviewPayload: DocumentReviewPayload = {
    attachmentId: stored.attachmentId,
    r2Key: stored.key,
    r2Url: stored.url,
    sha256: stored.sha256,
    originalFilename: stored.originalFilename,
    mimeType: stored.mimeType,
    sizeBytes: stored.sizeBytes,
    sourceChannel: params.sourceChannel,
    documentType,
    partyType,
    partyName,
    partyPhone,
    matchedPartyId,
    matchedPartyName,
    matchedPartyBalancePkr,
    invoiceNumber,
    date: docDate,
    paymentMethod,
    paidAmount,
    discount,
    tax,
    subtotal,
    totalAmount: finalTotal,
    aiReportedTotal,
    hasMathDiscrepancy,
    notes: String(extracted.notes || '').trim(),
    summaryText: String(extracted.summaryText || `Document analyzed (${documentType}). Please review before saving.`),
    items: matchedItems,
    duplicateWarning,
    aiModelUsed,
    extractionMode,
    rawTextSnippet: rawDocumentText ? rawDocumentText.slice(0, 600) : undefined,
    rawText: rawDocumentText || undefined,
  };

  // Persist draft extraction in document_attachments (NOT accounting tables!)
  await db.execute(
    `UPDATE document_attachments
     SET document_type = ?, invoice_fingerprint = ?, extracted_json = ?, extracted_text = ?, extraction_completed_at = ?,
         matched_entities_json = ?, status = ?, duplicate_of_id = ?, updated_at = ?
     WHERE id = ? AND business_id = ?`,
    [
      documentType,
      fingerprint,
      JSON.stringify(reviewPayload),
      rawDocumentText || null,
      rawDocumentText.length >= 20 ? new Date().toISOString() : null,
      JSON.stringify({
        matchedPartyId,
        matchedPartyName,
        matchedItemsCount: matchedItems.filter((i) => i.matchedProductId).length,
      }),
      duplicateWarning.isDuplicate ? 'duplicate_flagged' : 'extracted',
      duplicateWarning.matchedAttachmentId || duplicateWarning.matchedEntityId || null,
      new Date().toISOString(),
      stored.attachmentId,
      params.businessId,
    ]
  );

  return reviewPayload;
}

export async function commitReviewedDocument(
  db: PlatformDatabase,
  storage: PlatformObjectStorage,
  businessId: string,
  input: {
    attachmentId: string;
    userApproved: boolean;
    allowDuplicateOverride?: boolean;
    documentType: AttachmentDocType;
    partyType?: 'supplier' | 'customer' | 'none';
    partyId?: string | null;
    partyName?: string;
    partyPhone?: string;
    invoiceNumber?: string;
    date?: string;
    paymentMethod?: 'cash' | 'credit' | 'bank' | 'easypaisa' | 'jazzcash';
    paidAmount?: number;
    discount?: number;
    tax?: number;
    totalAmount?: number;
    notes?: string;
    createdBy?: string;
    items?: Array<{
      name: string;
      quantity: number;
      unit?: string;
      rate: number;
      matchedProductId?: string | null;
      createNewProduct?: boolean;
    }>;
  }
): Promise<{
  success: boolean;
  attachmentId: string;
  entityType: string;
  entityId: string;
  summary: string;
}> {
  if (input.userApproved !== true) {
    throw Object.assign(
      new Error('Explicit user confirmation (userApproved: true) is required before saving document transactions.'),
      { statusCode: 403 }
    );
  }

  const att = await db.queryFirst<{
    id: string;
    business_id: string;
    sha256_hash: string;
    status: string;
    linked_entity_id: string | null;
    original_filename: string;
    mime_type: string;
    source_channel: string;
    r2_key: string;
  }>(
    'SELECT id, business_id, sha256_hash, status, linked_entity_id, original_filename, mime_type, source_channel, r2_key FROM document_attachments WHERE id = ? AND business_id = ?',
    [input.attachmentId, businessId]
  );

  if (!att) {
    throw Object.assign(new Error('Document attachment not found in this business'), { statusCode: 404 });
  }
  if (att.status === 'approved') {
    throw Object.assign(
      new Error(`Document already committed to books (reference: ${att.linked_entity_id}). Duplicate commit blocked.`),
      { statusCode: 409 }
    );
  }

  // Prevent duplicate file or invoice re-entry unless user explicitly overrides non-identical attachment
  if (!input.allowDuplicateOverride) {
    const dupSha = await db.queryFirst<{ id: string; linked_entity_id: string | null }>(
      `SELECT id, linked_entity_id FROM document_attachments
       WHERE business_id = ? AND sha256_hash = ? AND status = 'approved' AND id != ? LIMIT 1`,
      [businessId, att.sha256_hash, att.id]
    );
    if (dupSha) {
      throw Object.assign(
        new Error('Duplicate document detected (same file already approved). Enable duplicate override to force save.'),
        { statusCode: 409 }
      );
    }

    if (input.invoiceNumber?.trim() && input.documentType === 'purchase_bill') {
      const existingPurch = await db.queryFirst<{ id: string }>(
        `SELECT id FROM purchases WHERE business_id = ? AND LOWER(TRIM(COALESCE(supplier_invoice_no, ''))) = LOWER(TRIM(?)) AND is_voided = 0 LIMIT 1`,
        [businessId, input.invoiceNumber.trim()]
      );
      if (existingPurch) {
        throw Object.assign(
          new Error(`Purchase invoice #${input.invoiceNumber} already exists. Duplicate invoice entry blocked.`),
          { statusCode: 409 }
        );
      }
    }
  }

  const items = Array.isArray(input.items) ? input.items : [];
  const docDate = input.date || new Date().toISOString().split('T')[0];
  const createdBy = input.createdBy || 'Owner (AI Munshi Review)';
  let entityType = 'purchase';
  let entityId = '';
  let summary = '';

  const resolveOrCreateProductId = async (item: (typeof items)[number], asSale: boolean): Promise<string> => {
    if (item.matchedProductId) {
      const existing = await db.queryFirst<{ id: string }>(
        'SELECT id FROM products WHERE id = ? AND business_id = ?',
        [item.matchedProductId, businessId]
      );
      if (existing) return existing.id;
    }
    const exactByName = await db.queryFirst<{ id: string }>(
      'SELECT id FROM products WHERE business_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1',
      [businessId, item.name]
    );
    if (exactByName) return exactByName.id;

    const rate = Math.max(0, Number(item.rate) || 0);
    const created = await createProduct(db, businessId, {
      name: item.name.trim(),
      categoryName: 'General',
      purchasePricePkr: asSale ? Math.round(rate * 0.85 * 100) / 100 : rate,
      sellingPricePkr: asSale ? rate : Math.round(rate * 1.15 * 100) / 100,
      initialStock: 0,
      unit: item.unit || 'unit',
    });
    return created.id;
  };

  if (input.documentType === 'purchase_bill') {
    if (items.length === 0) {
      throw Object.assign(new Error('At least one line item is required for a purchase bill.'), { statusCode: 400 });
    }
    let supplierId = input.partyId || undefined;
    const supplierName = (input.partyName || 'Supplier').trim();
    if (!supplierId && supplierName) {
      const existingSup = await db.queryFirst<{ id: string }>(
        'SELECT id FROM suppliers WHERE business_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1',
        [businessId, supplierName]
      );
      if (existingSup) {
        supplierId = existingSup.id;
      } else {
        const supId = generateId('sup');
        const now = new Date().toISOString();
        await db.execute(
          `INSERT INTO suppliers (id, business_id, name, phone, payable_balance_paisa, is_active, created_at, updated_at)
           VALUES (?, ?, ?, ?, 0, 1, ?, ?)`,
          [supId, businessId, supplierName, input.partyPhone || '03000000000', now, now]
        );
        supplierId = supId;
      }
    }

    const purchItems = [];
    for (const it of items) {
      const prodId = await resolveOrCreateProductId(it, false);
      purchItems.push({
        productId: prodId,
        productName: it.name.trim(),
        quantity: Math.max(0.01, Number(it.quantity) || 1),
        costPricePkr: Math.max(0, Number(it.rate) || 0),
        unit: it.unit || 'unit',
      });
    }

    const totalCalc = purchItems.reduce((s, i) => s + i.quantity * i.costPricePkr, 0);
    const res = await createPurchase(db, businessId, {
      supplierId,
      supplierName,
      supplierInvoiceNo: input.invoiceNumber?.trim() || undefined,
      paymentMethod: input.paymentMethod || 'cash',
      paidAmountPkr: input.paidAmount !== undefined ? Number(input.paidAmount) : totalCalc,
      date: docDate,
      notes: input.notes || `Attached document: ${att.original_filename}`,
      createdBy,
      items: purchItems,
    });
    entityType = 'purchase';
    entityId = res.purchase.id;
    summary = `Purchase bill saved (${supplierName}, Rs. ${(res.purchase.total_amount_paisa / 100).toLocaleString()}).`;
  } else if (input.documentType === 'sale_receipt') {
    if (items.length === 0) {
      throw Object.assign(new Error('At least one line item is required for a sale receipt.'), { statusCode: 400 });
    }
    let customerId = input.partyId || undefined;
    const customerName = (input.partyName || 'Walk-in Customer').trim();
    if (!customerId && customerName && customerName.toLowerCase() !== 'walk-in customer') {
      const existingCust = await db.queryFirst<{ id: string }>(
        'SELECT id FROM customers WHERE business_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1',
        [businessId, customerName]
      );
      if (existingCust) {
        customerId = existingCust.id;
      } else {
        const cust = await createCustomer(db, businessId, {
          name: customerName,
          phone: input.partyPhone || '03000000000',
        });
        customerId = cust.id;
      }
    }

    const saleItems = [];
    for (const it of items) {
      const prodId = await resolveOrCreateProductId(it, true);
      // Ensure non-zero initial stock if product was just created for receipt import
      const prod = await db.queryFirst<{ current_stock: number }>('SELECT current_stock FROM products WHERE id = ?', [prodId]);
      const qty = Math.max(0.01, Number(it.quantity) || 1);
      if ((prod?.current_stock || 0) < qty) {
        await adjustStock(db, businessId, prodId, qty - (prod?.current_stock || 0), 'opening', 'Opening stock from confirmed receipt', createdBy);
      }
      saleItems.push({
        productId: prodId,
        productName: it.name.trim(),
        quantity: qty,
        unitPricePkr: Math.max(0, Number(it.rate) || 0),
        unit: it.unit || 'unit',
      });
    }

    const subtotal = saleItems.reduce((s, i) => s + i.quantity * i.unitPricePkr, 0);
    const total = Math.max(0, subtotal - (Number(input.discount) || 0) + (Number(input.tax) || 0));
    const res = await createSale(db, businessId, {
      customerId,
      customerName,
      customerPhone: input.partyPhone || undefined,
      discountPkr: Number(input.discount) || 0,
      taxPkr: Number(input.tax) || 0,
      paymentMethod: input.paymentMethod || 'cash',
      paidAmountPkr: input.paidAmount !== undefined ? Number(input.paidAmount) : total,
      notes: input.notes || `Attached receipt: ${att.original_filename}`,
      createdBy,
      items: saleItems,
      idempotencyKey: `doc_${att.id}`,
    });
    entityType = 'sale';
    entityId = res.sale.id;
    summary = `Sale receipt saved (${customerName}, Rs. ${(res.sale.total_amount_paisa / 100).toLocaleString()}).`;
  } else if (input.documentType === 'stock_list') {
    if (items.length === 0) {
      throw Object.assign(new Error('At least one product item is required for stock list import.'), { statusCode: 400 });
    }
    let updatedCount = 0;
    for (const it of items) {
      const prodId = await resolveOrCreateProductId(it, false);
      await adjustStock(
        db,
        businessId,
        prodId,
        Number(it.quantity) || 0,
        'adjustment',
        `Stock list attachment (${att.original_filename})`,
        createdBy
      );
      updatedCount++;
    }
    entityType = 'stock_adjustment';
    entityId = att.id;
    summary = `Stock updated for ${updatedCount} product(s) from ${att.original_filename}.`;
  } else if (input.documentType === 'expense_bill') {
    const amount = Number(input.totalAmount) || items.reduce((s, i) => s + i.quantity * i.rate, 0);
    if (amount <= 0) {
      throw Object.assign(new Error('Positive expense amount is required.'), { statusCode: 400 });
    }
    const res = await createExpense(db, businessId, {
      category: input.partyName || 'Document Expense',
      amountPkr: amount,
      paidVia: input.paymentMethod || 'Cash',
      date: docDate,
      notes: input.notes || `Attached expense bill: ${att.original_filename}`,
      createdBy,
    });
    entityType = 'expense';
    entityId = res.id;
    summary = `Expense saved (Rs. ${amount.toLocaleString()}).`;
  } else {
    // ledger_document
    const amount = Number(input.totalAmount) || items.reduce((s, i) => s + i.quantity * i.rate, 0);
    if (amount <= 0) {
      throw Object.assign(new Error('Positive ledger amount is required.'), { statusCode: 400 });
    }
    const partyType = input.partyType === 'supplier' ? 'supplier' : 'customer';
    let partyId = input.partyId || '';
    const partyName = (input.partyName || (partyType === 'supplier' ? 'Supplier' : 'Customer')).trim();
    if (!partyId) {
      if (partyType === 'customer') {
        const existing = await db.queryFirst<{ id: string }>(
          'SELECT id FROM customers WHERE business_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1',
          [businessId, partyName]
        );
        partyId = existing
          ? existing.id
          : (await createCustomer(db, businessId, { name: partyName, phone: input.partyPhone || '03000000000' })).id;
      } else {
        const existing = await db.queryFirst<{ id: string }>(
          'SELECT id FROM suppliers WHERE business_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1',
          [businessId, partyName]
        );
        if (existing) {
          partyId = existing.id;
        } else {
          partyId = generateId('sup');
          const now = new Date().toISOString();
          await db.execute(
            `INSERT INTO suppliers (id, business_id, name, phone, payable_balance_paisa, is_active, created_at, updated_at)
             VALUES (?, ?, ?, ?, 0, 1, ?, ?)`,
            [partyId, businessId, partyName, input.partyPhone || '03000000000', now, now]
          );
        }
      }
    }
    const tx = await recordKhataTransaction(db, businessId, {
      partyType,
      partyId,
      partyName,
      type: partyType === 'customer' ? 'credit_given' : 'purchase_credit',
      amountPkr: amount,
      referenceType: 'manual',
      notes: input.notes || `Attached ledger doc: ${att.original_filename}`,
      idempotencyKey: `doc_kh_${att.id}`,
      createdBy,
    });
    entityType = 'khata_transaction';
    entityId = tx.id;
    summary = `Khata ledger entry recorded for ${partyName} (Rs. ${amount.toLocaleString()}).`;
  }

  const now = new Date().toISOString();
  await db.execute(
    `UPDATE document_attachments
     SET status = 'approved', linked_entity_type = ?, linked_entity_id = ?, updated_at = ?
     WHERE id = ? AND business_id = ?`,
    [entityType, entityId, now, att.id, businessId]
  );

  await db.execute(
    `INSERT INTO audit_logs (id, business_id, user_id, action, entity_type, entity_id, details, created_at)
     VALUES (?, ?, ?, 'DOCUMENT_APPROVED_COMMIT', ?, ?, ?, ?)`,
    [generateId('aud'), businessId, createdBy, entityType, entityId, summary, now]
  );

  // Source photos are removed only after explicit approval has committed the business record
  // and a useful OCR/transcription is persisted. Logos/product photos are never handled here.
  if (att.mime_type?.startsWith('image/') && att.r2_key && !att.r2_key.startsWith('no-r2/') && !['logo', 'product_photo'].includes(att.source_channel)) {
    const transcription = await db.queryFirst<{ extracted_text: string | null }>(
      'SELECT extracted_text FROM document_attachments WHERE id = ? AND business_id = ?',
      [att.id, businessId]
    );
    if ((transcription?.extracted_text || '').trim().length >= 20) {
      try {
        await storage.delete(att.r2_key);
        await db.execute(
          'UPDATE document_attachments SET r2_deleted_at = ?, updated_at = ? WHERE id = ? AND business_id = ?',
          [now, now, att.id, businessId]
        );
      } catch {
        // Keep the R2 object if deletion fails; metadata and accounting record remain safe.
      }
    }
  }

  return {
    success: true,
    attachmentId: att.id,
    entityType,
    entityId,
    summary,
  };
}

// =============================================================================
// FULL BUSINESS BACKUP EXPORT & SAFE ATOMIC RESTORE (D1 / SQLite + R2)
// =============================================================================

const BACKUP_TABLES = [
  'categories',
  'products',
  'product_variants',
  'customers',
  'suppliers',
  'financial_accounts',
  'financial_transactions',
  'sales',
  'sale_items',
  'purchases',
  'purchase_items',
  'khata_transactions',
  'expenses',
  'staff',
  'staff_transactions',
  'commissions',
  'transport_trips',
  'assets',
  'liabilities',
  'liability_payments',
  'returns',
  'stock_movements',
  'specialized_tool_entries',
  'cash_reconciliations',
  'document_attachments',
] as const;

export async function exportBusinessBackup(
  db: PlatformDatabase,
  storage: PlatformObjectStorage,
  businessId: string,
  options: { saveToR2?: boolean; createdBy?: string } = {}
) {
  await ensureBusinessExists(db, businessId);
  const business = await db.queryFirst<Record<string, any>>(
    'SELECT * FROM businesses WHERE id = ?',
    [businessId]
  );

  const tables: Record<string, any[]> = {};
  const counts: Record<string, number> = {};
  for (const tbl of BACKUP_TABLES) {
    const rows = await db.queryAll<Record<string, any>>(
      `SELECT * FROM ${tbl} WHERE business_id = ?`,
      [businessId]
    );
    tables[tbl] = rows;
    counts[tbl] = rows.length;
  }

  const payloadWithoutHash = {
    schemaVersion: '2.0.0',
    businessId,
    exportedAt: new Date().toISOString(),
    business,
    counts,
    tables,
  };

  const canonical = JSON.stringify(payloadWithoutHash);
  const sha256 = await sha256Hex(canonical);
  const fullSnapshot = { ...payloadWithoutHash, sha256 };

  let r2Key: string | null = null;
  if (options.saveToR2 !== false) {
    const jsonBytes = new TextEncoder().encode(JSON.stringify(fullSnapshot, null, 2));
    const backupId = generateId('bak');
    r2Key = `${businessId}/backups/${new Date().toISOString().replace(/[:.]/g, '-')}_${backupId}.json`;
    await storage.put(r2Key, jsonBytes, {
      contentType: 'application/json',
      sha256,
      customMetadata: { businessId, backupId },
    });

    await db.execute(
      `INSERT INTO backups_metadata (id, business_id, r2_key, sha256_hash, size_bytes, record_counts_json, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        backupId,
        businessId,
        r2Key,
        sha256,
        jsonBytes.byteLength,
        JSON.stringify(counts),
        options.createdBy || 'Owner',
        new Date().toISOString(),
      ]
    );
  }

  return {
    success: true,
    r2Key,
    sha256,
    counts,
    backup: fullSnapshot,
  };
}

export async function restoreBusinessBackup(
  db: PlatformDatabase,
  storage: PlatformObjectStorage,
  businessId: string,
  backupInput: Record<string, any>,
  createdBy: string = 'Owner'
) {
  if (!backupInput || typeof backupInput !== 'object' || !backupInput.tables || typeof backupInput.tables !== 'object') {
    throw Object.assign(new Error('Invalid backup format: missing tables object.'), { statusCode: 400 });
  }

  // Verify checksum if present
  if (typeof backupInput.sha256 === 'string' && backupInput.sha256.trim()) {
    const { sha256: expectedHash, ...rest } = backupInput;
    const computed = await sha256Hex(JSON.stringify(rest));
    if (computed !== expectedHash) {
      throw Object.assign(new Error('Backup integrity check failed (SHA-256 mismatch). Restore aborted.'), {
        statusCode: 400,
      });
    }
  }

  // Enforce strict tenant isolation: never allow importing another businessId's backup across tenants silently
  if (backupInput.businessId && backupInput.businessId !== businessId) {
    throw Object.assign(
      new Error(`Backup belongs to business "${backupInput.businessId}", cannot restore into "${businessId}".`),
      { statusCode: 403 }
    );
  }

  // Create automatic pre-restore safety snapshot in R2 before modifying tables
  const safetySnapshot = await exportBusinessBackup(db, storage, businessId, {
    saveToR2: true,
    createdBy: `${createdBy} (Pre-Restore Safety Snapshot)`,
  });

  // Delete child->parent, then re-insert parent->child safely using db.batch()
  const deleteOrder = [...BACKUP_TABLES].reverse();
  const statements: Array<{ sql: string; params: any[] }> = [];

  for (const tbl of deleteOrder) {
    statements.push({
      sql: `DELETE FROM ${tbl} WHERE business_id = ?`,
      params: [businessId],
    });
  }

  let restoredRows = 0;
  for (const tbl of BACKUP_TABLES) {
    const rows = backupInput.tables[tbl];
    if (!Array.isArray(rows) || rows.length === 0) continue;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      // Enforce target business_id on every restored row
      const safeRow = { ...row, business_id: businessId };
      const cols = Object.keys(safeRow).filter((c) => /^[a-zA-Z0-9_]+$/.test(c));
      if (cols.length === 0) continue;
      const placeholders = cols.map(() => '?').join(', ');
      statements.push({
        sql: `INSERT OR REPLACE INTO ${tbl} (${cols.join(', ')}) VALUES (${placeholders})`,
        params: cols.map((c) => (safeRow as Record<string, any>)[c] ?? null),
      });
      restoredRows++;
    }
  }

  await db.batch(statements);

  await db.execute(
    `INSERT INTO audit_logs (id, business_id, user_id, action, entity_type, entity_id, details, created_at)
     VALUES (?, ?, ?, 'BACKUP_RESTORED', 'business', ?, ?, ?)`,
    [
      generateId('aud'),
      businessId,
      createdBy,
      businessId,
      `Restored ${restoredRows} rows cleanly. Pre-restore snapshot: ${safetySnapshot.r2Key || 'local'}`,
      new Date().toISOString(),
    ]
  );

  return {
    success: true,
    restoredRows,
    preRestoreSnapshotKey: safetySnapshot.r2Key,
  };
}
