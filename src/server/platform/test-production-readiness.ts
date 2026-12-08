import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { translations, t } from '../../i18n/translations.ts';
import { runPlatformMunshiChat } from '../../platform/aiService.ts';
import type {
  D1DatabaseLike,
  D1PreparedStatement,
  D1Result,
  R2BucketLike,
  R2ObjectBodyLike,
  R2ObjectLike,
  WorkerEnv,
  WorkerExecutionContext,
} from '../../worker/types.ts';

/**
 * Production Readiness End-to-End Verification Suite
 * Validates both runtimes (Express+SQLite+LocalR2 AND Cloudflare Worker+Mock D1/R2/AI):
 *  1) Session Auth, Tenant Isolation, PIN Locking, Admin Lifecycle & Logout
 *  2) R2 Multipart/JSON Upload, Magic-Byte Spoofing Rejection, Cross-Tenant Read/Delete Block, Approved Lock (409)
 *  3) AI Munshi Paperclip Document Workflow (Analyze -> DB Match -> Document Q&A -> Review Gate 403 -> Commit 200 -> Dedup 409 -> Explicit Override 200)
 *  4) R2 Cloud Backup Export, SHA-256 Tamper Rejection (400), Cross-Tenant Restore Block (403) & Atomic Restore (200)
 *  5) 5-Language UI & AI Parity (ur, sd, pa, ps, en) + ur-roman
 */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asanibiz-prod-ready-'));
const tmpDbFile = path.join(tmpDir, 'test.sqlite');
const tmpR2Dir = path.join(tmpDir, 'r2_objects');
process.env.ASANIBIZ_NO_LISTEN = '1';
process.env.DATABASE_FILE = tmpDbFile;
process.env.ASANIBIZ_R2_DIR = tmpR2Dir;

function createMockD1(initSchemaFn: (db: DatabaseSync) => void): { d1: D1DatabaseLike; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');
  initSchemaFn(raw);

  const makeStmt = (sql: string, boundParams: unknown[] = []): D1PreparedStatement => ({
    bind(...values: unknown[]): D1PreparedStatement {
      return makeStmt(sql, values);
    },
    async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
      const row = raw.prepare(sql).get(...(boundParams as any[])) as Record<string, unknown> | undefined;
      if (!row) return null;
      if (colName) return (row[colName] as T) ?? null;
      return row as T;
    },
    async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const info = raw.prepare(sql).run(...(boundParams as any[]));
      return {
        results: [],
        success: true,
        meta: {
          changes: Number(info.changes ?? 0),
          last_row_id: info.lastInsertRowid !== undefined ? Number(info.lastInsertRowid) : undefined,
        },
      };
    },
    async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const rows = raw.prepare(sql).all(...(boundParams as any[])) as T[];
      return { results: rows, success: true, meta: {} };
    },
  });

  const d1: D1DatabaseLike = {
    prepare: (query: string) => makeStmt(query),
    async batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      const results: D1Result<T>[] = [];
      raw.exec('BEGIN IMMEDIATE');
      try {
        for (const s of statements) results.push(await s.run<T>());
        raw.exec('COMMIT');
        return results;
      } catch (err) {
        try {
          raw.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    },
  };

  return { d1, raw };
}

function createMockR2(): R2BucketLike {
  const store = new Map<string, { bytes: Uint8Array; meta: R2ObjectLike }>();
  return {
    async put(key, value, options) {
      let bytes: Uint8Array;
      if (typeof value === 'string') {
        bytes = new TextEncoder().encode(value);
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value);
      } else if (ArrayBuffer.isView(value)) {
        bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      } else {
        bytes = new Uint8Array(0);
      }
      const meta: R2ObjectLike = {
        key,
        size: bytes.byteLength,
        etag: `etag_${key.length}`,
        uploaded: new Date(),
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata,
      };
      store.set(key, { bytes, meta });
      return meta;
    },
    async get(key): Promise<R2ObjectBodyLike | null> {
      const item = store.get(key);
      if (!item) return null;
      return {
        ...item.meta,
        async arrayBuffer() {
          return item.bytes.buffer.slice(item.bytes.byteOffset, item.bytes.byteOffset + item.bytes.byteLength) as ArrayBuffer;
        },
        async text() {
          return new TextDecoder().decode(item.bytes);
        },
      };
    },
    async head(key) {
      return store.get(key)?.meta || null;
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) store.delete(k);
    },
    async list(options) {
      const prefix = options?.prefix || '';
      const limit = options?.limit || 100;
      const objects = Array.from(store.values())
        .map((v) => v.meta)
        .filter((m) => !prefix || m.key.startsWith(prefix))
        .slice(0, limit);
      return { objects, truncated: false };
    },
  };
}

type RawRequester = (
  method: string,
  urlPath: string,
  options?: { body?: unknown; formData?: FormData; headers?: Record<string, string> }
) => Promise<{ status: number; data: any; rawBytes: Uint8Array; contentType: string }>;

// Valid 1x1 PNG binary header + IHDR/IDAT/IEND minimal signature bytes
const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

// Fake PE EXE bytes disguised with image/jpeg Content-Type
const FAKE_EXE_BYTES = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);

async function runRuntimeReadinessSuite(label: string, req: RawRequester) {
  const BIZ_1 = 'biz_prod_one';
  const BIZ_2 = 'biz_prod_two';

  // -------------------------------------------------------------------------
  // 1. Auth Fail-Closed, Tenant Isolation & Admin Lifecycle
  // -------------------------------------------------------------------------
  const unauthBiz = await req('GET', '/api/products', { headers: { 'x-business-id': BIZ_1 } });
  assert.equal(unauthBiz.status, 401, `${label}: protected business route must reject without token`);

  const unauthAdmin = await req('GET', '/api/admin/infrastructure-telemetry');
  assert.equal(unauthAdmin.status, 401, `${label}: admin telemetry must reject without admin token`);

  const s1 = await req('POST', '/api/auth/session', {
    headers: { 'x-business-id': BIZ_1 },
    body: { businessId: BIZ_1, name: 'Al-Madina Mart' },
  });
  assert.equal(s1.status, 200);
  const tok1 = s1.data.sessionToken as string;

  const s2 = await req('POST', '/api/auth/session', {
    headers: { 'x-business-id': BIZ_2 },
    body: { businessId: BIZ_2, name: 'Second Mart' },
  });
  assert.equal(s2.status, 200);
  const tok2 = s2.data.sessionToken as string;

  const h1 = { 'x-business-id': BIZ_1, Authorization: `Bearer ${tok1}` };
  const h2 = { 'x-business-id': BIZ_2, Authorization: `Bearer ${tok2}` };

  const crossTenant = await req('GET', '/api/products', {
    headers: { 'x-business-id': BIZ_2, Authorization: `Bearer ${tok1}` },
  });
  assert.equal(crossTenant.status, 403, `${label}: BIZ_1 token must never read BIZ_2`);

  const admLogin = await req('POST', '/api/admin/login', {
    body: { identifier: 'admin@asanibiz.pk', secret: process.env.ADMIN_ACCESS_KEY || 'asani2026' },
  });
  assert.equal(admLogin.status, 200);
  const admTok = admLogin.data.adminToken as string;

  const admCheck = await req('GET', '/api/admin/session', {
    headers: { Authorization: `Bearer ${admTok}` },
  });
  assert.equal(admCheck.status, 200);
  assert.equal(admCheck.data.authenticated, true);

  const admLogout = await req('POST', '/api/admin/logout', {
    headers: { Authorization: `Bearer ${admTok}` },
  });
  assert.equal(admLogout.status, 200);

  // -------------------------------------------------------------------------
  // 2. R2 Storage: Multipart FormData, Magic-Byte Security, Cross-Tenant Block
  // -------------------------------------------------------------------------
  // A) Reject EXE disguised as image/jpeg
  const spoofForm = new FormData();
  spoofForm.append('file', new Blob([FAKE_EXE_BYTES], { type: 'image/jpeg' }), 'malware.jpg');
  spoofForm.append('folder', 'logos');
  const spoofRes = await req('POST', '/api/storage/upload', {
    headers: h1,
    formData: spoofForm,
  });
  assert.equal(spoofRes.status, 400, `${label}: magic-byte mismatch must be rejected with 400`);

  // B) Multipart valid PNG upload (logo)
  const logoForm = new FormData();
  logoForm.append('file', new Blob([VALID_PNG_BYTES], { type: 'image/png' }), 'shop-logo.png');
  logoForm.append('folder', 'logos');
  logoForm.append('sourceChannel', 'logo');
  const logoRes = await req('POST', '/api/storage/upload', {
    headers: h1,
    formData: logoForm,
  });
  assert.equal(logoRes.status, 200, `${label}: valid PNG multipart upload must succeed`);
  assert.ok(logoRes.data.key.startsWith(`${BIZ_1}/logos/`));
  assert.ok(logoRes.data.sha256);

  // C) Cross-tenant GET & DELETE must return 403
  const stealGet = await req('GET', `/api/storage/file?key=${encodeURIComponent(logoRes.data.key)}`, {
    headers: h2,
  });
  assert.equal(stealGet.status, 403, `${label}: BIZ_2 cannot read BIZ_1 R2 object`);

  const stealDel = await req('DELETE', `/api/storage/file?key=${encodeURIComponent(logoRes.data.key)}`, {
    headers: h2,
  });
  assert.equal(stealDel.status, 403, `${label}: BIZ_2 cannot delete BIZ_1 R2 object`);

  // D) Owner GET returns exact binary PNG & DELETE cleans up unapproved logo
  const ownerGet = await req('GET', `/api/storage/file?key=${encodeURIComponent(logoRes.data.key)}`, {
    headers: h1,
  });
  assert.equal(ownerGet.status, 200);
  assert.equal(ownerGet.rawBytes.byteLength, VALID_PNG_BYTES.byteLength);

  const ownerDel = await req('DELETE', `/api/storage/file?key=${encodeURIComponent(logoRes.data.key)}`, {
    headers: h1,
  });
  assert.equal(ownerDel.status, 200);

  // -------------------------------------------------------------------------
  // 3. AI Munshi Paperclip Document Workflow (Analyze -> DB Match -> Q&A -> Review -> Dedup)
  // -------------------------------------------------------------------------
  // Pre-seed Supplier & Product in BIZ_1 so DB matching is verified
  const supSeed = await req('POST', '/api/suppliers', {
    headers: h1,
    body: { name: 'Al-Noor Wholesale Traders', phone: '03009998877' },
  });
  assert.equal(supSeed.status, 200);
  const seededSupplierId = supSeed.data.supplier.id as string;

  const prodSeed = await req('POST', '/api/products', {
    headers: h1,
    body: {
      name: 'Super Basmati Rice',
      purchasePrice: 240,
      sellingPrice: 300,
      initialStock: 10,
      unit: 'kg',
    },
  });
  assert.equal(prodSeed.status, 200);
  const seededProductId = prodSeed.data.product.id as string;

  // CSV bill document via multipart FormData
  const csvDocText = [
    'Supplier: Al-Noor Wholesale Traders',
    'Invoice: INV-PK-901',
    'Date: 2026-11-16',
    'Item, Qty, Rate',
    'Super Basmati Rice, 5, 250',
    'Shan Biryani Masala, 10, 120',
    'Grand Total: 2450',
  ].join('\n');

  const analyzeForm = new FormData();
  analyzeForm.append('file', new Blob([csvDocText], { type: 'text/csv' }), 'al-noor-bill-901.csv');
  analyzeForm.append('sourceChannel', 'paperclip_document');
  analyzeForm.append('language', 'ur');
  analyzeForm.append('userPrompt', 'Is purchase bill ko check karo aur match karo');

  const analyzeRes = await req('POST', '/api/ai-munshi/analyze-document', {
    headers: h1,
    formData: analyzeForm,
  });
  assert.equal(analyzeRes.status, 200, `${label}: analyze-document CSV must succeed`);
  const review = analyzeRes.data.review;
  assert.ok(review.attachmentId);
  assert.ok(review.r2Key.startsWith(`${BIZ_1}/documents/`));
  assert.equal(review.duplicateWarning.isDuplicate, false);
  assert.equal(review.items.length, 2, `${label}: must parse 2 CSV line items`);

  // Verify DB matching against seeded supplier & product
  assert.equal(review.matchedPartyId, seededSupplierId, `${label}: supplier must match seeded Al-Noor Wholesale Traders`);
  const matchedRice = review.items.find((i: any) => i.name.includes('Basmati'));
  assert.equal(matchedRice?.matchedProductId, seededProductId, `${label}: rice item must match seeded product`);
  const newMasala = review.items.find((i: any) => i.name.includes('Masala'));
  assert.equal(newMasala?.matchConfidence, 'new', `${label}: unknown masala must be marked new`);

  // Document Q&A via /api/ai-munshi/chat with attachedDocumentContext (must not fall into generic clarification loop)
  const docQaRes = await req('POST', '/api/ai-munshi/chat', {
    headers: h1,
    body: {
      message: 'Is bill ka total aur party ka naam kya hai?',
      language: 'ur-roman',
      attachedDocumentContext: {
        attachmentId: review.attachmentId,
        filename: review.originalFilename,
        documentType: review.documentType,
        partyName: review.matchedPartyName || review.partyName,
        invoiceNumber: review.invoiceNumber,
        date: review.date,
        totalAmount: review.totalAmount,
        itemsCount: review.items.length,
        rawTextSnippet: review.rawTextSnippet,
      },
    },
  });
  assert.equal(docQaRes.status, 200);
  assert.ok(docQaRes.data.reply, `${label}: document Q&A chat must return a grounded reply`);

  // Security gate: commit without explicit userApproved: true must return 403
  const blockedCommit = await req('POST', '/api/ai-munshi/commit-document', {
    headers: h1,
    body: {
      attachmentId: review.attachmentId,
      userApproved: false,
      documentType: 'purchase_bill',
      partyType: 'supplier',
      partyId: seededSupplierId,
      partyName: 'Al-Noor Wholesale Traders',
      invoiceNumber: 'INV-PK-901',
      date: '2026-11-16',
      paymentMethod: 'cash',
      paidAmount: 2450,
      items: review.items,
    },
  });
  assert.equal(blockedCommit.status, 403, `${label}: commit-document must require userApproved: true`);

  // Valid confirmed commit
  const approvedCommit = await req('POST', '/api/ai-munshi/commit-document', {
    headers: h1,
    body: {
      attachmentId: review.attachmentId,
      userApproved: true,
      documentType: 'purchase_bill',
      partyType: 'supplier',
      partyId: seededSupplierId,
      partyName: 'Al-Noor Wholesale Traders',
      invoiceNumber: 'INV-PK-901',
      date: '2026-11-16',
      paymentMethod: 'cash',
      paidAmount: 2450,
      items: review.items,
    },
  });
  assert.equal(approvedCommit.status, 200, `${label}: approved document commit must succeed`);
  assert.equal(approvedCommit.data.entityType, 'purchase');

  // Verify stock increased on seeded product (10 + 5 = 15)
  const prodsAfter = await req('GET', '/api/products', { headers: h1 });
  const riceAfter = prodsAfter.data.products.find((p: any) => p.id === seededProductId);
  assert.equal(riceAfter.current_stock, 15, `${label}: committed purchase must increment product stock`);

  // Verify approved document cannot be deleted from R2 (409 audit lock)
  const lockedDel = await req('DELETE', `/api/storage/file?key=${encodeURIComponent(review.r2Key)}`, {
    headers: h1,
  });
  assert.equal(lockedDel.status, 409, `${label}: approved attachment must be locked against R2 deletion`);

  // Verify duplicate upload detection & 409 protection
  const dupForm = new FormData();
  dupForm.append('file', new Blob([csvDocText], { type: 'text/csv' }), 'al-noor-bill-901-copy.csv');
  dupForm.append('sourceChannel', 'paperclip_document');
  const dupAnalyze = await req('POST', '/api/ai-munshi/analyze-document', {
    headers: h1,
    formData: dupForm,
  });
  assert.equal(dupAnalyze.status, 200);
  assert.equal(dupAnalyze.data.review.duplicateWarning.isDuplicate, true, `${label}: duplicate SHA-256 file must be flagged`);

  const dupCommitBlocked = await req('POST', '/api/ai-munshi/commit-document', {
    headers: h1,
    body: {
      attachmentId: dupAnalyze.data.review.attachmentId,
      userApproved: true,
      allowDuplicateOverride: false,
      documentType: 'purchase_bill',
      partyType: 'supplier',
      partyId: seededSupplierId,
      partyName: 'Al-Noor Wholesale Traders',
      invoiceNumber: 'INV-PK-901',
      date: '2026-11-16',
      paymentMethod: 'cash',
      paidAmount: 2450,
      items: dupAnalyze.data.review.items,
    },
  });
  assert.equal(dupCommitBlocked.status, 409, `${label}: duplicate commit without override must be blocked with 409`);

  const dupCommitOverride = await req('POST', '/api/ai-munshi/commit-document', {
    headers: h1,
    body: {
      attachmentId: dupAnalyze.data.review.attachmentId,
      userApproved: true,
      allowDuplicateOverride: true,
      documentType: 'purchase_bill',
      partyType: 'supplier',
      partyId: seededSupplierId,
      partyName: 'Al-Noor Wholesale Traders',
      invoiceNumber: 'INV-PK-901-DUP',
      date: '2026-11-16',
      paymentMethod: 'cash',
      paidAmount: 2450,
      items: dupAnalyze.data.review.items,
    },
  });
  assert.equal(dupCommitOverride.status, 200, `${label}: explicit allowDuplicateOverride: true must allow commit`);

  // -------------------------------------------------------------------------
  // 4. R2 Backups, Checksum Tamper Guard (400), Cross-Tenant Guard (403) & Atomic Restore
  // -------------------------------------------------------------------------
  const expRes = await req('GET', '/api/backups/export?saveToR2=true', { headers: h1 });
  assert.equal(expRes.status, 200);
  assert.equal(expRes.data.backup.schemaVersion, '2.0.0');
  assert.ok(expRes.data.r2Key.startsWith(`${BIZ_1}/backups/`));
  assert.ok(expRes.data.sha256);

  const listBak = await req('GET', '/api/backups/list', { headers: h1 });
  assert.equal(listBak.status, 200);
  assert.ok(listBak.data.backups.length >= 1);

  // Tamper checksum check -> 400
  const tampered = JSON.parse(JSON.stringify(expRes.data.backup));
  tampered.counts.products = 9999;
  const tamperRes = await req('POST', '/api/backups/restore', {
    headers: h1,
    body: { backup: tampered },
  });
  assert.equal(tamperRes.status, 400, `${label}: tampered SHA-256 backup restore must fail with 400`);

  // Cross-tenant restore check -> 403
  const crossRestore = await req('POST', '/api/backups/restore', {
    headers: h2,
    body: { backup: expRes.data.backup },
  });
  assert.equal(crossRestore.status, 403, `${label}: BIZ_1 backup cannot restore into BIZ_2`);

  // Valid atomic restore via R2 key -> 200 & pre-restore safety snapshot created
  const validRestore = await req('POST', '/api/backups/restore', {
    headers: h1,
    body: { r2Key: expRes.data.r2Key },
  });
  assert.equal(validRestore.status, 200, `${label}: valid atomic R2 restore must succeed`);
  assert.ok(validRestore.data.preRestoreSnapshotKey, `${label}: pre-restore safety snapshot must be recorded`);

  // Business logout must revoke token
  const logoutRes = await req('POST', '/api/auth/logout', { headers: h1 });
  assert.equal(logoutRes.status, 200);
  const afterLogout = await req('GET', '/api/products', { headers: h1 });
  assert.equal(afterLogout.status, 401, `${label}: revoked token after logout must return 401`);
}

async function runTests() {
  // Verify 5-Language UI translation completeness + ur-roman across ALL keys
  const requiredLangs = ['ur', 'sd', 'pa', 'ps', 'en', 'ur-roman'] as const;
  const allKeys = Object.keys(translations);
  assert.ok(allKeys.length > 50, 'Translations dictionary must be populated');
  for (const key of allKeys) {
    for (const lang of requiredLangs) {
      const val = t(key, lang);
      assert.ok(val && val !== key && val.trim().length > 0, `Missing translation for key "${key}" in language "${lang}"`);
    }
  }
  for (const lang of requiredLangs) {
    const aiReply = await runPlatformMunshiChat({
      businessId: `biz_readiness_lang_${lang}`,
      businessName: 'Readiness Store',
      message: 'Aaj ki total sale aur munafa batao',
      language: lang,
      todaySummary: {
        todaySalesPkr: 8500,
        todaySalesCount: 6,
        todayExpensesPkr: 500,
        todayGrossProfitPkr: 2100,
        todayNetProfitPkr: 1600,
        totalCustomerUdhaarPkr: 3000,
        totalLiquidCashPkr: 15000,
      },
    });
    assert.ok(aiReply.reply.length > 10, `AI Munshi reply missing for ${lang}`);
  }
  console.log('  [PASS] 5-language UI dictionary completeness (ur, sd, pa, ps, en + ur-roman) & AI Munshi parity');

  const { initSchema, getDatabase } = await import('../db/database.ts');
  const { app } = await import('../../../server.ts');
  const { default: worker } = await import('../../worker/index.ts');

  // 1) Express + SQLite + LocalR2 suite
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const expressReq: RawRequester = async (method, urlPath, options) => {
    const headers: Record<string, string> = { ...(options?.headers || {}) };
    let bodyInit: any = undefined;
    if (options?.formData) {
      bodyInit = options.formData;
    } else if (options?.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyInit = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body: bodyInit });
    const contentType = res.headers.get('content-type') || '';
    const buf = new Uint8Array(await res.arrayBuffer());
    let data: any = {};
    if (contentType.includes('application/json')) {
      try {
        data = JSON.parse(new TextDecoder().decode(buf));
      } catch {
        data = {};
      }
    }
    return { status: res.status, data, rawBytes: buf, contentType };
  };

  try {
    await runRuntimeReadinessSuite('Express+SQLite+LocalR2', expressReq);
    console.log('  [PASS] Express + SQLite + LocalR2 production readiness suite');

    // 2) Cloudflare Worker + Mock D1 + Mock R2 + Mock AI suite
    const { d1, raw } = createMockD1(initSchema);
    const r2 = createMockR2();
    const mockEnv: WorkerEnv = {
      DB: d1,
      DOCUMENTS_BUCKET: r2,
      AI: {
        async run(model, inputs: any) {
          const inputText = JSON.stringify(inputs || {});
          if (model.includes('vision') || inputText.includes('Document Extraction Accountant')) {
            return {
              response: JSON.stringify({
                documentType: 'purchase_bill',
                partyType: 'supplier',
                partyName: 'Al-Noor Wholesale Traders',
                invoiceNumber: 'INV-PK-901',
                date: '2026-11-16',
                paymentMethod: 'cash',
                paidAmount: 2450,
                items: [
                  { name: 'Super Basmati Rice', quantity: 5, unit: 'kg', rate: 250, total: 1250 },
                  { name: 'Shan Biryani Masala', quantity: 10, unit: 'unit', rate: 120, total: 1200 },
                ],
                totalAmount: 2450,
                summaryText: 'Purchase bill from Al-Noor Wholesale Traders extracted cleanly.',
              }),
            };
          }
          return {
            response: JSON.stringify({
              reply: 'Bill #INV-PK-901 (Al-Noor Wholesale Traders) ka kul total Rs. 2,450 hai.',
              languageDetected: 'roman-urdu',
              actionProposal: null,
              speechSynthesisText: 'Bill ka total do hazar char sau pachas rupay hai.',
            }),
          };
        },
      },
    };
    const execCtx: WorkerExecutionContext = { waitUntil() {}, passThroughOnException() {} };

    const workerReq: RawRequester = async (method, urlPath, options) => {
      const headers: Record<string, string> = { ...(options?.headers || {}) };
      let bodyInit: any = undefined;
      if (options?.formData) {
        bodyInit = options.formData;
      } else if (options?.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        bodyInit = JSON.stringify(options.body);
      }
      const res = await worker.fetch(
        new Request(`https://asanibiz.example.com${urlPath}`, { method, headers, body: bodyInit }),
        mockEnv,
        execCtx
      );
      const contentType = res.headers.get('content-type') || '';
      const buf = new Uint8Array(await res.arrayBuffer());
      let data: any = {};
      if (contentType.includes('application/json')) {
        try {
          data = JSON.parse(new TextDecoder().decode(buf));
        } catch {
          data = {};
        }
      }
      return { status: res.status, data, rawBytes: buf, contentType };
    };

    await runRuntimeReadinessSuite('CloudflareWorker+D1+R2', workerReq);
    console.log('  [PASS] Cloudflare Worker + D1 + R2 + Workers AI production readiness suite');

    raw.close();
  } finally {
    server.close();
    try {
      getDatabase().close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests()
  .then(() => {
    console.log('\nProduction Readiness End-to-End Verification Suite: ALL PASSED!');
  })
  .catch((err) => {
    console.error('Production Readiness Test Failed:', err);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    process.exit(1);
  });
