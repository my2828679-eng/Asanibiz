import express from 'express';
import path from 'path';
import fs from 'fs';
import { Readable } from 'stream';
import dotenv from 'dotenv';
import { getDatabase } from './src/server/db/database.ts';
import { createServer as createViteServer } from 'vite';
import {
  getOrCreateBusiness,
  getFinancialAccounts,
  getFinancialTransactions,
  recordFinancialTransaction,
  transferBetweenAccounts,
  recordCustomerPaymentWithAccount,
  recordSupplierPaymentWithAccount,
  createSale,
  getSales,
  createPurchase,
  getPurchases,
  createExpense,
  getExpenses,
  getProductVariants,
  createProductVariant,
  createStaff,
  getStaffList,
  recordStaffTransaction,
  getStaffTransactions,
  createSalesman,
  getSalesmen,
  recordSalesmanRecovery,
  settleSalesmanCash,
  payoutSalesmanCommission,
  getSalesmanReport,
  createCommission,
  getCommissions,
  payCommission,
  receiveCommission,
  createTransportTrip,
  getTransportTrips,
  getTransportSummary,
  createAsset,
  getAssets,
  updateAssetValue,
  createLiability,
  getLiabilities,
  recordLiabilityPayment,
  getLiabilityPayments,
  recordSaleReturn,
  recordPurchaseReturn,
  getReturns,
  saveSpecializedToolEntry,
  getSpecializedToolEntries,
  deleteSpecializedToolEntry,
  recordSpecializedWastage,
  getComprehensiveReportSummary,
  getCustomerKhataByNameOrPhone,
  getTodayBusinessSummary,
  executeAIMunshiAction,
  saveApprovedParsedBills,
  reconcileCashAccount,
  getReconciliationHistory,
  getSmartBusinessAlerts,
  getAdvancedPeriodicReport,
  verifyOrSetShopPin,
  processOfflineSyncBatch,
  paisaToPkr,
} from './src/server/db/operations.ts';
import {
  recordWorkersAiTelemetry,
  getFullInfrastructureTelemetry,
  queryAdminMunshiLocal,
} from './src/server/adminTelemetry.ts';
import {
  getOrCreateBusinessReferral,
  applyReferralCodeForBusiness,
  getReferralDashboard,
  getAllReferralRecordsForAdmin,
  approveReferralRewardForAdmin,
} from './src/platform/referralService.ts';
import { getNodePreviewRuntimeContext } from './src/server/platform/nodeAdapters.ts';
import {
  estimateTokensAndCostPkr,
  isTransientAIError,
  runPlatformAdminMunshiChat,
  runPlatformMunshiChat,
  runPlatformReceiptScan,
  tryStreamPlatformMunshiChat,
  WORKERS_AI_MODELS,
} from './src/platform/aiService.ts';
import {
  AUTH_COOKIE_NAMES,
  buildAuthCookieHeader,
  buildClearCookieHeader,
  extractSessionToken,
  resolveSessionSecret,
} from './src/platform/authCrypto.ts';
import {
  issueAdminSession,
  issueBusinessSession,
  revokeBusinessSession,
  revokeUnpinnedSessions,
  verifyAdminRequestAccess,
  verifyBusinessRequestAccess,
  verifyStoredPinHash,
} from './src/platform/sessionService.ts';
import {
  assertValidStorageKeyForBusiness,
  decodeBase64OrDataUrl,
  normalizeMimeType,
  storeBusinessAttachment,
  type AttachmentDocType,
  type AttachmentSourceChannel,
} from './src/platform/storageService.ts';
import {
  analyzeDocumentAttachment,
  commitReviewedDocument,
  exportBusinessBackup,
  restoreBusinessBackup,
} from './src/platform/documentService.ts';
import {
  adjustStock as adjustStockAsync,
  createCustomer as createCustomerAsync,
  createProduct as createProductAsync,
  createSupplier as createSupplierAsync,
  ensureBusinessExists as ensureBusinessExistsAsync,
  getBusinessProfile as getBusinessProfileAsync,
  getCustomers as getCustomersAsync,
  getKhataTransactions as getKhataTransactionsAsync,
  getProducts as getProductsAsync,
  getSuppliers as getSuppliersAsync,
  updateBusinessProfile as updateBusinessProfileAsync,
  updateProduct as updateProductAsync,
} from './src/platform/workerRepoCore.ts';

dotenv.config();

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const app = express();
const BUSINESS_ID_REGEX = /^[a-zA-Z0-9_-]{3,64}$/;

app.use(express.json({ limit: '35mb' }));
app.use(express.urlencoded({ extended: true, limit: '35mb' }));

function createHttpError(message: string, statusCode: number): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

function isPositiveFinite(val: unknown): boolean {
  const n = Number(val);
  return Number.isFinite(n) && n > 0;
}

function isNonNegativeFinite(val: unknown): boolean {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0;
}

function parseLimit(val: unknown, fallback: number = 100, max: number = 500): number {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(1, Math.floor(n)));
}

function sendRouteError(res: express.Response, err: any, fallbackMessage: string) {
  const status = Number(err?.statusCode);
  if (status >= 400 && status < 600) {
    return res.status(status).json({
      success: false,
      error: err.message || fallbackMessage,
      ...(err?.pinRequired ? { pinRequired: true } : {}),
    });
  }
  const msg = String(err?.message || '');
  const lower = msg.toLowerCase();
  if (lower.includes('unique constraint') || lower.includes('already exists') || lower.includes('duplicate')) {
    return res.status(409).json({ success: false, error: msg });
  }
  if (lower.includes('not found') || lower.includes('nahi mila') || lower.includes('nahi mili')) {
    return res.status(404).json({ success: false, error: msg });
  }
  if (lower.includes('ghalat pin') || lower.includes('wrong pin') || lower.includes('unauthorized')) {
    return res.status(401).json({ success: false, error: msg });
  }
  if (lower.includes('blocked:') || lower.includes('rejected:')) {
    return res.status(403).json({ success: false, error: msg });
  }
  if (
    lower.includes('required') ||
    lower.includes('must ') ||
    lower.includes('invalid') ||
    lower.includes('insufficient') ||
    lower.includes('cannot ') ||
    lower.includes('negative') ||
    lower.includes('exceeds')
  ) {
    return res.status(400).json({ success: false, error: msg });
  }
  return res.status(500).json({ success: false, error: msg || fallbackMessage });
}

function getExpressSessionSecret(): string {
  return resolveSessionSecret(process.env.AUTH_SESSION_SECRET);
}

function isSecureRequest(req: express.Request): boolean {
  const xfProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return req.secure || xfProto === 'https';
}

function extractRequestedBusinessId(req: express.Request, bodyOverride?: Record<string, any>): string | null {
  const body = bodyOverride ?? req.body;
  const rawCandidate =
    (req.headers['x-business-id'] as string) ||
    (req.query.businessId as string) ||
    body?.businessId ||
    body?.businessProfile?.id;

  if (!rawCandidate || typeof rawCandidate !== 'string' || !rawCandidate.trim()) {
    return null;
  }

  const trimmed = rawCandidate.trim();
  if (!BUSINESS_ID_REGEX.test(trimmed)) {
    throw createHttpError('Invalid x-business-id format (allowed: 3-64 alphanumeric, _ or -)', 400);
  }
  return trimmed;
}

async function requireExpressBusinessAuth(
  req: express.Request,
  bodyOverride?: Record<string, any>
): Promise<string> {
  const runtimeCtx = getNodePreviewRuntimeContext();
  const requestedBusinessId = extractRequestedBusinessId(req, bodyOverride);
  const token = extractSessionToken((name) => {
    const val = req.headers[name.toLowerCase()];
    return Array.isArray(val) ? val[0] : (val as string | undefined);
  }, AUTH_COOKIE_NAMES.BUSINESS);

  const claims = await verifyBusinessRequestAccess(runtimeCtx.db, {
    token,
    requestedBusinessId,
    secret: getExpressSessionSecret(),
  });
  return claims.businessId;
}

async function requireExpressBusinessOwnerAuth(req: express.Request, bodyOverride?: Record<string, any>): Promise<string> {
  const runtimeCtx = getNodePreviewRuntimeContext();
  const requestedBusinessId = extractRequestedBusinessId(req, bodyOverride);
  const token = extractSessionToken((name) => {
    const val = req.headers[name.toLowerCase()];
    return Array.isArray(val) ? val[0] : (val as string | undefined);
  }, AUTH_COOKIE_NAMES.BUSINESS);
  const claims = await verifyBusinessRequestAccess(runtimeCtx.db, { token, requestedBusinessId, secret: getExpressSessionSecret() });
  if (claims.role !== 'owner') throw new HttpStatusError('Only the shop owner can approve AI Munshi actions.', 403);
  return claims.businessId;
}

async function requireExpressAdminAuth(req: express.Request) {
  const token = extractSessionToken((name) => {
    const val = req.headers[name.toLowerCase()];
    return Array.isArray(val) ? val[0] : (val as string | undefined);
  }, AUTH_COOKIE_NAMES.ADMIN);
  return verifyAdminRequestAccess(token, getExpressSessionSecret());
}

async function readMultipartFormData(req: express.Request): Promise<FormData> {
  const origin = `http://${req.headers.host || 'localhost'}`;
  const webHeaders = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    webHeaders.set(k, Array.isArray(v) ? v.join(', ') : v);
  }
  const webReq = new Request(new URL(req.originalUrl || req.url, origin), {
    method: req.method,
    headers: webHeaders,
    body: Readable.toWeb(req) as any,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
  return webReq.formData();
}

function uint8ToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

// Workers AI remote adapter & deterministic fallback are provided via getNodePreviewRuntimeContext().ai

// -----------------------------------------------------------------------------
// Rate Limiting & AI Usage Telemetry
// -----------------------------------------------------------------------------
interface AIUsageRecord {
  id: string;
  businessId: string;
  businessName: string;
  model: string;
  promptLength: number;
  tokensEstimated: number;
  costPkrEstimated: number;
  timestamp: string;
  success: boolean;
  routingSource: 'ai_model' | 'cached_summary' | 'rule_fallback' | 'ai_model_primary' | 'ai_model_fallback';
}

const aiUsageHistory: AIUsageRecord[] = [];
const requestRateLimits = new Map<string, { count: number; windowStart: number }>();
const serverResponseCache = new Map<string, { reply: any; timestamp: number }>();

/**
 * Strict error classification:
 * Classifies transient/recoverable errors (503 UNAVAILABLE, 429 RATE LIMIT, network timeouts)
 * versus permanent errors (401/403 bad credentials, 400 invalid request/schema, internal bugs).
 */
function isTemporaryRecoverableError(err: any): boolean {
  if (!err) return false;

  const status = Number(err.status || err.statusCode || err.code);
  // Status codes indicating transient overload, rate limits, or network gateway glitches
  if (status === 503 || status === 429 || status === 502 || status === 504 || status === 408) {
    return true;
  }

  // Socket and connection timeouts
  const errCode = String(err.code || '');
  if (['ECONNRESET', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(errCode)) {
    return true;
  }

  // Parse message for error signatures
  const msg = String(err.message || '');

  // Critical: Never classify permanent auth or bad-request errors as temporary
  if (
    msg.includes('API_KEY_INVALID') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('UNAUTHENTICATED') ||
    msg.includes('INVALID_ARGUMENT') ||
    status === 401 ||
    status === 403 ||
    status === 400
  ) {
    return false;
  }

  if (
    msg.includes('503') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('rate limit') ||
    msg.includes('high demand') ||
    msg.includes('fetch failed') ||
    msg.includes('timeout')
  ) {
    return true;
  }

  return false;
}

function checkRateLimit(businessId: string, maxPerMin: number = 30): boolean {
  const now = Date.now();
  const current = requestRateLimits.get(businessId);
  if (!current || now - current.windowStart > 60000) {
    requestRateLimits.set(businessId, { count: 1, windowStart: now });
    return true;
  }
  if (current.count >= maxPerMin) {
    return false; // Exceeded
  }
  current.count += 1;
  return true;
}

// Health check endpoint
app.get(['/health', '/api/health'], (req, res) => {
  const ctx = getNodePreviewRuntimeContext();
  const aiProvider = ctx.ai?.isConfigured() ? 'workers-ai' : 'local-fallback';
  res.json({
    status: 'ok',
    name: 'AsaniBiz Server',
    runtime: 'node-preview',
    aiProvider,
    workersAIConfigured: Boolean(ctx.ai?.isConfigured()),
    timestamp: new Date().toISOString(),
  });
});

// Platform runtime compatibility diagnostic endpoint
app.get('/api/platform/runtime', (req, res) => {
  const ctx = getNodePreviewRuntimeContext();
  res.json({
    success: true,
    ...ctx.getInfo(),
  });
});

// =============================================================================
// AUTHENTICATION, TENANT SESSION BOOTSTRAP & CORE ENTITIES
// =============================================================================

app.get('/api/auth/session', async (req, res) => {
  try {
    const runtimeCtx = getNodePreviewRuntimeContext();
    const token = extractSessionToken((name) => {
      const val = req.headers[name.toLowerCase()];
      return Array.isArray(val) ? val[0] : (val as string | undefined);
    }, AUTH_COOKIE_NAMES.BUSINESS);
    const claims = await verifyBusinessRequestAccess(runtimeCtx.db, {
      token,
      secret: getExpressSessionSecret(),
    });
    return res.json({
      success: true,
      authenticated: true,
      businessId: claims.businessId,
      userId: claims.userId,
      role: claims.role,
      pinProtected: claims.pinProtected,
      pinRequired: false,
    });
  } catch (err: any) {
    return res.status(Number(err?.statusCode) || 401).json({
      success: false,
      authenticated: false,
      pinRequired: Boolean(err?.pinRequired),
      error: err?.message || 'Not authenticated',
    });
  }
});

app.post('/api/auth/session', async (req, res) => {
  try {
    const runtimeCtx = getNodePreviewRuntimeContext();
    const requested = extractRequestedBusinessId(req);
    const businessId = requested || 'biz_default';

    await ensureBusinessExistsAsync(runtimeCtx.db, businessId);
    if (req.body?.name || req.body?.ownerName || req.body?.phone || req.body?.businessType) {
      const existingBiz = await getBusinessProfileAsync(runtimeCtx.db, businessId);
      if (existingBiz && existingBiz.name === 'Meri Dukaan') {
        await updateBusinessProfileAsync(runtimeCtx.db, businessId, {
          name: req.body.name,
          businessType: req.body.businessType,
          ownerName: req.body.ownerName,
          phone: req.body.phone,
          preferredLanguage: req.body.preferredLanguage,
        });
      }
    }

    const ownerRow = await runtimeCtx.db.queryFirst<{ id: string; password_hash: string | null }>(
      "SELECT id, password_hash FROM users WHERE business_id = ? AND role = 'owner' LIMIT 1",
      [businessId]
    );

    if (ownerRow?.password_hash) {
      const pin = typeof req.body?.pin === 'string' ? req.body.pin : '';
      if (!pin) {
        return res.status(401).json({
          success: false,
          pinRequired: true,
          businessId,
          error: 'Shop security PIN verification required to sign in to this business.',
        });
      }
      if (!checkRateLimit(`pin_${businessId}`, 10)) {
        return res.status(429).json({ success: false, error: 'Too many PIN attempts. Please wait a minute.' });
      }
      const validPin = await verifyStoredPinHash(pin, ownerRow.password_hash);
      if (!validPin) {
        return res.status(401).json({ success: false, pinRequired: true, error: 'Ghalat PIN / Wrong PIN' });
      }
    }

    const issued = await issueBusinessSession(runtimeCtx.db, {
      businessId,
      userId: ownerRow?.id,
      role: 'owner',
      pinProtected: Boolean(ownerRow?.password_hash),
      secret: getExpressSessionSecret(),
    });

    res.setHeader(
      'Set-Cookie',
      buildAuthCookieHeader(issued.sessionToken, {
        cookieName: AUTH_COOKIE_NAMES.BUSINESS,
        isSecure: isSecureRequest(req),
      })
    );
    return res.json({
      success: true,
      authenticated: true,
      pinRequired: false,
      ...issued,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to establish business session');
  }
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const runtimeCtx = getNodePreviewRuntimeContext();
    const token = extractSessionToken((name) => {
      const val = req.headers[name.toLowerCase()];
      return Array.isArray(val) ? val[0] : (val as string | undefined);
    }, AUTH_COOKIE_NAMES.BUSINESS);
    if (token) {
      try {
        const claims = await verifyBusinessRequestAccess(runtimeCtx.db, {
          token,
          secret: getExpressSessionSecret(),
        });
        await revokeBusinessSession(runtimeCtx.db, claims.sid);
      } catch {
        // already expired or invalid
      }
    }
    res.setHeader(
      'Set-Cookie',
      buildClearCookieHeader(AUTH_COOKIE_NAMES.BUSINESS, isSecureRequest(req))
    );
    return res.json({ success: true });
  } catch (err: any) {
    return sendRouteError(res, err, 'Logout failed');
  }
});

// Business Profile & Core CRUD (Customers, Suppliers, Products, Khata)
app.get('/api/business/profile', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const biz = await getBusinessProfileAsync(runtimeCtx.db, businessId);
    res.json({ success: true, business: biz });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch business profile');
  }
});

app.put('/api/business/profile', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const updated = await updateBusinessProfileAsync(runtimeCtx.db, businessId, req.body || {});
    res.json({ success: true, business: updated });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to update business profile');
  }
});

app.get('/api/customers', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const customers = await getCustomersAsync(runtimeCtx.db, businessId, search);
    res.json({
      success: true,
      customers: customers.map((c) => ({
        ...c,
        currentBalance: paisaToPkr(c.current_balance_paisa),
        creditLimit: paisaToPkr(c.credit_limit_paisa),
      })),
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch customers');
  }
});

app.post('/api/customers', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    if (!req.body?.name || typeof req.body.name !== 'string' || !req.body.name.trim()) {
      return res.status(400).json({ error: 'Customer name is required' });
    }
    const customer = await createCustomerAsync(runtimeCtx.db, businessId, {
      name: req.body.name,
      phone: req.body.phone || '03000000000',
      address: req.body.address,
      creditLimitPkr: Number(req.body.creditLimit) || 0,
      notes: req.body.notes,
    });
    res.json({
      success: true,
      customer: {
        ...customer,
        currentBalance: paisaToPkr(customer.current_balance_paisa),
        creditLimit: paisaToPkr(customer.credit_limit_paisa),
      },
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to create customer');
  }
});

app.get('/api/suppliers', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const suppliers = await getSuppliersAsync(runtimeCtx.db, businessId, search);
    res.json({
      success: true,
      suppliers: suppliers.map((s) => ({
        ...s,
        payableBalance: paisaToPkr(s.payable_balance_paisa),
      })),
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch suppliers');
  }
});

app.post('/api/suppliers', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const supplier = await createSupplierAsync(runtimeCtx.db, businessId, req.body || {});
    res.json({
      success: true,
      supplier: {
        ...supplier,
        payableBalance: paisaToPkr(supplier.payable_balance_paisa),
      },
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to create supplier');
  }
});

app.get('/api/products', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const products = await getProductsAsync(runtimeCtx.db, businessId, search);
    res.json({
      success: true,
      products: products.map((p) => ({
        ...p,
        purchasePrice: paisaToPkr(p.purchase_price_paisa),
        sellingPrice: paisaToPkr(p.selling_price_paisa),
        wholesalePrice: p.wholesale_price_paisa ? paisaToPkr(p.wholesale_price_paisa) : null,
      })),
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch products');
  }
});

app.post('/api/products', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    if (!req.body?.name || typeof req.body.name !== 'string' || !req.body.name.trim()) {
      return res.status(400).json({ error: 'Product name is required' });
    }
    const product = await createProductAsync(runtimeCtx.db, businessId, {
      name: req.body.name,
      categoryName: req.body.categoryName || 'General',
      sku: req.body.sku,
      barcode: req.body.barcode,
      purchasePricePkr: Number(req.body.purchasePrice ?? req.body.purchasePricePkr) || 0,
      sellingPricePkr: Number(req.body.sellingPrice ?? req.body.sellingPricePkr) || 0,
      wholesalePricePkr: req.body.wholesalePrice !== undefined ? Number(req.body.wholesalePrice) : undefined,
      initialStock: Number(req.body.initialStock ?? req.body.stock) || 0,
      lowStockThreshold: Number(req.body.lowStockThreshold) || 5,
      unit: req.body.unit || 'unit',
      secondaryUnit: req.body.secondaryUnit,
      conversionFactor: Number(req.body.conversionFactor) || 1,
      imageUrl: req.body.imageUrl,
      notes: req.body.notes,
    });
    res.json({
      success: true,
      product: {
        ...product,
        purchasePrice: paisaToPkr(product.purchase_price_paisa),
        sellingPrice: paisaToPkr(product.selling_price_paisa),
      },
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to create product');
  }
});

app.put('/api/products/:id', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const updated = await updateProductAsync(runtimeCtx.db, businessId, req.params.id, {
      name: req.body.name,
      categoryName: req.body.categoryName,
      sku: req.body.sku,
      barcode: req.body.barcode,
      purchasePricePkr: req.body.purchasePrice !== undefined ? Number(req.body.purchasePrice) : req.body.purchasePricePkr,
      sellingPricePkr: req.body.sellingPrice !== undefined ? Number(req.body.sellingPrice) : req.body.sellingPricePkr,
      lowStockThreshold: req.body.lowStockThreshold,
      unit: req.body.unit,
      imageUrl: req.body.imageUrl,
      notes: req.body.notes,
    });
    res.json({
      success: true,
      product: {
        ...updated,
        purchasePrice: paisaToPkr(updated.purchase_price_paisa),
        sellingPrice: paisaToPkr(updated.selling_price_paisa),
      },
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to update product');
  }
});

app.post('/api/products/:id/stock', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const delta = Number(req.body?.delta ?? req.body?.quantityChange);
    if (!Number.isFinite(delta) || delta === 0) {
      return res.status(400).json({ error: 'Non-zero finite delta is required' });
    }
    const result = await adjustStockAsync(
      runtimeCtx.db,
      businessId,
      req.params.id,
      delta,
      'adjustment',
      req.body?.reason || 'Manual stock adjustment',
      req.body?.createdBy || 'Owner'
    );
    res.json({
      success: true,
      product: {
        ...result.product,
        purchasePrice: paisaToPkr(result.product.purchase_price_paisa),
        sellingPrice: paisaToPkr(result.product.selling_price_paisa),
      },
      movement: result.movement,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to adjust stock');
  }
});

app.get('/api/khata/transactions', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const partyId = typeof req.query.partyId === 'string' ? req.query.partyId : undefined;
    const limit = parseLimit(req.query.limit, 100);
    const txs = await getKhataTransactionsAsync(runtimeCtx.db, businessId, partyId, limit);
    res.json({
      success: true,
      transactions: txs.map((t) => ({
        ...t,
        amount: paisaToPkr(t.amount_paisa),
        previousBalance: paisaToPkr(t.previous_balance_paisa),
        newBalance: paisaToPkr(t.new_balance_paisa),
      })),
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch khata transactions');
  }
});

// =============================================================================
// R2 OBJECT STORAGE, CLOUD BACKUP & RESTORE
// =============================================================================

app.post('/api/storage/upload', async (req, res) => {
  try {
    const runtimeCtx = getNodePreviewRuntimeContext();
    const ct = req.headers['content-type'] || '';
    if (ct.includes('multipart/form-data')) {
      const form = await readMultipartFormData(req);
      const bizOverride = form.get('businessId') ? String(form.get('businessId')) : undefined;
      const businessId = await requireExpressBusinessAuth(req, { businessId: bizOverride });
      const file = form.get('file');
      if (!file || typeof (file as Blob).arrayBuffer !== 'function') {
        return res.status(400).json({ error: 'Multipart file field is required' });
      }
      const bytes = new Uint8Array(await (file as Blob).arrayBuffer());
      const filename = String((file as File).name || form.get('filename') || 'upload');
      const mimeType = normalizeMimeType(String((file as File).type || form.get('mimeType') || 'image/jpeg'));
      const rawFolder = String(form.get('folder') || 'documents');
      const folder = (['documents', 'receipts', 'logos', 'products', 'backups'].includes(rawFolder)
        ? rawFolder
        : 'documents') as 'documents' | 'receipts' | 'logos' | 'products' | 'backups';
      const sourceChannel = String(form.get('sourceChannel') || 'paperclip_document') as AttachmentSourceChannel;
      const documentType = String(form.get('documentType') || 'unknown') as AttachmentDocType;

      const stored = await storeBusinessAttachment(runtimeCtx.db, runtimeCtx.storage, {
        businessId,
        folder,
        filename,
        mimeType,
        bytes,
        sourceChannel,
        documentType,
      });
      return res.json({ success: true, ...stored });
    } else {
      const businessId = await requireExpressBusinessAuth(req);
      if (!req.body?.base64Data || typeof req.body.base64Data !== 'string') {
        return res.status(400).json({ error: 'base64Data is required' });
      }
      const decoded = decodeBase64OrDataUrl(req.body.base64Data, normalizeMimeType(req.body.mimeType || 'image/jpeg'));
      const rawFolder = String(req.body.folder || 'documents');
      const folder = (['documents', 'receipts', 'logos', 'products', 'backups'].includes(rawFolder)
        ? rawFolder
        : 'documents') as 'documents' | 'receipts' | 'logos' | 'products' | 'backups';
      const stored = await storeBusinessAttachment(runtimeCtx.db, runtimeCtx.storage, {
        businessId,
        folder,
        filename: String(req.body.filename || 'upload'),
        mimeType: normalizeMimeType(req.body.mimeType || decoded.mimeType),
        bytes: decoded.bytes,
        sourceChannel: (req.body.sourceChannel || 'paperclip_document') as AttachmentSourceChannel,
        documentType: (req.body.documentType || 'unknown') as AttachmentDocType,
        createdBy: req.body.createdBy,
      });
      return res.json({ success: true, ...stored });
    }
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to upload attachment');
  }
});

app.get(['/api/storage/file', '/api/storage/file/*'], async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const rawKey = req.path.startsWith('/api/storage/file/')
      ? decodeURIComponent(req.path.slice('/api/storage/file/'.length))
      : String(req.query.key || '');
    const key = assertValidStorageKeyForBusiness(rawKey, businessId);
    const obj = await runtimeCtx.storage.get(key);
    if (!obj) {
      return res.status(404).json({ success: false, error: 'Object not found in R2 storage' });
    }
    res.setHeader('Content-Type', obj.contentType || 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    return res.send(Buffer.from(obj.body));
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to read stored object');
  }
});

app.get('/api/storage/list', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const folder = String(req.query.folder || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const prefix = folder ? `${businessId}/${folder}/` : `${businessId}/`;
    const limit = parseLimit(req.query.limit, 50, 200);
    const objects = await runtimeCtx.storage.list(prefix, limit);
    res.json({ success: true, objects });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to list storage objects');
  }
});

app.delete('/api/storage/file', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const rawKey = String(req.query.key || req.body?.key || '');
    const key = assertValidStorageKeyForBusiness(rawKey, businessId);
    const approvedRef = await runtimeCtx.db.queryFirst<{ id: string }>(
      "SELECT id FROM document_attachments WHERE business_id = ? AND r2_key = ? AND status = 'approved' LIMIT 1",
      [businessId, key]
    );
    if (approvedRef) {
      return res.status(409).json({
        success: false,
        error: 'Cannot delete an approved document linked to accounting records.',
      });
    }
    await runtimeCtx.storage.delete(key);
    await runtimeCtx.db.execute(
      "UPDATE document_attachments SET status = 'deleted', updated_at = ? WHERE business_id = ? AND r2_key = ?",
      [new Date().toISOString(), businessId, key]
    );
    res.json({ success: true, deletedKey: key });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to delete stored object');
  }
});

app.get('/api/backups/export', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const saveToR2 = req.query.saveToR2 !== 'false';
    const result = await exportBusinessBackup(runtimeCtx.db, runtimeCtx.storage, businessId, {
      saveToR2,
      createdBy: 'Owner',
    });
    res.json(result);
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to export backup');
  }
});

app.get('/api/backups/list', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const rows = await runtimeCtx.db.queryAll<Record<string, any>>(
      'SELECT * FROM backups_metadata WHERE business_id = ? ORDER BY created_at DESC LIMIT 30',
      [businessId]
    );
    res.json({ success: true, backups: rows });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to list backups');
  }
});

app.post('/api/backups/restore', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    let backupPayload = req.body?.backup || req.body;
    if (typeof req.body?.r2Key === 'string' && req.body.r2Key.trim()) {
      const safeKey = assertValidStorageKeyForBusiness(req.body.r2Key.trim(), businessId);
      const obj = await runtimeCtx.storage.get(safeKey);
      if (!obj) {
        return res.status(404).json({ success: false, error: 'Backup object not found in R2' });
      }
      backupPayload = JSON.parse(new TextDecoder().decode(obj.body));
    }
    const restored = await restoreBusinessBackup(
      runtimeCtx.db,
      runtimeCtx.storage,
      businessId,
      backupPayload,
      req.body?.createdBy || 'Owner'
    );
    res.json(restored);
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to restore backup');
  }
});

// =============================================================================
// FINANCIAL CORE & LEDGER API ENDPOINTS
// =============================================================================

// Get all 4 central financial accounts (Cash, Bank, Easypaisa, JazzCash)
app.get('/api/financial/accounts', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    // Ensure default accounts and business exist
    getOrCreateBusiness({
      id: businessId,
      name: 'Meri Dukaan',
      businessType: 'kiryana',
      ownerName: 'Dukandaar',
      phone: '03001234567',
    });

    const accounts = getFinancialAccounts(businessId);
    const formatted = accounts.map(acc => ({
      id: acc.id,
      businessId: acc.business_id,
      name: acc.name,
      type: acc.type,
      accountNumber: acc.account_number,
      bankName: acc.bank_name,
      openingBalance: paisaToPkr(acc.opening_balance_paisa),
      currentBalance: paisaToPkr(acc.current_balance_paisa),
      isActive: Boolean(acc.is_active),
    }));

    res.json({ success: true, accounts: formatted });
  } catch (err: any) {
    console.error('Error in GET /api/financial/accounts:', err);
    return sendRouteError(res, err, 'Failed to fetch financial accounts');
  }
});

// Get financial transactions history
app.get('/api/financial/transactions', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const accountId = req.query.accountId as string | undefined;
    const limit = parseLimit(req.query.limit, 100);

    const txs = getFinancialTransactions(businessId, accountId, limit);
    const formatted = txs.map(tx => ({
      id: tx.id,
      businessId: tx.business_id,
      accountId: tx.account_id,
      type: tx.type,
      amount: paisaToPkr(tx.amount_paisa),
      previousBalance: paisaToPkr(tx.previous_balance_paisa),
      newBalance: paisaToPkr(tx.new_balance_paisa),
      category: tx.category,
      referenceType: tx.reference_type,
      referenceId: tx.reference_id,
      description: tx.description,
      createdBy: tx.created_by,
      createdAt: tx.created_at,
    }));

    res.json({ success: true, transactions: formatted });
  } catch (err: any) {
    console.error('Error in GET /api/financial/transactions:', err);
    return sendRouteError(res, err, 'Failed to fetch financial transactions');
  }
});

// Record a manual or direct financial transaction
app.post('/api/financial/transaction', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { accountType, accountId, type, amount, category = 'manual', description } = req.body;
    const allowedTxTypes = ['money_in', 'money_out', 'transfer_in', 'transfer_out'] as const;
    if (!type || !allowedTxTypes.includes(type) || !isPositiveFinite(amount)) {
      return res.status(400).json({ error: 'Valid transaction type (money_in, money_out, transfer_in, transfer_out) and positive finite amount are required' });
    }

    const result = recordFinancialTransaction(businessId, {
      accountType,
      accountId,
      type: type as (typeof allowedTxTypes)[number],
      amountPkr: Number(amount),
      category,
      description,
    });

    res.json({
      success: true,
      transaction: {
        ...result.transaction,
        amount: paisaToPkr(result.transaction.amount_paisa),
        previousBalance: paisaToPkr(result.transaction.previous_balance_paisa),
        newBalance: paisaToPkr(result.transaction.new_balance_paisa),
      },
      account: {
        ...result.account,
        currentBalance: paisaToPkr(result.account.current_balance_paisa),
      },
    });
  } catch (err: any) {
    console.error('Error in POST /api/financial/transaction:', err);
    return sendRouteError(res, err, 'Failed to record financial transaction');
  }
});

// Inter-account transfer (e.g. Cash -> Bank, Cash -> Easypaisa)
app.post('/api/financial/transfer', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { fromAccountType, fromAccountId, toAccountType, toAccountId, amount, description } = req.body;

    if (!isPositiveFinite(amount)) {
      return res.status(400).json({ error: 'Valid positive transfer amount is required' });
    }
    if (fromAccountType && toAccountType && fromAccountType === toAccountType && !fromAccountId && !toAccountId) {
      return res.status(400).json({ error: 'Source and destination accounts must differ' });
    }

    const result = transferBetweenAccounts(businessId, {
      fromAccountType,
      fromAccountId,
      toAccountType,
      toAccountId,
      amountPkr: Number(amount),
      description,
    });

    res.json({
      success: true,
      fromAccount: {
        ...result.fromAccount,
        currentBalance: paisaToPkr(result.fromAccount.current_balance_paisa),
      },
      toAccount: {
        ...result.toAccount,
        currentBalance: paisaToPkr(result.toAccount.current_balance_paisa),
      },
      fromTransaction: {
        ...result.fromTx,
        amount: paisaToPkr(result.fromTx.amount_paisa),
      },
      toTransaction: {
        ...result.toTx,
        amount: paisaToPkr(result.toTx.amount_paisa),
      },
    });
  } catch (err: any) {
    console.error('Error in POST /api/financial/transfer:', err);
    return sendRouteError(res, err, 'Failed to execute account transfer');
  }
});

// Customer payment wasooli: updates Customer Khata AND selected financial account atomically
app.post('/api/financial/customer-payment', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { customerId, customerName, amount, paymentMethod = 'cash', notes } = req.body;

    if (!customerId || !customerName || !isPositiveFinite(amount)) {
      return res.status(400).json({ error: 'Customer ID, name, and positive finite amount are required' });
    }

    const result = recordCustomerPaymentWithAccount(businessId, {
      customerId,
      customerName,
      amountPkr: Number(amount),
      paymentMethod,
      notes,
    });

    res.json({
      success: true,
      khataTransaction: {
        ...result.khataTx,
        amount: paisaToPkr(result.khataTx.amount_paisa),
        previousBalance: paisaToPkr(result.khataTx.previous_balance_paisa),
        newBalance: paisaToPkr(result.khataTx.new_balance_paisa),
      },
      financialTransaction: {
        ...result.financialTx,
        amount: paisaToPkr(result.financialTx.amount_paisa),
        previousBalance: paisaToPkr(result.financialTx.previous_balance_paisa),
        newBalance: paisaToPkr(result.financialTx.new_balance_paisa),
      },
      updatedCustomer: {
        ...result.updatedCustomer,
        currentBalance: paisaToPkr(result.updatedCustomer.current_balance_paisa),
      },
      updatedAccount: {
        ...result.updatedAccount,
        currentBalance: paisaToPkr(result.updatedAccount.current_balance_paisa),
      },
    });
  } catch (err: any) {
    console.error('Error in POST /api/financial/customer-payment:', err);
    return sendRouteError(res, err, 'Failed to record customer payment');
  }
});

// Supplier payment adaigi: updates Supplier Khata AND deducts from selected financial account atomically
app.post('/api/financial/supplier-payment', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { supplierId, supplierName, amount, paymentMethod = 'cash', notes } = req.body;

    if (!supplierId || !supplierName || !isPositiveFinite(amount)) {
      return res.status(400).json({ error: 'Supplier ID, name, and positive finite amount are required' });
    }

    const result = recordSupplierPaymentWithAccount(businessId, {
      supplierId,
      supplierName,
      amountPkr: Number(amount),
      paymentMethod,
      notes,
    });

    res.json({
      success: true,
      khataTransaction: {
        ...result.khataTx,
        amount: paisaToPkr(result.khataTx.amount_paisa),
        previousBalance: paisaToPkr(result.khataTx.previous_balance_paisa),
        newBalance: paisaToPkr(result.khataTx.new_balance_paisa),
      },
      financialTransaction: {
        ...result.financialTx,
        amount: paisaToPkr(result.financialTx.amount_paisa),
        previousBalance: paisaToPkr(result.financialTx.previous_balance_paisa),
        newBalance: paisaToPkr(result.financialTx.new_balance_paisa),
      },
      updatedSupplier: {
        ...result.updatedSupplier,
        payableBalance: paisaToPkr(result.updatedSupplier.payable_balance_paisa),
      },
      updatedAccount: {
        ...result.updatedAccount,
        currentBalance: paisaToPkr(result.updatedAccount.current_balance_paisa),
      },
    });
  } catch (err: any) {
    console.error('Error in POST /api/financial/supplier-payment:', err);
    return sendRouteError(res, err, 'Failed to record supplier payment');
  }
});

// Integrated Sale creation (Stock deduction, financial account money-in, customer khata)
app.post('/api/sales', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const saleData = req.body;
    if (!saleData || !Array.isArray(saleData.items) || saleData.items.length === 0) {
      return res.status(400).json({ error: 'Sale must contain at least one item' });
    }

    const result = createSale(businessId, saleData);
    res.json({
      success: true,
      sale: {
        ...result.sale,
        totalAmount: paisaToPkr(result.sale.total_amount_paisa),
        paidAmount: paisaToPkr(result.sale.paid_amount_paisa),
        subtotal: paisaToPkr(result.sale.subtotal_paisa),
      },
      items: result.items.map(it => ({
        ...it,
        unitPrice: paisaToPkr(it.unit_price_paisa),
        total: paisaToPkr(it.total_paisa),
      })),
    });
  } catch (err: any) {
    console.error('Error in POST /api/sales:', err);
    return sendRouteError(res, err, 'Failed to create sale');
  }
});

app.get('/api/sales', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const limit = parseLimit(req.query.limit, 100);
    const sales = getSales(businessId, limit);
    res.json({ success: true, sales });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch sales');
  }
});

// Integrated Purchase creation (Stock addition, financial account money-out, supplier khata)
app.post('/api/purchases', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const purchaseData = req.body;
    if (!purchaseData || !Array.isArray(purchaseData.items) || purchaseData.items.length === 0) {
      return res.status(400).json({ error: 'Purchase must contain at least one item' });
    }

    const result = createPurchase(businessId, purchaseData);
    res.json({
      success: true,
      purchase: {
        ...result.purchase,
        totalAmount: paisaToPkr(result.purchase.total_amount_paisa),
        paidAmount: paisaToPkr(result.purchase.paid_amount_paisa),
        balanceAmount: paisaToPkr(result.purchase.balance_amount_paisa),
      },
      items: result.items.map(it => ({
        ...it,
        costPrice: paisaToPkr(it.cost_price_paisa),
        total: paisaToPkr(it.total_paisa),
      })),
    });
  } catch (err: any) {
    console.error('Error in POST /api/purchases:', err);
    return sendRouteError(res, err, 'Failed to record purchase');
  }
});

app.get('/api/purchases', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const limit = parseLimit(req.query.limit, 100);
    const purchases = getPurchases(businessId, limit);
    res.json({ success: true, purchases });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch purchases');
  }
});

// Integrated Expense creation (Deduction from financial account)
app.post('/api/expenses', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { category, amount, paidVia = 'Cash', notes, date } = req.body;
    if (!category || typeof category !== 'string' || !category.trim() || !isPositiveFinite(amount)) {
      return res.status(400).json({ error: 'Valid expense category and positive finite amount are required' });
    }

    const expense = createExpense(businessId, {
      category: category.trim(),
      amountPkr: Number(amount),
      paidVia,
      notes,
      date,
    });

    res.json({
      success: true,
      expense: {
        ...expense,
        amount: paisaToPkr(expense.amount_paisa),
      },
    });
  } catch (err: any) {
    console.error('Error in POST /api/expenses:', err);
    return sendRouteError(res, err, 'Failed to record expense');
  }
});

app.get('/api/expenses', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const limit = parseLimit(req.query.limit, 100);
    const expenses = getExpenses(businessId, limit).map(e => ({
      ...e,
      amount: paisaToPkr(e.amount_paisa),
    }));
    res.json({ success: true, expenses });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch expenses');
  }
});

// Product Variants & Multi-Unit endpoints
app.get('/api/products/:id/variants', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const variants = getProductVariants(businessId, req.params.id);
    res.json({
      success: true,
      variants: variants.map(v => ({
        ...v,
        purchasePrice: paisaToPkr(v.purchase_price_paisa),
        sellingPrice: paisaToPkr(v.selling_price_paisa),
      })),
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch variants');
  }
});

app.post('/api/products/:id/variants', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { name, sku, purchasePrice, sellingPrice, initialStock } = req.body;
    if (!name || typeof name !== 'string' || !name.trim() || !isNonNegativeFinite(sellingPrice)) {
      return res.status(400).json({ error: 'Variant name and valid non-negative sellingPrice are required' });
    }
    const variant = createProductVariant(businessId, {
      productId: req.params.id,
      name: name.trim(),
      sku,
      purchasePricePkr: Number(purchasePrice) || 0,
      sellingPricePkr: Number(sellingPrice),
      initialStock: Number(initialStock) || 0,
    });
    res.json({
      success: true,
      variant: {
        ...variant,
        purchasePrice: paisaToPkr(variant.purchase_price_paisa),
        sellingPrice: paisaToPkr(variant.selling_price_paisa),
      },
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to create variant');
  }
});

// =============================================================================
// PHASE 2 API ENDPOINTS: STAFF / EMPLOYEES
// =============================================================================

app.get('/api/staff', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const list = getStaffList(businessId);
    const formatted = list.map(s => ({
      id: s.id,
      employeeId: s.employee_id,
      name: s.name,
      phone: s.phone,
      role: s.role,
      joiningDate: s.joining_date,
      salary: paisaToPkr(s.salary_paisa),
      advanceBalance: paisaToPkr(s.advance_balance_paisa),
      status: s.status,
      createdAt: s.created_at,
    }));
    res.json({ success: true, staff: formatted });
  } catch (err: any) {
    console.error('Error in GET /api/staff:', err);
    return sendRouteError(res, err, 'Failed to fetch staff list');
  }
});

app.post('/api/staff', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { employeeId, name, phone, role, joiningDate, salary } = req.body;

    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Staff member name is required' });
    }

    const staff = createStaff(businessId, {
      employeeId,
      name,
      phone,
      role,
      joiningDate,
      salaryPkr: Number(salary) || 0,
    });

    res.json({
      success: true,
      staff: {
        id: staff.id,
        employeeId: staff.employee_id,
        name: staff.name,
        phone: staff.phone,
        role: staff.role,
        joiningDate: staff.joining_date,
        salary: paisaToPkr(staff.salary_paisa),
        advanceBalance: paisaToPkr(staff.advance_balance_paisa),
        status: staff.status,
      },
    });
  } catch (err: any) {
    console.error('Error in POST /api/staff:', err);
    return sendRouteError(res, err, 'Failed to create staff member');
  }
});

app.post('/api/staff/transaction', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { staffId, type, amount, paymentMethod = 'cash', accountId, date, notes, idempotencyKey } = req.body;

    if (!staffId || !type || !isPositiveFinite(amount)) {
      return res.status(400).json({ error: 'Staff ID, transaction type, and positive finite amount are required' });
    }

    const result = recordStaffTransaction(businessId, {
      staffId,
      type,
      amountPkr: Number(amount),
      paymentMethod,
      accountId,
      date,
      notes,
      idempotencyKey,
    });

    res.json({
      success: true,
      staffTransaction: {
        ...result.staffTransaction,
        amount: paisaToPkr(result.staffTransaction.amount_paisa),
      },
      financialTransaction: {
        ...result.financialTransaction,
        amount: paisaToPkr(result.financialTransaction.amount_paisa),
        previousBalance: paisaToPkr(result.financialTransaction.previous_balance_paisa),
        newBalance: paisaToPkr(result.financialTransaction.new_balance_paisa),
      },
      account: {
        ...result.account,
        currentBalance: paisaToPkr(result.account.current_balance_paisa),
      },
      staff: {
        ...result.staff,
        salary: paisaToPkr(result.staff.salary_paisa),
        advanceBalance: paisaToPkr(result.staff.advance_balance_paisa),
      },
    });
  } catch (err: any) {
    console.error('Error in POST /api/staff/transaction:', err);
    return sendRouteError(res, err, 'Failed to record staff transaction');
  }
});

app.get('/api/staff/transactions', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const staffId = req.query.staffId as string | undefined;
    const limit = parseLimit(req.query.limit, 100);
    const txs = getStaffTransactions(businessId, staffId, limit);
    const formatted = txs.map(tx => ({
      ...tx,
      amount: paisaToPkr(tx.amount_paisa),
    }));
    res.json({ success: true, transactions: formatted });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch staff transactions');
  }
});

// =============================================================================
// PHASE 2 API ENDPOINTS: SALESMAN (FIELD SALES, RECOVERY, RECONCILIATION)
// =============================================================================

app.get('/api/salesmen', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const list = getSalesmen(businessId);
    const formatted = list.map(s => ({
      id: s.id,
      name: s.name,
      phone: s.phone,
      employeeId: s.employee_id,
      role: s.role,
      salary: paisaToPkr(s.salary_paisa),
      commissionRatePercentage: s.commission_rate_percentage || 0,
      cashInHand: paisaToPkr(s.cash_in_hand_paisa || 0),
      advanceBalance: paisaToPkr(s.advance_balance_paisa),
      status: s.status,
    }));
    res.json({ success: true, salesmen: formatted });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch salesmen');
  }
});

app.post('/api/salesmen', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { name, phone, employeeId, salary, commissionRatePercentage } = req.body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Salesman name is required' });
    }

    const salesman = createSalesman(businessId, {
      name,
      phone,
      employeeId,
      salaryPkr: Number(salary) || 0,
      commissionRatePercentage: Number(commissionRatePercentage) || 0,
    });

    res.json({
      success: true,
      salesman: {
        id: salesman.id,
        name: salesman.name,
        phone: salesman.phone,
        employeeId: salesman.employee_id,
        role: salesman.role,
        salary: paisaToPkr(salesman.salary_paisa),
        commissionRatePercentage: salesman.commission_rate_percentage || 0,
        cashInHand: paisaToPkr(salesman.cash_in_hand_paisa || 0),
      },
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to create salesman');
  }
});

app.post('/api/salesmen/recovery', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { salesmanId, customerId, amount, notes, idempotencyKey, createdBy } = req.body;
    if (!salesmanId || !customerId || !isPositiveFinite(amount)) {
      return res.status(400).json({ error: 'Salesman ID, customer ID, and positive finite amount are required' });
    }

    const result = recordSalesmanRecovery(businessId, {
      salesmanId,
      customerId,
      amountPkr: Number(amount),
      notes,
      idempotencyKey,
      createdBy,
    });

    res.json({
      success: true,
      cashInHand: paisaToPkr(result.staff.cash_in_hand_paisa || 0),
      customerBalance: paisaToPkr(result.customer.current_balance_paisa),
      transaction: {
        ...result.khataTransaction,
        amount: paisaToPkr(result.khataTransaction.amount_paisa),
      },
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to record salesman recovery');
  }
});

app.post('/api/salesmen/settle', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { salesmanId, depositAmount, targetAccountType, accountId, notes, idempotencyKey, createdBy } = req.body;
    if (!salesmanId || !isPositiveFinite(depositAmount)) {
      return res.status(400).json({ error: 'Salesman ID and positive finite deposit amount are required' });
    }

    const result = settleSalesmanCash(businessId, {
      salesmanId,
      depositAmountPkr: Number(depositAmount),
      targetAccountType,
      accountId,
      notes,
      idempotencyKey,
      createdBy,
    });

    res.json({
      success: true,
      remainingCashInHand: paisaToPkr(result.staff.cash_in_hand_paisa || 0),
      accountBalance: paisaToPkr(result.account.current_balance_paisa),
      accountType: result.account.type,
      financialTransactionId: result.financialTransaction.id,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to settle salesman cash');
  }
});

app.post('/api/salesmen/commission-payout', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { salesmanId, amount, sourceAccountType, accountId, notes, idempotencyKey, createdBy } = req.body;
    if (!salesmanId || !isPositiveFinite(amount)) {
      return res.status(400).json({ error: 'Salesman ID and positive finite payout amount are required' });
    }

    const result = payoutSalesmanCommission(businessId, {
      salesmanId,
      amountPkr: Number(amount),
      sourceAccountType,
      accountId,
      notes,
      idempotencyKey,
      createdBy,
    });

    res.json({
      success: true,
      paidAmount: paisaToPkr(result.staffTransaction.amount_paisa),
      accountBalance: paisaToPkr(result.account.current_balance_paisa),
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to payout salesman commission');
  }
});

app.get('/api/salesmen/:id/report', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const report = getSalesmanReport(businessId, req.params.id);
    res.json({ success: true, report });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to generate salesman report');
  }
});

// =============================================================================
// PHASE 2 API ENDPOINTS: COMMISSIONS / DALALI / ARHAT
// =============================================================================

app.get('/api/commissions', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const status = req.query.status as string | undefined;
    const list = getCommissions(businessId, status);
    const formatted = list.map(c => ({
      ...c,
      amount: paisaToPkr(c.amount_paisa),
      paidAmount: paisaToPkr(c.paid_amount_paisa),
      remainingAmount: paisaToPkr(Math.max(0, c.amount_paisa - c.paid_amount_paisa)),
    }));
    res.json({ success: true, commissions: formatted });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch commissions');
  }
});

app.post('/api/commissions', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { partyName, type, amount, relatedSaleId, relatedPurchaseId, dealReference, ratePercentage, date, notes } = req.body;

    if (!partyName || !type || !isPositiveFinite(amount)) {
      return res.status(400).json({ error: 'Party name, type, and positive finite amount are required' });
    }

    const comm = createCommission(businessId, {
      partyName,
      type,
      amountPkr: Number(amount),
      relatedSaleId,
      relatedPurchaseId,
      dealReference,
      ratePercentage: ratePercentage ? Number(ratePercentage) : undefined,
      date,
      notes,
    });

    res.json({
      success: true,
      commission: {
        ...comm,
        amount: paisaToPkr(comm.amount_paisa),
        paidAmount: paisaToPkr(comm.paid_amount_paisa),
      },
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to create commission');
  }
});

app.post('/api/commissions/pay', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { commissionId, amount, paymentMethod = 'cash', accountId, notes } = req.body;

    if (!commissionId || !isPositiveFinite(amount)) {
      return res.status(400).json({ error: 'Commission ID and positive finite amount are required' });
    }

    const result = payCommission(businessId, {
      commissionId,
      amountPkr: Number(amount),
      paymentMethod,
      accountId,
      notes,
    });

    res.json({
      success: true,
      commission: {
        ...result.commission,
        amount: paisaToPkr(result.commission.amount_paisa),
        paidAmount: paisaToPkr(result.commission.paid_amount_paisa),
      },
      financialTransaction: {
        ...result.financialTransaction,
        amount: paisaToPkr(result.financialTransaction.amount_paisa),
        previousBalance: paisaToPkr(result.financialTransaction.previous_balance_paisa),
        newBalance: paisaToPkr(result.financialTransaction.new_balance_paisa),
      },
      account: {
        ...result.account,
        currentBalance: paisaToPkr(result.account.current_balance_paisa),
      },
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to pay commission');
  }
});

app.post('/api/commissions/receive', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { commissionId, amount, paymentMethod = 'cash', accountId, notes } = req.body;

    if (!commissionId || !isPositiveFinite(amount)) {
      return res.status(400).json({ error: 'Commission ID and positive finite amount are required' });
    }

    const result = receiveCommission(businessId, {
      commissionId,
      amountPkr: Number(amount),
      paymentMethod,
      accountId,
      notes,
    });

    res.json({
      success: true,
      commission: {
        ...result.commission,
        amount: paisaToPkr(result.commission.amount_paisa),
        paidAmount: paisaToPkr(result.commission.paid_amount_paisa),
      },
      financialTransaction: {
        ...result.financialTransaction,
        amount: paisaToPkr(result.financialTransaction.amount_paisa),
        previousBalance: paisaToPkr(result.financialTransaction.previous_balance_paisa),
        newBalance: paisaToPkr(result.financialTransaction.new_balance_paisa),
      },
      account: {
        ...result.account,
        currentBalance: paisaToPkr(result.account.current_balance_paisa),
      },
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to receive commission');
  }
});

// =============================================================================
// PHASE 2 API ENDPOINTS: TRANSPORT TRIPS
// =============================================================================

app.get('/api/transport/trips', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const limit = parseLimit(req.query.limit, 100);
    const trips = getTransportTrips(businessId, limit);
    const formatted = trips.map(t => ({
      ...t,
      partyName: t.party_name,
      freight: paisaToPkr(t.freight_paisa),
      diesel: paisaToPkr(t.diesel_paisa),
      labour: paisaToPkr(t.labour_paisa),
      otherExpense: paisaToPkr(t.other_expense_paisa),
      totalCost: paisaToPkr(t.total_cost_paisa),
      paidAmount: paisaToPkr(t.paid_amount_paisa),
      remainingAmount: paisaToPkr(t.remaining_amount_paisa),
      receivedAmount: paisaToPkr(t.received_amount_paisa || 0),
      tripProfit: paisaToPkr(t.trip_profit_paisa || 0),
    }));
    res.json({ success: true, trips: formatted });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch transport trips');
  }
});

app.get('/api/transport/summary', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const summary = getTransportSummary(businessId);
    res.json({ success: true, summary });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch transport summary');
  }
});

app.post('/api/transport/trips', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const {
      vehicleNo,
      driverName,
      transporterName,
      partyName,
      route,
      date,
      relatedReference,
      freight = 0,
      diesel = 0,
      labour = 0,
      otherExpense = 0,
      paidAmount = 0,
      paymentMethod = 'cash',
      receivedAmount = 0,
      receivePaymentMethod = 'cash',
      accountId,
      notes,
    } = req.body;

    if (!vehicleNo || typeof vehicleNo !== 'string' || !vehicleNo.trim()) {
      return res.status(400).json({ error: 'Vehicle number is required' });
    }
    if (
      !isNonNegativeFinite(freight) ||
      !isNonNegativeFinite(diesel) ||
      !isNonNegativeFinite(labour) ||
      !isNonNegativeFinite(otherExpense) ||
      !isNonNegativeFinite(paidAmount) ||
      !isNonNegativeFinite(receivedAmount)
    ) {
      return res.status(400).json({ error: 'Freight, expenses, paidAmount, and receivedAmount must be non-negative finite numbers' });
    }

    const result = createTransportTrip(businessId, {
      vehicleNo,
      driverName,
      transporterName,
      partyName,
      route,
      date,
      relatedReference,
      freightPkr: Number(freight),
      dieselPkr: Number(diesel),
      labourPkr: Number(labour),
      otherExpensePkr: Number(otherExpense),
      paidAmountPkr: Number(paidAmount),
      paymentMethod,
      receivedAmountPkr: Number(receivedAmount),
      receivePaymentMethod,
      accountId,
      notes,
    });

    res.json({
      success: true,
      trip: {
        ...result.trip,
        partyName: result.trip.party_name,
        freight: paisaToPkr(result.trip.freight_paisa),
        diesel: paisaToPkr(result.trip.diesel_paisa),
        labour: paisaToPkr(result.trip.labour_paisa),
        otherExpense: paisaToPkr(result.trip.other_expense_paisa),
        totalCost: paisaToPkr(result.trip.total_cost_paisa),
        paidAmount: paisaToPkr(result.trip.paid_amount_paisa),
        remainingAmount: paisaToPkr(result.trip.remaining_amount_paisa),
        receivedAmount: paisaToPkr(result.trip.received_amount_paisa || 0),
        tripProfit: paisaToPkr(result.trip.trip_profit_paisa || 0),
      },
      account: result.account ? {
        ...result.account,
        currentBalance: paisaToPkr(result.account.current_balance_paisa),
      } : undefined,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to create transport trip');
  }
});

// =============================================================================
// PHASE 2 API ENDPOINTS: ASSETS & CAPITAL INVESTMENTS
// =============================================================================

app.get('/api/assets', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const list = getAssets(businessId);
    const formatted = list.map(a => ({
      ...a,
      purchasePrice: paisaToPkr(a.purchase_price_paisa),
      currentValue: paisaToPkr(a.current_value_paisa),
      totalValuation: paisaToPkr(a.current_value_paisa * a.quantity),
    }));
    res.json({ success: true, assets: formatted });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch assets');
  }
});

app.post('/api/assets', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { name, category, purchasePrice, currentValue, quantity = 1, paymentMethod = 'cash', accountId, purchaseDate, notes } = req.body;

    if (!name || !category || !isPositiveFinite(purchasePrice)) {
      return res.status(400).json({ error: 'Asset name, category, and positive finite purchase price are required' });
    }

    const result = createAsset(businessId, {
      name,
      category,
      purchasePricePkr: Number(purchasePrice),
      currentValuePkr: currentValue ? Number(currentValue) : undefined,
      quantity: Number(quantity) || 1,
      paymentMethod,
      accountId,
      purchaseDate,
      notes,
    });

    res.json({
      success: true,
      asset: {
        ...result.asset,
        purchasePrice: paisaToPkr(result.asset.purchase_price_paisa),
        currentValue: paisaToPkr(result.asset.current_value_paisa),
      },
      account: result.account ? {
        ...result.account,
        currentBalance: paisaToPkr(result.account.current_balance_paisa),
      } : undefined,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to create asset');
  }
});

app.post('/api/assets/:id/value', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { currentValue } = req.body;
    if (!isNonNegativeFinite(currentValue)) {
      return res.status(400).json({ error: 'Valid non-negative current value is required' });
    }
    const updated = updateAssetValue(businessId, req.params.id, Number(currentValue));
    res.json({
      success: true,
      asset: {
        ...updated,
        currentValue: paisaToPkr(updated.current_value_paisa),
      },
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to update asset value');
  }
});

// =============================================================================
// PHASE 2 API ENDPOINTS: LIABILITIES & LOANS (QARZ, COMMITTEES)
// =============================================================================

app.get('/api/liabilities', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const list = getLiabilities(businessId);
    const formatted = list.map(l => ({
      ...l,
      amount: paisaToPkr(l.amount_paisa),
      remainingBalance: paisaToPkr(l.remaining_balance_paisa),
      paidAmount: paisaToPkr(Math.max(0, l.amount_paisa - l.remaining_balance_paisa)),
    }));
    res.json({ success: true, liabilities: formatted });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch liabilities');
  }
});

app.post('/api/liabilities', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { name, type, creditorName, amount, startDate, dueDate, notes, depositLoanIntoAccount, paymentMethod = 'bank', accountId } = req.body;

    if (!name || !type || !creditorName || !isPositiveFinite(amount)) {
      return res.status(400).json({ error: 'Name, type, creditor name, and positive finite amount are required' });
    }

    const result = createLiability(businessId, {
      name,
      type,
      creditorName,
      amountPkr: Number(amount),
      startDate,
      dueDate,
      notes,
      depositLoanIntoAccount: Boolean(depositLoanIntoAccount),
      paymentMethod,
      accountId,
    });

    res.json({
      success: true,
      liability: {
        ...result.liability,
        amount: paisaToPkr(result.liability.amount_paisa),
        remainingBalance: paisaToPkr(result.liability.remaining_balance_paisa),
      },
      account: result.account ? {
        ...result.account,
        currentBalance: paisaToPkr(result.account.current_balance_paisa),
      } : undefined,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to create liability');
  }
});

app.post('/api/liabilities/payment', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { liabilityId, amount, paymentMethod = 'bank', accountId, paymentDate, notes } = req.body;

    if (!liabilityId || !isPositiveFinite(amount)) {
      return res.status(400).json({ error: 'Liability ID and positive finite amount are required' });
    }

    const result = recordLiabilityPayment(businessId, {
      liabilityId,
      amountPkr: Number(amount),
      paymentMethod,
      accountId,
      paymentDate,
      notes,
    });

    res.json({
      success: true,
      liability: {
        ...result.liability,
        amount: paisaToPkr(result.liability.amount_paisa),
        remainingBalance: paisaToPkr(result.liability.remaining_balance_paisa),
      },
      payment: {
        ...result.payment,
        amount: paisaToPkr(result.payment.amount_paisa),
      },
      account: {
        ...result.account,
        currentBalance: paisaToPkr(result.account.current_balance_paisa),
      },
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to record liability payment');
  }
});

app.get('/api/liabilities/payments', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const liabilityId = req.query.liabilityId as string | undefined;
    const payments = getLiabilityPayments(businessId, liabilityId);
    const formatted = payments.map(p => ({
      ...p,
      amount: paisaToPkr(p.amount_paisa),
    }));
    res.json({ success: true, payments: formatted });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch liability payments');
  }
});

// =============================================================================
// PHASE 2 API ENDPOINTS: RETURNS & ADJUSTMENTS (SALES & PURCHASES)
// =============================================================================

app.post('/api/returns/sale', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { productId, quantity, unitPrice, refundAmount = 0, paymentMethod = 'cash', accountId, customerId, customerName, reason, originalReferenceId } = req.body;

    if (!productId || !isPositiveFinite(quantity) || !isPositiveFinite(unitPrice)) {
      return res.status(400).json({ error: 'Product ID, positive quantity, and positive unit price are required' });
    }

    const result = recordSaleReturn(businessId, {
      productId,
      quantity: Number(quantity),
      unitPricePkr: Number(unitPrice),
      refundAmountPkr: Number(refundAmount) || 0,
      paymentMethod,
      accountId,
      customerId,
      customerName,
      reason,
      originalReferenceId,
    });

    res.json({
      success: true,
      returnRecord: {
        ...result.returnRecord,
        unitPrice: paisaToPkr(result.returnRecord.unit_price_paisa),
        totalAmount: paisaToPkr(result.returnRecord.total_amount_paisa),
        refundAmount: paisaToPkr(result.returnRecord.refund_amount_paisa),
      },
      updatedProduct: {
        ...result.updatedProduct,
        currentStock: result.updatedProduct.current_stock,
      },
      account: result.account ? {
        ...result.account,
        currentBalance: paisaToPkr(result.account.current_balance_paisa),
      } : undefined,
      customer: result.customer ? {
        ...result.customer,
        currentBalance: paisaToPkr(result.customer.current_balance_paisa),
      } : undefined,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to record sale return');
  }
});

app.post('/api/returns/purchase', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { productId, quantity, costPrice, refundAmount = 0, paymentMethod = 'cash', accountId, supplierId, supplierName, reason, originalReferenceId } = req.body;

    if (!productId || !isPositiveFinite(quantity) || !isPositiveFinite(costPrice)) {
      return res.status(400).json({ error: 'Product ID, positive quantity, and positive cost price are required' });
    }

    const result = recordPurchaseReturn(businessId, {
      productId,
      quantity: Number(quantity),
      costPricePkr: Number(costPrice),
      refundAmountPkr: Number(refundAmount) || 0,
      paymentMethod,
      accountId,
      supplierId,
      supplierName,
      reason,
      originalReferenceId,
    });

    res.json({
      success: true,
      returnRecord: {
        ...result.returnRecord,
        unitPrice: paisaToPkr(result.returnRecord.unit_price_paisa),
        totalAmount: paisaToPkr(result.returnRecord.total_amount_paisa),
        refundAmount: paisaToPkr(result.returnRecord.refund_amount_paisa),
      },
      updatedProduct: {
        ...result.updatedProduct,
        currentStock: result.updatedProduct.current_stock,
      },
      account: result.account ? {
        ...result.account,
        currentBalance: paisaToPkr(result.account.current_balance_paisa),
      } : undefined,
      supplier: result.supplier ? {
        ...result.supplier,
        payableBalance: paisaToPkr(result.supplier.payable_balance_paisa),
      } : undefined,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to record purchase return');
  }
});

app.get('/api/returns', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const limit = parseLimit(req.query.limit, 100);
    const returns = getReturns(businessId, limit);
    const formatted = returns.map(r => ({
      ...r,
      unitPrice: paisaToPkr(r.unit_price_paisa),
      totalAmount: paisaToPkr(r.total_amount_paisa),
      refundAmount: paisaToPkr(r.refund_amount_paisa),
    }));
    res.json({ success: true, returns: formatted });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch returns');
  }
});

// =============================================================================
// PHASE 2 API ENDPOINTS: SPECIALIZED BUSINESS TOOL ENTRIES PERSISTENCE
// =============================================================================

app.get('/api/specialized-tools/entries', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const toolId = req.query.toolId as string | undefined;
    const entries = getSpecializedToolEntries(businessId, toolId);
    const formatted = entries.map(e => ({
      id: e.id,
      toolId: e.tool_id,
      referenceTitle: e.reference_title,
      entryData: JSON.parse(e.entry_data_json || '{}'),
      createdAt: e.created_at,
      updatedAt: e.updated_at,
    }));
    res.json({ success: true, entries: formatted });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch specialized tool entries');
  }
});

app.post('/api/specialized-tools/entries', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { id, toolId, referenceTitle, entryData } = req.body;

    if (!toolId || typeof toolId !== 'string' || !toolId.trim()) {
      return res.status(400).json({ error: 'toolId is required' });
    }

    const saved = saveSpecializedToolEntry(businessId, {
      id,
      toolId: toolId.trim(),
      referenceTitle,
      entryData,
    });

    res.json({
      success: true,
      entry: {
        id: saved.id,
        toolId: saved.tool_id,
        referenceTitle: saved.reference_title,
        entryData: JSON.parse(saved.entry_data_json || '{}'),
        createdAt: saved.created_at,
        updatedAt: saved.updated_at,
      },
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to save specialized tool entry');
  }
});

app.delete('/api/specialized-tools/entries/:id', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const success = deleteSpecializedToolEntry(businessId, req.params.id);
    if (!success) {
      return res.status(404).json({ success: false, error: 'Specialized tool entry not found' });
    }
    res.json({ success: true });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to delete specialized tool entry');
  }
});

app.post('/api/specialized-tools/wastage', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { toolId, productId, productName, quantity, unit, estimatedLoss = 0, reason, notes, createdBy } = req.body;
    if (!toolId || typeof toolId !== 'string' || !productName || typeof productName !== 'string' || !isPositiveFinite(quantity)) {
      return res.status(400).json({ error: 'toolId, productName, and positive finite quantity are required' });
    }
    if (!isNonNegativeFinite(estimatedLoss)) {
      return res.status(400).json({ error: 'estimatedLoss must be a non-negative finite number' });
    }

    const result = recordSpecializedWastage(businessId, {
      toolId,
      productId,
      productName,
      quantity: Number(quantity),
      unit,
      estimatedLossPkr: Number(estimatedLoss) || 0,
      reason,
      notes,
      createdBy,
    });

    res.json({
      success: true,
      entry: {
        id: result.entry.id,
        toolId: result.entry.tool_id,
        referenceTitle: result.entry.reference_title,
        entryData: JSON.parse(result.entry.entry_data_json || '{}'),
      },
      stockMovement: result.stockMovement,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to record specialized wastage');
  }
});

// =============================================================================
// PHASE 2 API ENDPOINTS: COMPREHENSIVE FINANCIAL REPORT & AUDIT SUMMARY
// =============================================================================

app.get('/api/reports/comprehensive', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const summary = getComprehensiveReportSummary(businessId);
    res.json({ success: true, summary });
  } catch (err: any) {
    console.error('Error in GET /api/reports/comprehensive:', err);
    return sendRouteError(res, err, 'Failed to calculate comprehensive report');
  }
});

// Integrations Status Endpoint (Strict No-Fake APIs Policy)
app.get('/api/integrations/status', (req, res) => {
  res.json({
    whatsapp: {
      status: 'NOT_CONNECTED',
      mode: 'MANUAL_WEB_APP_LAUNCHER',
      message: 'Direct WhatsApp Cloud API is not connected. Manual 1-click sharing via WhatsApp Web / App is fully active.',
    },
    paymentGateway: {
      status: 'NOT_CONNECTED',
      mode: 'MANUAL_BOOKKEEPING',
      message: 'Direct Bank/JazzCash API gateway not connected. Local cash and manual payment recording active.',
    },
    workersAI: {
      status: getNodePreviewRuntimeContext().ai?.isConfigured() ? 'CONNECTED' : 'LOCAL_RULE_FALLBACK',
      provider: 'cloudflare-workers-ai',
      primaryTextModel: WORKERS_AI_MODELS.TEXT_PRIMARY,
      fallbackTextModel: WORKERS_AI_MODELS.TEXT_FALLBACK,
      primaryVisionModel: WORKERS_AI_MODELS.VISION_PRIMARY,
      fallbackVisionModel: WORKERS_AI_MODELS.VISION_FALLBACK,
      speedProfile: 'EDGE_WORKERS_AI_WITH_LOCAL_ENGINE',
    },
  });
});

// =============================================================================
// ADMIN AUTHENTICATION, INFRASTRUCTURE TELEMETRY & ADMIN MUNSHI ENDPOINTS
// =============================================================================

app.post('/api/admin/login', async (req, res) => {
  try {
    if (!checkRateLimit('admin_login', 10)) {
      return res.status(429).json({ success: false, error: 'Too many admin login attempts. Please wait.' });
    }
    const identifier = String(req.body?.identifier || req.body?.email || '').trim().toLowerCase();
    const secret = String(req.body?.secret || req.body?.password || req.body?.accessKey || '').trim();
    const configuredKey = (process.env.ADMIN_ACCESS_KEY || '').trim();
    const configuredEmail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();

    if (configuredKey) {
      const emailOk = !configuredEmail || identifier === configuredEmail;
      if (!emailOk || secret !== configuredKey) {
        return res.status(401).json({ success: false, error: 'Invalid admin credentials' });
      }
    } else if (process.env.ENVIRONMENT === 'production' || process.env.NODE_ENV === 'production') {
      return res.status(503).json({ success: false, error: 'Admin access key is not configured on server' });
    } else {
      const validIds = ['admin@asanibiz.pk', 'admin', 'my2828679@gmail.com'];
      const validSecrets = ['asani2026', '7860'];
      if (!validIds.includes(identifier) || !validSecrets.includes(secret)) {
        return res.status(401).json({ success: false, error: 'Invalid admin credentials' });
      }
    }

    const email = identifier.includes('@') ? identifier : configuredEmail || 'admin@asanibiz.pk';
    const name = email === 'my2828679@gmail.com' ? 'Platform Owner (Super Admin)' : 'Chief Administrator';
    const issued = await issueAdminSession({ email, name, secret: getExpressSessionSecret() });
    res.setHeader(
      'Set-Cookie',
      buildAuthCookieHeader(issued.adminToken, {
        cookieName: AUTH_COOKIE_NAMES.ADMIN,
        maxAgeSeconds: 12 * 3600,
        isSecure: isSecureRequest(req),
      })
    );
    return res.json({
      success: true,
      adminToken: issued.adminToken,
      expiresAt: issued.expiresAt,
      admin: {
        id: 'adm_super_01',
        email: issued.email,
        name: issued.name,
        role: 'super_admin',
        lastLogin: new Date().toISOString(),
      },
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Admin login failed');
  }
});

app.get('/api/admin/session', async (req, res) => {
  try {
    const admin = await requireExpressAdminAuth(req);
    return res.json({
      success: true,
      authenticated: true,
      admin: {
        id: 'adm_super_01',
        email: admin.email,
        name: admin.name,
        role: 'super_admin',
      },
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Admin session invalid');
  }
});

app.post('/api/admin/logout', (req, res) => {
  res.setHeader(
    'Set-Cookie',
    buildClearCookieHeader(AUTH_COOKIE_NAMES.ADMIN, isSecureRequest(req))
  );
  res.json({ success: true });
});

// GET /api/admin/infrastructure-telemetry
app.get('/api/admin/infrastructure-telemetry', async (req, res) => {
  try {
    await requireExpressAdminAuth(req);
    let businessesList: any[] | undefined = undefined;
    if (req.query.businesses && typeof req.query.businesses === 'string') {
      try {
        businessesList = JSON.parse(req.query.businesses);
      } catch {
        // ignore parse error
      }
    }
    const telemetry = getFullInfrastructureTelemetry(businessesList);
    res.json({ success: true, telemetry });
  } catch (err: any) {
    console.error('[AdminTelemetry] Failed to get telemetry:', err);
    return sendRouteError(res, err, 'Failed to retrieve telemetry');
  }
});

// POST /api/admin/munshi-chat (Dedicated Admin Munshi Natural Language Query Engine)
app.post('/api/admin/munshi-chat', async (req, res) => {
  try {
    await requireExpressAdminAuth(req);
    const { message, language = 'ur', businesses } = req.body;

    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'Message query is required' });
    }
    if (message.length > 4000) {
      return res.status(413).json({ error: 'Message exceeds safety character limit of 4,000 characters' });
    }

    // Step 1: Query local software intent engine (0-cost, instant, guaranteed mathematical precision)
    const localResult = queryAdminMunshiLocal(message, language);
    if (localResult.matched) {
      return res.json({
        reply: localResult.replyText,
        speechSynthesisText: localResult.speechText,
        actionRoute: localResult.actionRoute,
        referencedMetrics: localResult.referencedMetrics,
        source: 'local_engine',
      });
    }

    // Step 2: Query Cloudflare Workers AI (or verified telemetry summary fallback)
    const telemetry = getFullInfrastructureTelemetry(Array.isArray(businesses) ? businesses : undefined);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const fallbackReply = language === 'en'
      ? `System Telemetry Summary: Active Customers: ${telemetry.financialSummary.activeCustomers}, Monthly Subscription Revenue: PKR ${telemetry.financialSummary.subscriptionRevenuePkr.toLocaleString()}, Operational Cost: PKR ${telemetry.financialSummary.totalOperationalCostPkr.toLocaleString()}, Net Profit: PKR ${telemetry.financialSummary.netRemainingAmountPkr.toLocaleString()}. All systems are operating smoothly.`
      : `سسٹم مانیٹر کے مطابق کل فعال کسٹمرز ${telemetry.financialSummary.activeCustomers} ہیں، ماہانہ ریونیو Rs. ${telemetry.financialSummary.subscriptionRevenuePkr.toLocaleString()} اور کل لاگت Rs. ${telemetry.financialSummary.totalOperationalCostPkr.toLocaleString()} ہے۔ خالص منافع Rs. ${telemetry.financialSummary.netRemainingAmountPkr.toLocaleString()} ہے۔`;

    const adminAiResult = await runPlatformAdminMunshiChat({
      ai: runtimeCtx.ai,
      message,
      language,
      telemetrySnapshot: {
        metrics: telemetry.metrics,
        financialSummary: telemetry.financialSummary,
        topCustomers: telemetry.customerQuotas.slice(0, 5),
        alerts: telemetry.alerts,
      },
      fallbackSummaryReply: fallbackReply,
    });

    if (adminAiResult.tokensUsed > 0) {
      recordWorkersAiTelemetry({
        promptLength: message.length,
        inputTokens: Math.ceil(adminAiResult.tokensUsed * 0.75),
        outputTokens: Math.ceil(adminAiResult.tokensUsed * 0.25),
        costPkr: adminAiResult.costPkrEstimated,
        type: 'text',
      });
    }

    res.json({
      reply: adminAiResult.reply,
      speechSynthesisText: adminAiResult.speechSynthesisText,
      source: adminAiResult.source,
      modelUsed: adminAiResult.modelUsed,
    });
  } catch (err: any) {
    console.error('[AdminMunshi] Chat error:', err);
    return sendRouteError(res, err, 'Admin Munshi query failed');
  }
});

// Read-only Business X-Ray / Problem Detector (deterministic; zero LLM tokens)
app.get('/api/ai-munshi/business-xray', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const summary = getComprehensiveReportSummary(businessId);
    const todaySummary = getTodayBusinessSummary(businessId);
    const alerts = getSmartBusinessAlerts(businessId);
    const insights = alerts.map((alert) => ({
      id: alert.id,
      severity: alert.severity,
      title: alert.title,
      detail: alert.description,
      recommendedAction: alert.type === 'low_stock' ? 'Review inventory and create a purchase entry if required.'
        : alert.type === 'customer_udhaar' ? 'Review the customer ledger and send a payment reminder after checking the balance.'
        : alert.type === 'salesman_unsettled' ? 'Reconcile the salesman collection against cash received.'
        : alert.type === 'expiry_wastage' ? 'Verify the affected batch and record wastage only after physical confirmation.'
        : alert.type === 'supplier_payable' ? 'Review supplier ledger and agree a payment plan.'
        : 'Complete the daily closing after counting cash.',
    })).slice(0, 20);
    const high = insights.filter((item) => item.severity === 'high').length;
    const medium = insights.filter((item) => item.severity === 'medium').length;
    res.json({ success: true, generatedAt: new Date().toISOString(), mode: 'deterministic_no_llm',
      summary: { ...summary, ...todaySummary }, health: high ? 'attention_required' : medium ? 'watch' : 'stable',
      counts: { total: insights.length, high, medium, info: insights.length - high - medium }, insights,
      safety: { readOnly: true, actionsExecuted: 0, approvalRequiredForMutations: true },
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Business X-Ray failed');
  }
});

// Express preview notification inbox (Cloudflare production fills this via the hourly Cron Trigger).
app.get('/api/ai-munshi/notifications', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const rows = getDatabase().prepare(`SELECT id, alert_key, alert_type, severity, title, description,
      recommended_action, first_seen_at, last_seen_at, acknowledged_at FROM business_alert_events
      WHERE business_id = ? AND resolved_at IS NULL ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, last_seen_at DESC LIMIT 50`).all(businessId) as Array<{ acknowledged_at: string | null }>;
    res.json({ success: true, notifications: rows, unreadCount: rows.filter((row) => !row.acknowledged_at).length });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch AI Munshi notifications');
  }
});

app.post('/api/ai-munshi/notifications/acknowledge', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const alertIds = Array.isArray(req.body?.alertIds) ? req.body.alertIds.filter((id: unknown) => typeof id === 'string' && id.trim()).slice(0, 50) :
      typeof req.body?.alertId === 'string' && req.body.alertId.trim() ? [req.body.alertId] : [];
    if (!alertIds.length) return res.status(400).json({ success: false, error: 'alertId or alertIds is required' });
    const stmt = getDatabase().prepare('UPDATE business_alert_events SET acknowledged_at = ? WHERE business_id = ? AND id = ? AND resolved_at IS NULL');
    let acknowledgedCount = 0;
    for (const alertId of alertIds) acknowledgedCount += Number(stmt.run(new Date().toISOString(), businessId, alertId).changes || 0);
    res.json({ success: true, acknowledged: acknowledgedCount > 0, acknowledgedCount });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to acknowledge AI Munshi notification');
  }
});

// AI Capabilities & Language Support Matrix Endpoint
app.get('/api/ai-munshi/capabilities', (req, res) => {
  const runtimeCtx = getNodePreviewRuntimeContext();
  res.json({
    success: true,
    ...(runtimeCtx.ai?.getCapabilities() || {}),
  });
});

// GET /api/referrals/dashboard
app.get('/api/referrals/dashboard', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const dashboard = await getReferralDashboard(runtimeCtx.db, businessId);
    res.json({ success: true, dashboard });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch referral dashboard');
  }
});

// POST /api/referrals/apply
app.post('/api/referrals/apply', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { referralCode } = req.body;
    if (!referralCode || typeof referralCode !== 'string') {
      return res.status(400).json({ success: false, error: 'Referral code is required' });
    }
    const runtimeCtx = getNodePreviewRuntimeContext();
    const result = await applyReferralCodeForBusiness(runtimeCtx.db, businessId, referralCode);
    res.json(result);
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to apply referral code');
  }
});

// GET /api/admin/referrals
app.get('/api/admin/referrals', async (req, res) => {
  try {
    await requireExpressAdminAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const data = await getAllReferralRecordsForAdmin(runtimeCtx.db);
    res.json({ success: true, ...data });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch admin referrals');
  }
});

// POST /api/admin/referrals/:id/approve
app.post('/api/admin/referrals/:id/approve', async (req, res) => {
  try {
    await requireExpressAdminAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const result = await approveReferralRewardForAdmin(runtimeCtx.db, req.params.id);
    res.json(result);
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to approve referral reward');
  }
});

// AI Usage Stats Endpoint
app.get('/api/ai-munshi/usage-stats', async (req, res) => {
  try {
    await requireExpressAdminAuth(req);
    const totalCalls = aiUsageHistory.length;
    const totalTokens = aiUsageHistory.reduce((sum, r) => sum + r.tokensEstimated, 0);
    const totalCost = aiUsageHistory.reduce((sum, r) => sum + r.costPkrEstimated, 0);

    res.json({
      totalCalls,
      totalTokens,
      totalCostPkr: Math.round(totalCost * 100) / 100,
      recentUsage: aiUsageHistory.slice(-20).reverse(),
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to retrieve AI usage stats');
  }
});

// =============================================================================
// AI MUNSHI PAPERCLIP DOCUMENT ATTACHMENT ANALYSIS, LIST & ATOMIC COMMIT
// =============================================================================

app.post('/api/ai-munshi/analyze-document', async (req, res) => {
  try {
    const runtimeCtx = getNodePreviewRuntimeContext();
    const ct = req.headers['content-type'] || '';
    let businessId: string;
    let params: {
      filename: string;
      mimeType?: string;
      base64Data: string;
      extractedText?: string;
      previewImageBase64?: string;
      sourceChannel: AttachmentSourceChannel;
      userPrompt?: string;
      language?: string;
      createdBy?: string;
    };

    if (ct.includes('multipart/form-data')) {
      const form = await readMultipartFormData(req);
      const bizOverride = form.get('businessId') ? String(form.get('businessId')) : undefined;
      businessId = await requireExpressBusinessAuth(req, { businessId: bizOverride });
      const file = form.get('file');
      if (!file || typeof (file as Blob).arrayBuffer !== 'function') {
        return res.status(400).json({ error: 'Multipart file field is required' });
      }
      const bytes = new Uint8Array(await (file as Blob).arrayBuffer());
      params = {
        filename: String((file as File).name || form.get('filename') || 'document'),
        mimeType: normalizeMimeType(String((file as File).type || form.get('mimeType') || 'image/jpeg')),
        base64Data: uint8ToBase64(bytes),
        extractedText: form.get('extractedText') ? String(form.get('extractedText')) : undefined,
        previewImageBase64: form.get('previewImageBase64') ? String(form.get('previewImageBase64')) : undefined,
        sourceChannel: String(form.get('sourceChannel') || 'paperclip_document') as AttachmentSourceChannel,
        userPrompt: form.get('userPrompt') ? String(form.get('userPrompt')) : undefined,
        language: form.get('language') ? String(form.get('language')) : 'ur',
        createdBy: form.get('createdBy') ? String(form.get('createdBy')) : 'Owner',
      };
    } else {
      businessId = await requireExpressBusinessAuth(req);
      if (!req.body?.base64Data || typeof req.body.base64Data !== 'string') {
        return res.status(400).json({ error: 'Document base64Data is required' });
      }
      params = {
        filename: String(req.body.filename || 'document'),
        mimeType: req.body.mimeType,
        base64Data: req.body.base64Data,
        extractedText: typeof req.body.extractedText === 'string' ? req.body.extractedText : undefined,
        previewImageBase64: typeof req.body.previewImageBase64 === 'string' ? req.body.previewImageBase64 : undefined,
        sourceChannel: (req.body.sourceChannel || 'paperclip_document') as AttachmentSourceChannel,
        userPrompt: typeof req.body.userPrompt === 'string' ? req.body.userPrompt : undefined,
        language: typeof req.body.language === 'string' ? req.body.language : 'ur',
        createdBy: typeof req.body.createdBy === 'string' ? req.body.createdBy : 'Owner',
      };
    }

    if (!checkRateLimit(`doc_${businessId}`, 25)) {
      return res.status(429).json({ success: false, error: 'Too many document requests. Please wait a minute.' });
    }

    const review = await analyzeDocumentAttachment(runtimeCtx.db, runtimeCtx.storage, runtimeCtx.ai, {
      businessId,
      ...params,
    });
    return res.json({ success: true, review });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to analyze attached document');
  }
});

app.get('/api/ai-munshi/documents', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const limit = parseLimit(req.query.limit, 30, 100);
    const rows = await runtimeCtx.db.queryAll<Record<string, any>>(
      `SELECT id, r2_key, original_filename, mime_type, file_size_bytes, sha256_hash,
              source_channel, document_type, status, linked_entity_type, linked_entity_id,
              duplicate_of_id, created_at, updated_at
       FROM document_attachments
       WHERE business_id = ? AND status != 'deleted'
       ORDER BY created_at DESC LIMIT ?`,
      [businessId, limit]
    );
    res.json({ success: true, documents: rows });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to list attached documents');
  }
});

app.post('/api/ai-munshi/commit-document', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    if (!req.body?.attachmentId || typeof req.body.attachmentId !== 'string') {
      return res.status(400).json({ success: false, error: 'attachmentId is required' });
    }
    const committed = await commitReviewedDocument(runtimeCtx.db, runtimeCtx.storage, businessId, req.body);
    res.json(committed);
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to commit reviewed document');
  }
});

// AI Munshi natural language processing endpoint (Workers AI + Local Deterministic Engine)
app.post('/api/ai-munshi/chat', async (req, res) => {
  try {
    const {
      message,
      language = 'ur-roman',
      businessProfile,
      contextData,
      attachedDocumentContext = null,
      conversationHistory = [],
      stream = false,
    } = req.body;

    if (!message || typeof message !== 'string') {
      return res.status(400).json({ error: 'Message is required' });
    }

    // Protection: Request payload limit (prevent malicious giant prompt injection)
    if (message.length > 4000) {
      return res.status(413).json({ error: 'Message exceeds safety character limit of 4,000 characters' });
    }

    const businessId = await requireExpressBusinessAuth(req);
    const businessName = businessProfile?.businessName || 'Meri Dukaan';

    // Protection: Per-business rate limiting (max 30 calls/min)
    if (!checkRateLimit(businessId, 30)) {
      return res.status(429).json({
        reply: 'Janab, bohot ziada requests ki wajah se thora intezar karein (Rate limit reached).',
        speechSynthesisText: 'Baraye meherbani thora intezar karein.',
        rateLimited: true,
      });
    }

    // Fetch real SQLite database records for AI Munshi
    let dbSummary: any = null;
    try {
      getOrCreateBusiness({
        id: businessId,
        name: businessName,
        businessType: businessProfile?.businessType || 'kiryana',
        ownerName: businessProfile?.ownerName || 'Dukandaar',
        phone: businessProfile?.phone || '03001234567',
        email: businessProfile?.email,
        address: businessProfile?.address,
        country: businessProfile?.country,
        currency: businessProfile?.currency,
        preferredLanguage: businessProfile?.preferredLanguage || language,
      });
      dbSummary = getComprehensiveReportSummary(businessId);
    } catch (e) {
      console.warn('Failed to load dbSummary for AI Munshi:', e);
    }

    const todaySummary = getTodayBusinessSummary(businessId);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const memoryDb = getDatabase();
    const storedMemoryRow = memoryDb.prepare('SELECT rolling_summary, recent_turns_json, long_term_facts_json FROM ai_conversation_memory WHERE business_id = ?').get(businessId) as { rolling_summary?: string; recent_turns_json?: string; long_term_facts_json?: string } | undefined;
    let storedTurns: Array<{ role: 'user' | 'assistant'; content: string; createdAt?: string }> = [];
    try {
      const parsed = JSON.parse(storedMemoryRow?.recent_turns_json || '[]');
      if (Array.isArray(parsed)) storedTurns = parsed.filter((turn) => turn && ['user', 'assistant'].includes(turn.role) && typeof turn.content === 'string').slice(-8);
    } catch { storedTurns = []; }
    const rollingSummary = String(storedMemoryRow?.rolling_summary || '').slice(-1200);
    let storedFacts: string[] = [];
    try { const parsedFacts = JSON.parse(storedMemoryRow?.long_term_facts_json || '[]'); if (Array.isArray(parsedFacts)) storedFacts = parsedFacts.filter((fact) => typeof fact === 'string').slice(-20); } catch { storedFacts = []; }
    const rememberMatch = message.match(/^(?:\/remember|remember that|yaad rakho|یاد رکھو|ياد رکو)\s*[:\-]?\s*(.+)$/i);
    if (rememberMatch?.[1]?.trim()) {
      const fact = String(rememberMatch[1]).trim().slice(0, 240);
      const facts = [...storedFacts.filter((item) => item.toLowerCase() !== fact.toLowerCase()), fact].slice(-20);
      memoryDb.prepare(`INSERT INTO ai_conversation_memory (business_id, rolling_summary, recent_turns_json, long_term_facts_json, updated_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(business_id) DO UPDATE SET long_term_facts_json = excluded.long_term_facts_json, updated_at = excluded.updated_at`)
        .run(businessId, rollingSummary, JSON.stringify(storedTurns), JSON.stringify(facts), new Date().toISOString());
      const reply = language === 'en' ? 'Saved this as a business-specific AI Munshi memory.'
        : language === 'ur-roman' ? 'Ye baat isi dukaan ki AI Munshi memory mein save kar li hai.'
        : language === 'sd' ? 'هيءَ ڳالهه هن دڪان جي اي آءِ منشي يادگيريءَ ۾ محفوظ ڪئي وئي آهي.'
        : language === 'pa' ? 'ਇਹ ਗੱਲ ਇਸ ਦੁਕਾਨ ਦੀ AI ਮੁਨਸ਼ੀ ਯਾਦ ਵਿੱਚ ਸੰਭਾਲ ਲਈ ਗਈ ਹੈ।'
        : language === 'ps' ? 'دا خبره د همدې دوکان د AI منشي په حافظه کې وساتل شوه.'
        : 'یہ بات اسی دکان کی منشی میموری میں محفوظ کر لی گئی ہے.';
      return res.json({ reply, languageDetected: language, actionProposal: null, speechSynthesisText: reply,
        routingSource: 'local_rule_engine', modelUsed: 'local-memory-manager', provider: 'local-rule-engine', tokensUsed: 0, costPkrEstimated: 0, executionSpeedMs: 0 });
    }
    const relevantSummary = rollingSummary && message.toLowerCase().split(/[^a-z\u0600-\u06ff0-9]+/i).filter((word: string) => word.length >= 3).some((word: string) => rollingSummary.toLowerCase().includes(word));
    const queryWords = message.toLowerCase().split(/[^a-z\u0600-\u06ff0-9]+/i).filter((word: string) => word.length >= 3);
    const relevantFacts = storedFacts.filter((fact) => queryWords.some((word) => fact.toLowerCase().includes(word))).slice(0, 5);
    const suppliedHistory = (Array.isArray(conversationHistory) ? conversationHistory : []).filter((turn: any) => !(turn?.role === 'user' && turn?.content === message));
    const memoryHistory = [
      ...(relevantSummary ? [{ role: 'assistant', content: `Relevant earlier business conversation summary: ${rollingSummary}` }] : []),
      ...(relevantFacts.length ? [{ role: 'assistant', content: `Relevant saved shop facts: ${relevantFacts.join(' | ')}` }] : []),
      ...(storedTurns.length ? storedTurns.slice(-5) : suppliedHistory.slice(-5)),
      { role: 'user', content: message },
    ].slice(-8);

    // Optional streaming SSE passthrough when Workers AI is configured and caller requests stream=true
    if (stream === true) {
      const aiStream = await tryStreamPlatformMunshiChat({
        ai: runtimeCtx.ai,
        businessId,
        businessName,
        message,
        language,
        businessProfile,
        contextData,
        attachedDocumentContext,
        conversationHistory: memoryHistory,
        dbSummary,
        todaySummary,
      });

      if (aiStream) {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        const reader = aiStream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) res.write(Buffer.from(value));
        }
        return res.end();
      }
    }

    const result = await runPlatformMunshiChat({
      ai: runtimeCtx.ai,
      businessId,
      businessName,
      message,
      language,
      businessProfile,
      contextData,
      attachedDocumentContext,
      conversationHistory: memoryHistory,
      dbSummary,
      todaySummary,
      lookupCustomerKhata: (qName) => getCustomerKhataByNameOrPhone(businessId, qName),
    });

    try {
      const appendMemoryTurn = (role: 'user' | 'assistant', content: string) => {
        const currentRow = memoryDb.prepare('SELECT rolling_summary, recent_turns_json FROM ai_conversation_memory WHERE business_id = ?').get(businessId) as { rolling_summary?: string; recent_turns_json?: string } | undefined;
        let turns: Array<{ role: 'user' | 'assistant'; content: string; createdAt: string }> = [];
        try { const parsed = JSON.parse(currentRow?.recent_turns_json || '[]'); if (Array.isArray(parsed)) turns = parsed.slice(-8); } catch { turns = []; }
        let summary = String(currentRow?.rolling_summary || '');
        turns.push({ role, content: String(content || '').trim().slice(0, 1200), createdAt: new Date().toISOString() });
        while (turns.length > 8) { const old = turns.shift(); if (old) summary = `${summary}\n${old.role === 'user' ? 'User' : 'Munshi'}: ${old.content.slice(0, 180)}`.trim().slice(-1200); }
        const latestFactsRow = memoryDb.prepare('SELECT long_term_facts_json FROM ai_conversation_memory WHERE business_id = ?').get(businessId) as { long_term_facts_json?: string } | undefined;
        memoryDb.prepare(`INSERT INTO ai_conversation_memory (business_id, rolling_summary, recent_turns_json, long_term_facts_json, updated_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(business_id) DO UPDATE SET rolling_summary = excluded.rolling_summary, recent_turns_json = excluded.recent_turns_json, updated_at = excluded.updated_at`)
          .run(businessId, summary, JSON.stringify(turns), latestFactsRow?.long_term_facts_json || '[]', new Date().toISOString());
      };
      appendMemoryTurn('user', message);
      appendMemoryTurn('assistant', result.reply);
    } catch (memoryError) { console.warn('[AI Munshi] Memory update failed:', memoryError); }

    if (result.tokensUsed > 0) {
      aiUsageHistory.push({
        id: 'ai_' + Date.now(),
        businessId,
        businessName,
        model: result.modelUsed || WORKERS_AI_MODELS.TEXT_PRIMARY,
        promptLength: message.length,
        tokensEstimated: result.tokensUsed,
        costPkrEstimated: result.costPkrEstimated,
        timestamp: new Date().toISOString(),
        success: true,
        routingSource: result.routingSource === 'ai_model_primary' ? 'ai_model_primary' : result.routingSource === 'ai_model_fallback' ? 'ai_model_fallback' : 'rule_fallback',
      });
      if (aiUsageHistory.length > 500) {
        aiUsageHistory.shift();
      }

      recordWorkersAiTelemetry({
        businessId,
        promptLength: message.length,
        inputTokens: Math.ceil(result.tokensUsed * 0.75),
        outputTokens: Math.ceil(result.tokensUsed * 0.25),
        costPkr: result.costPkrEstimated,
        type: 'text',
      });
    }

    return res.json(result);
  } catch (err: any) {
    if (Number(err?.statusCode) === 401 || Number(err?.statusCode) === 403 || Number(err?.statusCode) === 400) {
      return sendRouteError(res, err, 'Authentication or request validation failed');
    }
    console.error('Error in /api/ai-munshi/chat:', err);
    const isUrdu = (req.body?.language || '').includes('ur');
    const safeCustomerMessage = isUrdu
      ? 'جناب، عارضی نیٹ ورک مصروفیت کی وجہ سے سرور رابطہ سست ہے۔ آپ کا کھاتہ اور ڈیٹا بالکل محفوظ ہے۔ براہ کرم کچھ دیر بعد دوبارہ فرمائیں۔'
      : 'Janab, temporary network delay ki wajah se rabta slow hai. Aap ka khata aur records bilkul mehfooz hain. Baraye meherbani thori der baad dobara farmayein.';

    res.json({
      reply: safeCustomerMessage,
      languageDetected: isUrdu ? 'urdu' : 'roman-urdu',
      actionProposal: null,
      speechSynthesisText: safeCustomerMessage,
      routingSource: 'graceful_error_recovery',
      errorClass: (isTemporaryRecoverableError(err) || isTransientAIError(err)) ? 'TEMPORARY_NETWORK_SPIKE' : 'APPLICATION_EXCEPTION',
    });
  }
});

// Phase 3: AI Munshi Action Execution Endpoint (Explicit Confirmation Protected)
app.post('/api/ai-munshi/execute-action', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessOwnerAuth(req, req.body);
    const { action, userApproved = false, createdBy = 'Owner' } = req.body;

    if (!action || typeof action.type !== 'string' || !action.details || typeof action.details !== 'object' || Array.isArray(action.details)) {
      return res.status(400).json({ error: 'Action object with valid type and details is required' });
    }
    const auditId = `aia_${crypto.randomUUID()}`;
    const auditDetails = JSON.stringify(action.details).slice(0, 4000);
    const auditAt = new Date().toISOString();
    const auditDb = getDatabase();
    const idempotencyKey = typeof req.body.idempotencyKey === 'string' && req.body.idempotencyKey.trim()
      ? req.body.idempotencyKey.trim().slice(0, 128) : null;
    if (userApproved !== true) {
      try {
        auditDb.prepare(`INSERT INTO ai_action_audit_logs (id, business_id, action_type, details_json, approved, status, result_message, created_at)
          VALUES (?, ?, ?, ?, 0, 'denied', ?, ?)`).run(auditId, businessId, action.type.slice(0, 80), auditDetails, 'Action blocked: explicit confirmation missing.', auditAt);
      } catch (auditError) { console.error('[AI Munshi] Audit write failed:', auditError); }
      return res.status(403).json({ error: 'Action rejected: User confirmation is strictly required.' });
    }

    if (idempotencyKey) {
      const prior = auditDb.prepare('SELECT status, result_json, result_message FROM ai_action_audit_logs WHERE business_id = ? AND idempotency_key = ?').get(businessId, idempotencyKey) as { status: string; result_json?: string | null; result_message?: string | null } | undefined;
      if (prior) {
        if (prior.status === 'succeeded' && prior.result_json) {
          try { return res.json({ success: true, ...JSON.parse(prior.result_json), idempotentReplay: true }); }
          catch { return res.status(409).json({ error: 'The previous action completed, but its cached result could not be read.' }); }
        }
        return res.status(409).json({ error: prior.status === 'processing' ? 'This action is already processing.' : prior.result_message || 'This action was already attempted; create a new proposal before retrying.' });
      }
      try {
        auditDb.prepare(`INSERT INTO ai_action_audit_logs (id, business_id, action_type, details_json, approved, idempotency_key, status, result_message, created_at)
          VALUES (?, ?, ?, ?, 1, ?, 'processing', 'Action is being processed.', ?)`).run(auditId, businessId, action.type.slice(0, 80), auditDetails, idempotencyKey, auditAt);
      } catch {
        const raced = auditDb.prepare('SELECT status, result_json, result_message FROM ai_action_audit_logs WHERE business_id = ? AND idempotency_key = ?').get(businessId, idempotencyKey) as { status: string; result_json?: string | null; result_message?: string | null } | undefined;
        if (raced?.status === 'succeeded' && raced.result_json) {
          try { return res.json({ success: true, ...JSON.parse(raced.result_json), idempotentReplay: true }); } catch { /* Conflict below. */ }
        }
        return res.status(409).json({ error: raced?.result_message || 'This action is already being processed.' });
      }
    }

    let result: ReturnType<typeof executeAIMunshiAction>;
    try {
      result = executeAIMunshiAction(businessId, { type: action.type, details: action.details, userApproved: true, createdBy });
    } catch (error: any) {
      const failureMessage = String(error?.message || error).slice(0, 500);
      try {
        if (idempotencyKey) auditDb.prepare(`UPDATE ai_action_audit_logs SET status = 'failed', result_message = ? WHERE business_id = ? AND idempotency_key = ?`).run(failureMessage, businessId, idempotencyKey);
        else auditDb.prepare(`INSERT INTO ai_action_audit_logs (id, business_id, action_type, details_json, approved, status, result_message, created_at)
          VALUES (?, ?, ?, ?, 1, 'failed', ?, ?)`).run(auditId, businessId, action.type.slice(0, 80), auditDetails, failureMessage, auditAt);
      } catch (auditError) { console.error('[AI Munshi] Audit write failed:', auditError); }
      throw error;
    }
    try {
      if (idempotencyKey) auditDb.prepare(`UPDATE ai_action_audit_logs SET status = 'succeeded', result_message = ?, result_json = ? WHERE business_id = ? AND idempotency_key = ?`)
        .run(String(result.message || 'Action completed').slice(0, 500), JSON.stringify(result), businessId, idempotencyKey);
      else auditDb.prepare(`INSERT INTO ai_action_audit_logs (id, business_id, action_type, details_json, approved, status, result_message, result_json, created_at)
        VALUES (?, ?, ?, ?, 1, 'succeeded', ?, ?, ?)`).run(auditId, businessId, action.type.slice(0, 80), auditDetails, String(result.message || 'Action completed').slice(0, 500), JSON.stringify(result), auditAt);
    } catch (auditError) { console.error('[AI Munshi] Audit write failed:', auditError); }
    res.json({ success: true, ...result });
  } catch (err: any) {
    console.error('Error executing AI Munshi action:', err);
    return sendRouteError(res, err, 'Failed to execute AI Munshi action');
  }
});

// AI action history for owner review.
app.get('/api/ai-munshi/action-history', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessOwnerAuth(req);
    const actions = getDatabase().prepare(`SELECT id, action_type, approved, status, result_message, created_at
      FROM ai_action_audit_logs WHERE business_id = ? ORDER BY created_at DESC LIMIT 50`).all(businessId);
    res.json({ success: true, actions });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch AI action history');
  }
});

// Phase 3: AI Munshi Customer Khata Query Endpoint
app.post('/api/ai-munshi/query-customer', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { query } = req.body;
    if (!query || typeof query !== 'string' || !query.trim()) {
      return res.status(400).json({ error: 'Query parameter is required' });
    }

    const data = getCustomerKhataByNameOrPhone(businessId, query);
    res.json({ success: true, ...data });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to query customer khata');
  }
});

// Note: Phase 5 Smart Parchi Camera & AI Batch Scanner endpoints are mounted in the dedicated Phase 5 section below.


// Phase 3: Cash Reconciliation & Daily Closing
app.post('/api/financial/reconcile', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { accountType = 'cash', physicalCountPkr, notes, createdBy = 'Owner', autoAdjust = true } = req.body;

    if (!['cash', 'bank', 'easypaisa', 'jazzcash'].includes(String(accountType))) {
      return res.status(400).json({ error: 'Invalid accountType (allowed: cash, bank, easypaisa, jazzcash)' });
    }

    if (physicalCountPkr === undefined || physicalCountPkr === null || !Number.isFinite(Number(physicalCountPkr))) {
      return res.status(400).json({ error: 'Valid finite physicalCountPkr is required' });
    }

    const result = reconcileCashAccount(businessId, {
      accountType,
      physicalCountPkr: Number(physicalCountPkr),
      notes,
      createdBy,
      autoAdjust: Boolean(autoAdjust),
    });

    res.json({ success: true, ...result });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to reconcile account');
  }
});

app.get('/api/financial/reconciliations', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const limit = parseLimit(req.query.limit, 30);
    const history = getReconciliationHistory(businessId, limit);
    res.json({ success: true, history });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch reconciliation history');
  }
});

// Phase 3: Smart Business Alerts
app.get('/api/alerts/smart', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const businessType = req.query.businessType as string | undefined;
    const alerts = getSmartBusinessAlerts(businessId, businessType);
    res.json({ success: true, alerts });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to fetch smart alerts');
  }
});

// Phase 3: Advanced Periodic Reports & WhatsApp Summary
app.get('/api/reports/periodic', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const rawPeriod = String(req.query.period || 'today');
    const allowedPeriods = ['today', 'yesterday', 'this_week', 'this_month', 'custom'];
    if (!allowedPeriods.includes(rawPeriod)) {
      return res.status(400).json({ error: `Invalid period (allowed: ${allowedPeriods.join(', ')})` });
    }
    const startDate = req.query.startDate as string | undefined;
    const endDate = req.query.endDate as string | undefined;

    const report = getAdvancedPeriodicReport(businessId, rawPeriod as any, startDate, endDate);
    res.json({ success: true, report });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to generate periodic report');
  }
});

// Phase 3: Security Shop PIN Authentication
app.post('/api/auth/pin-verify', async (req, res) => {
  try {
    const runtimeCtx = getNodePreviewRuntimeContext();
    const token = extractSessionToken((name) => {
      const val = req.headers[name.toLowerCase()];
      return Array.isArray(val) ? val[0] : (val as string | undefined);
    }, AUTH_COOKIE_NAMES.BUSINESS);

    let businessId = extractRequestedBusinessId(req) || 'biz_default';
    if (token) {
      try {
        const claims = await verifyBusinessRequestAccess(runtimeCtx.db, {
          token,
          secret: getExpressSessionSecret(),
        });
        if (businessId !== 'biz_default' && businessId !== claims.businessId) {
          return res.status(403).json({ success: false, error: 'Forbidden: businessId mismatch with session' });
        }
        businessId = claims.businessId;
      } catch {
        // Token may exist without pinProtected=true; allow pin-verify for requested businessId
      }
    }

    if (!checkRateLimit(`pin_${businessId}`, 10)) {
      return res.status(429).json({ success: false, error: 'Too many PIN attempts. Please wait a minute.' });
    }
    const { pin } = req.body;
    if (!pin || typeof pin !== 'string') {
      return res.status(400).json({ success: false, error: 'Security PIN is required' });
    }

    const result = verifyOrSetShopPin(businessId, pin, false);
    const issued = await issueBusinessSession(runtimeCtx.db, {
      businessId,
      role: 'owner',
      pinProtected: true,
      secret: getExpressSessionSecret(),
    });

    res.setHeader(
      'Set-Cookie',
      buildAuthCookieHeader(issued.sessionToken, {
        cookieName: AUTH_COOKIE_NAMES.BUSINESS,
        isSecure: isSecureRequest(req),
      })
    );
    res.json({
      ...result,
      businessId,
      pinProtected: true,
      sessionToken: issued.sessionToken,
      expiresAt: issued.expiresAt,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'PIN verification failed');
  }
});

app.post('/api/auth/pin-set', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const runtimeCtx = getNodePreviewRuntimeContext();
    const { pin } = req.body;
    if (!pin || typeof pin !== 'string' || pin.trim().length < 4) {
      return res.status(400).json({ success: false, error: 'PIN must be at least 4 characters' });
    }

    const result = verifyOrSetShopPin(businessId, pin, true);
    await revokeUnpinnedSessions(runtimeCtx.db, businessId);
    const issued = await issueBusinessSession(runtimeCtx.db, {
      businessId,
      role: 'owner',
      pinProtected: true,
      secret: getExpressSessionSecret(),
    });

    res.setHeader(
      'Set-Cookie',
      buildAuthCookieHeader(issued.sessionToken, {
        cookieName: AUTH_COOKIE_NAMES.BUSINESS,
        isSecure: isSecureRequest(req),
      })
    );
    res.json({
      ...result,
      businessId,
      pinProtected: true,
      sessionToken: issued.sessionToken,
      expiresAt: issued.expiresAt,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to set security PIN');
  }
});

// Phase 3: Offline Synchronization Batch Processor
app.post('/api/sync/batch', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { items = [] } = req.body;
    if (!Array.isArray(items)) {
      return res.status(400).json({ success: false, error: 'items must be an array' });
    }
    if (items.length > 100) {
      return res.status(400).json({ success: false, error: 'Maximum 100 items allowed per sync batch' });
    }
    const result = processOfflineSyncBatch(businessId, items);
    res.json({ success: true, ...result });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to process sync batch');
  }
});

// =============================================================================
// PHASE 5: SMART PARCHI CAMERA + WORKERS AI VISION ENGINE
// =============================================================================

// Single Parchi / Receipt Scanner Endpoint (Workers AI Vision)
app.post(['/api/ai/scan-receipt', '/api/ai/scan-parchi'], async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    if (!checkRateLimit(`vision_${businessId}`, 20)) {
      return res.status(429).json({ success: false, error: 'Too many receipt scan requests. Please wait a minute.' });
    }

    const { imageBase64, mimeType = 'image/jpeg', language = 'ur' } = req.body;
    if (!imageBase64 || typeof imageBase64 !== 'string') {
      return res.status(400).json({ success: false, error: 'Image base64 data is required' });
    }

    const runtimeCtx = getNodePreviewRuntimeContext();
    const result = await runPlatformReceiptScan({
      ai: runtimeCtx.ai,
      imageBase64,
      mimeType,
      language,
    });

    if (!result.offlineFallback) {
      const usage = estimateTokensAndCostPkr(1200, JSON.stringify(result).length);
      recordWorkersAiTelemetry({
        businessId,
        promptLength: 1200,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        costPkr: usage.costPkr,
        type: 'image_ocr',
      });
    }

    const responsePayload = {
      success: true,
      data: {
        ...result,
        vendorName: result.partyName || result.vendorName || 'نامعلوم پارٹی',
        customerName: result.billType === 'sale' ? (result.partyName || result.customerName || 'عام گاہک') : null,
        totalAmount: result.grandTotal !== undefined ? result.grandTotal : result.totalAmount,
      },
    };

    res.json(responsePayload);
  } catch (err: any) {
    console.error('Error scanning single parchi:', err);
    res.status(500).json({ success: false, error: err.message || 'Failed to scan parchi' });
  }
});

// Batch Parchi Scanner Endpoint (5-8+ bills from Camera / Gallery / WhatsApp)
app.post('/api/ai/scan-receipt-batch', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    if (!checkRateLimit(`vision_${businessId}`, 20)) {
      return res.status(429).json({ success: false, error: 'Too many batch scan requests. Please wait a minute.' });
    }

    const { images = [] } = req.body;
    if (!Array.isArray(images) || images.length === 0) {
      return res.status(400).json({ success: false, error: 'Images array is required for batch scanning.' });
    }
    if (images.length > 15) {
      return res.status(400).json({ success: false, error: 'Maximum 15 images allowed per batch.' });
    }

    const runtimeCtx = getNodePreviewRuntimeContext();
    const results: any[] = [];

    for (let i = 0; i < images.length; i++) {
      const img = images[i];
      const imgId = img.id || `parchi_${i + 1}_${Date.now()}`;

      try {
        if (!img.imageBase64) {
          results.push({
            id: imgId,
            success: false,
            error: 'No image data provided',
            warnings: ['پرچی کی تصویر موصول نہیں ہوئی'],
          });
          continue;
        }

        const parsed = await runPlatformReceiptScan({
          ai: runtimeCtx.ai,
          imageBase64: img.imageBase64,
          mimeType: img.mimeType || 'image/jpeg',
        });

        if (!parsed.offlineFallback) {
          recordWorkersAiTelemetry({
            businessId,
            promptLength: 1200,
            inputTokens: 900,
            outputTokens: 300,
            type: 'image_ocr',
          });
        }

        results.push({
          id: imgId,
          success: true,
          ...parsed,
          vendorName: parsed.partyName || parsed.vendorName || `سپلائر پرچی #${i + 1}`,
          customerName: parsed.billType === 'sale' ? (parsed.partyName || 'عام گاہک') : null,
          totalAmount: parsed.grandTotal !== undefined ? parsed.grandTotal : parsed.totalAmount,
        });
      } catch (e: any) {
        console.warn(`Error scanning batch parchi ${i + 1}:`, e);
        results.push({
          id: imgId,
          success: false,
          error: e.message || 'Failed to scan parchi',
          warnings: [`پرچی #${i + 1} پڑھنے میں مسئلہ پیش آیا: ${e.message}`],
          billType: 'purchase',
          partyName: `پرچی #${i + 1} (خراب کوالٹی)`,
          date: new Date().toISOString().split('T')[0],
          invoiceNumber: `ERR-${i + 1}`,
          items: [],
          grandTotal: 0,
        });
      }
    }

    res.json({
      success: true,
      count: results.length,
      results,
    });
  } catch (err: any) {
    return sendRouteError(res, err, 'Failed to process batch receipts');
  }
});

// Save Approved Batch or Single Parsed Bills
app.post('/api/ai/save-parsed-bills', async (req, res) => {
  try {
    const businessId = await requireExpressBusinessAuth(req);
    const { bills = [], approvedBy = 'Owner' } = req.body;

    if (!Array.isArray(bills) || bills.length === 0) {
      return res.status(400).json({ success: false, error: 'Bills array is required.' });
    }
    if (bills.length > 50) {
      return res.status(400).json({ success: false, error: 'Maximum 50 bills allowed per batch.' });
    }

    const savedResults = saveApprovedParsedBills(businessId, bills, approvedBy);
    res.json({
      success: true,
      message: `${savedResults.length} پرچیاں کھاتے اور اسٹاک میں کامیابی سے درج کر دی گئیں۔`,
      savedCount: savedResults.length,
      results: savedResults,
    });
  } catch (err: any) {
    console.error('Error in POST /api/ai/save-parsed-bills:', err);
    return sendRouteError(res, err, 'Failed to save parsed bills');
  }
});

export { app };

// Start server with Vite middleware in dev or static files in prod
export async function startServer() {
  const distPath = path.join(process.cwd(), 'dist');
  const hasDist = fs.existsSync(path.join(distPath, 'index.html'));
  const isDev = process.env.NODE_ENV === 'development' || (!hasDist && process.env.NODE_ENV !== 'production');

  if (isDev) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  return app.listen(PORT, '0.0.0.0', () => {
    console.log(`AsaniBiz server running on http://0.0.0.0:${PORT}`);
  });
}

const isTestMode = process.env.ASANIBIZ_NO_LISTEN === '1';
if (!isTestMode) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
  });
}
