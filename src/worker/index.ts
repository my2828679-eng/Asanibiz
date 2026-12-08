import { createCloudflareRuntimeContext, D1DatabaseAdapter } from './adapters.ts';
import {
  checkSharedRateLimit,
  estimateTokensAndCostPkr,
  runPlatformAdminMunshiChat,
  runPlatformMunshiChat,
  runPlatformReceiptScan,
  tryStreamPlatformMunshiChat,
  WORKERS_AI_MODELS,
  type BusinessDbSummarySnapshot,
  type CustomerKhataLookupResult,
  type TodaySummarySnapshot,
} from '../platform/aiService.ts';
import type { WorkerEnv, WorkerExecutionContext } from './types.ts';
import type { PlatformDatabase, PlatformRuntimeContext } from '../platform/contracts.ts';
import {
  HttpStatusError,
  createCustomer,
  createExpense,
  createProduct,
  createProductVariant,
  createPurchase,
  createSale,
  createSupplier,
  ensureBusinessExists,
  generateId,
  getBusinessProfile,
  getCustomers,
  getExpenses,
  getFinancialAccounts,
  getFinancialTransactions,
  getKhataTransactions,
  getProducts,
  getProductVariants,
  getPurchases,
  getSales,
  getSuppliers,
  isNonNegativeFinite,
  isPositiveFinite,
  paisaToPkr,
  recordCustomerPaymentWithAccount,
  recordFinancialTransaction,
  recordSupplierPaymentWithAccount,
  transferBetweenAccounts,
  updateBusinessProfile,
  updateProduct,
  adjustStock,
  verifyOrSetShopPin,
} from '../platform/workerRepoCore.ts';
import {
  AUTH_COOKIE_NAMES,
  buildAuthCookieHeader,
  buildClearCookieHeader,
  extractSessionToken,
  resolveSessionSecret,
  sha256Hex,
} from '../platform/authCrypto.ts';
import {
  issueAdminSession,
  issueBusinessSession,
  revokeBusinessSession,
  revokeUnpinnedSessions,
  verifyAdminRequestAccess,
  verifyBusinessRequestAccess,
  verifyStoredPinHash,
} from '../platform/sessionService.ts';
import {
  assertValidStorageKeyForBusiness,
  decodeBase64OrDataUrl,
  normalizeMimeType,
  storeBusinessAttachment,
  type AttachmentDocType,
  type AttachmentSourceChannel,
} from '../platform/storageService.ts';
import {
  analyzeDocumentAttachment,
  commitReviewedDocument,
  exportBusinessBackup,
  restoreBusinessBackup,
} from '../platform/documentService.ts';
import {
  createAsset,
  createCommission,
  createLiability,
  createSalesman,
  createStaff,
  createTransportTrip,
  deleteSpecializedToolEntry,
  getAssets,
  getCommissions,
  getLiabilities,
  getLiabilityPayments,
  getReturns,
  getSalesmanReport,
  getSalesmen,
  getSpecializedToolEntries,
  getStaffList,
  getStaffTransactions,
  getTransportSummary,
  getTransportTrips,
  payCommission,
  payoutSalesmanCommission,
  receiveCommission,
  recordLiabilityPayment,
  recordPurchaseReturn,
  recordSaleReturn,
  recordSalesmanRecovery,
  recordSpecializedWastage,
  recordStaffTransaction,
  saveSpecializedToolEntry,
  settleSalesmanCash,
  updateAssetValue,
} from '../platform/workerRepoModules.ts';
import {
  executeAIMunshiAction,
  getAdvancedPeriodicReport,
  getComprehensiveReportSummary,
  getCustomerKhataByNameOrPhone,
  getReconciliationHistory,
  getSmartBusinessAlerts,
  getTodayBusinessSummary,
  getWorkerInfrastructureTelemetry,
  processOfflineSyncBatch,
  reconcileCashAccount,
  saveApprovedParsedBills,
} from '../platform/workerRepoReports.ts';

/**
 * Cloudflare Worker Entrypoint for AsaniBiz Production Runtime.
 * Strictly Web-Standard APIs (Fetch Request/Response, D1, R2, Workers AI, WebCrypto).
 * Zero Node.js built-ins, Google AI SDK, or Firebase dependencies.
 * Full 66-route parity with server.ts.
 */

interface WorkerAIUsageRecord {
  id: string;
  businessId: string;
  businessName: string;
  model: string;
  promptLength: number;
  tokensEstimated: number;
  costPkrEstimated: number;
  timestamp: string;
  success: boolean;
  routingSource: string;
}

const workerAiUsageHistory: WorkerAIUsageRecord[] = [];
const BUSINESS_ID_REGEX = /^[a-zA-Z0-9_-]{3,64}$/;

function recordWorkerAiUsage(record: WorkerAIUsageRecord): void {
  workerAiUsageHistory.push(record);
  if (workerAiUsageHistory.length > 500) {
    workerAiUsageHistory.shift();
  }
}

function jsonResponse(payload: unknown, status: number = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-AsaniBiz-Runtime': 'cloudflare-worker',
      ...(extraHeaders || {}),
    },
  });
}

function parseLimit(raw: string | null, fallback: number = 100, max: number = 500): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.floor(n));
}

function extractRequestedBusinessId(request: Request, body?: Record<string, unknown>): string | null {
  const url = new URL(request.url);
  const headerId = request.headers.get('x-business-id');
  const queryId = url.searchParams.get('businessId');
  const bodyProfile = body?.businessProfile as Record<string, unknown> | undefined;
  const bodyId =
    (typeof body?.businessId === 'string' && body.businessId) ||
    (typeof bodyProfile?.id === 'string' && bodyProfile.id) ||
    null;

  const raw = headerId || queryId || bodyId;
  if (!raw || !String(raw).trim()) return null;
  const candidate = String(raw).trim();
  if (!BUSINESS_ID_REGEX.test(candidate)) {
    throw new HttpStatusError(
      'Invalid x-business-id header (allowed: 3-64 alphanumeric, underscore, or hyphen characters)',
      400
    );
  }
  return candidate;
}

async function requireWorkerBusinessAuth(
  request: Request,
  db: PlatformDatabase,
  sessionSecret: string,
  body?: Record<string, unknown>
): Promise<string> {
  const requestedBusinessId = extractRequestedBusinessId(request, body);
  const token = extractSessionToken((name) => request.headers.get(name), AUTH_COOKIE_NAMES.BUSINESS);
  const claims = await verifyBusinessRequestAccess(db, {
    token,
    requestedBusinessId,
    secret: sessionSecret,
  });
  return claims.businessId;
}

async function requireWorkerBusinessOwnerAuth(
  request: Request,
  db: PlatformDatabase,
  sessionSecret: string,
  body?: Record<string, unknown>
): Promise<string> {
  const requestedBusinessId = extractRequestedBusinessId(request, body);
  const token = extractSessionToken((name) => request.headers.get(name), AUTH_COOKIE_NAMES.BUSINESS);
  const claims = await verifyBusinessRequestAccess(db, { token, requestedBusinessId, secret: sessionSecret });
  if (claims.role !== 'owner') throw new HttpStatusError('Only the shop owner can approve AI Munshi actions.', 403);
  return claims.businessId;
}

async function requireWorkerAdminAuth(request: Request, sessionSecret: string) {
  const token = extractSessionToken((name) => request.headers.get(name), AUTH_COOKIE_NAMES.ADMIN);
  return verifyAdminRequestAccess(token, sessionSecret);
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function sendWorkerError(err: unknown, fallbackMessage: string): Response {
  const message = err instanceof Error ? err.message : fallbackMessage;
  const anyErr = err as { statusCode?: number; pinRequired?: boolean } | null;
  if (err instanceof HttpStatusError || (anyErr && typeof anyErr.statusCode === 'number' && anyErr.statusCode >= 400 && anyErr.statusCode < 600)) {
    const status = err instanceof HttpStatusError ? err.statusCode : (anyErr!.statusCode as number);
    return jsonResponse(
      {
        success: false,
        error: message,
        ...(anyErr?.pinRequired ? { pinRequired: true } : {}),
        runtime: 'cloudflare-worker',
      },
      status
    );
  }

  let statusCode = 500;
  if (message.includes('Ghalat PIN') || message.includes('Wrong PIN')) {
    statusCode = 401;
  } else if (message.includes('blocked:') || message.includes('rejected:')) {
    statusCode = 403;
  } else if (message.includes('not found') || message.includes('nahi mila') || message.includes('nahi mili')) {
    statusCode = 404;
  } else if (message.includes('UNIQUE constraint failed') || message.includes('already exists') || message.includes('already voided')) {
    statusCode = 409;
  } else if (
    message.includes('required') ||
    message.includes('Invalid') ||
    message.includes('must be') ||
    message.includes('must contain') ||
    message.includes('CHECK constraint failed') ||
    message.includes('Security PIN') ||
    message.includes('Insufficient')
  ) {
    statusCode = 400;
  }

  return jsonResponse({ success: false, error: message || fallbackMessage, runtime: 'cloudflare-worker' }, statusCode);
}

async function readJsonBody(request: Request): Promise<Record<string, any>> {
  try {
    const data = await request.json();
    return data && typeof data === 'object' ? (data as Record<string, any>) : {};
  } catch {
    return {};
  }
}

async function getWorkerBusinessDbSummary(
  db: PlatformDatabase,
  businessId: string
): Promise<{ dbSummary: BusinessDbSummarySnapshot; todaySummary: TodaySummarySnapshot }> {
  // Reuse the comprehensive ledger report so AI Munshi sees actual COGS, salaries,
  // transport, commissions, liabilities, and net worth rather than treating purchases as COGS.
  const [report, today] = await Promise.all([
    getComprehensiveReportSummary(db, businessId),
    getTodayBusinessSummary(db, businessId),
  ]);

  const dbSummary: BusinessDbSummarySnapshot = {
    totalLiquidCashPkr: report.totalLiquidCashPkr,
    accounts: report.accounts.map((account) => ({ name: account.name, type: account.type, balancePkr: account.balancePkr })),
    totalSalesPkr: report.totalSalesPkr,
    totalSalesCount: report.totalSalesCount,
    totalCogsPkr: report.totalCogsPkr,
    grossProfitPkr: report.grossProfitPkr,
    totalPurchasesPkr: report.totalPurchasesPkr,
    totalCustomerUdhaarPkr: report.totalCustomerUdhaarPkr,
    totalSupplierPayablePkr: report.totalSupplierPayablePkr,
    totalOperatingExpensesPkr: report.totalOperatingExpensesPkr,
    totalStaffSalariesPaidPkr: report.totalStaffSalariesPaidPkr,
    totalStaffAdvancesActivePkr: report.totalStaffAdvancesActivePkr,
    totalCommissionPaidPkr: report.totalCommissionPaidPkr,
    totalCommissionEarnedPkr: report.totalCommissionEarnedPkr,
    totalCommissionPayablePkr: report.totalCommissionPayablePkr,
    totalTransportCostPkr: report.totalTransportCostPkr,
    totalStockValuePkr: report.totalStockValuePkr,
    totalFixedAssetsValuePkr: report.totalFixedAssetsValuePkr,
    totalLiabilitiesRemainingPkr: report.totalLiabilitiesRemainingPkr,
    netProfitPkr: report.netProfitPkr,
    netWorthPkr: report.netWorthPkr,
  };

  const todaySummary: TodaySummarySnapshot = {
    todaySalesPkr: today.todaySalesPkr,
    todaySalesCount: today.todaySalesCount,
    todayExpensesPkr: today.todayExpensesPkr,
    todayGrossProfitPkr: today.todayGrossProfitPkr,
    todayNetProfitPkr: today.todayNetProfitPkr,
    totalCustomerUdhaarPkr: today.totalCustomerUdhaarPkr,
    totalLiquidCashPkr: today.totalLiquidCashPkr,
  };

  return { dbSummary, todaySummary };
}

type BusinessXrayReadOnlyTool = 'business_summary' | 'smart_alerts' | 'inventory_snapshot';
const MAX_READ_ONLY_AGENT_STEPS = 5;

/**
 * Bounded ReAct-style tool runner. Each step executes one allow-listed read-only tool,
 * records its observation, and then proceeds. It cannot write business data or call eval.
 */
async function runBusinessXrayReadOnlyAgent(db: PlatformDatabase, businessId: string) {
  const plan: BusinessXrayReadOnlyTool[] = ['business_summary', 'smart_alerts', 'inventory_snapshot'];
  const observations: Record<string, unknown> = {};
  let stepsExecuted = 0;
  for (const toolName of plan.slice(0, MAX_READ_ONLY_AGENT_STEPS)) {
    stepsExecuted += 1;
    switch (toolName) {
      case 'business_summary':
        observations.business_summary = await getWorkerBusinessDbSummary(db, businessId);
        break;
      case 'smart_alerts':
        observations.smart_alerts = await getSmartBusinessAlerts(db, businessId);
        break;
      case 'inventory_snapshot':
        observations.inventory_snapshot = await db.queryAll<{
          id: string; name: string; current_stock: number; low_stock_threshold: number;
          purchase_price_paisa: number; selling_price_paisa: number; unit: string; created_at: string;
          last_movement_at: string | null; last_recorded_stock: number | null;
        }>(`SELECT p.id, p.name, p.current_stock, p.low_stock_threshold, p.purchase_price_paisa,
            p.selling_price_paisa, p.unit, p.created_at,
            (SELECT sm.created_at FROM stock_movements sm WHERE sm.business_id = p.business_id AND sm.product_id = p.id ORDER BY sm.created_at DESC LIMIT 1) AS last_movement_at,
            (SELECT sm.new_stock FROM stock_movements sm WHERE sm.business_id = p.business_id AND sm.product_id = p.id ORDER BY sm.created_at DESC LIMIT 1) AS last_recorded_stock
          FROM products p WHERE p.business_id = ? AND p.is_active = 1`, [businessId]);
        break;
    }
  }
  return {
    stepsExecuted,
    summary: observations.business_summary as Awaited<ReturnType<typeof getWorkerBusinessDbSummary>>,
    alerts: observations.smart_alerts as Awaited<ReturnType<typeof getSmartBusinessAlerts>>,
    products: observations.inventory_snapshot as Array<{
      id: string; name: string; current_stock: number; low_stock_threshold: number;
      purchase_price_paisa: number; selling_price_paisa: number; unit: string; created_at: string;
      last_movement_at: string | null; last_recorded_stock: number | null;
    }>,
  };
}

interface AIMunshiStoredTurn { role: 'user' | 'assistant'; content: string; createdAt: string; }
interface AIMunshiStoredMemory { rollingSummary: string; recentTurns: AIMunshiStoredTurn[]; longTermFacts: string[]; }

async function getAIMunshiStoredMemory(db: PlatformDatabase, businessId: string): Promise<AIMunshiStoredMemory> {
  const row = await db.queryFirst<{ rolling_summary: string; recent_turns_json: string; long_term_facts_json: string }>(
    'SELECT rolling_summary, recent_turns_json, long_term_facts_json FROM ai_conversation_memory WHERE business_id = ?', [businessId]);
  let recentTurns: AIMunshiStoredTurn[] = [];
  try {
    const parsed = JSON.parse(row?.recent_turns_json || '[]');
    if (Array.isArray(parsed)) recentTurns = parsed.filter((item) => item && ['user', 'assistant'].includes(item.role) && typeof item.content === 'string').slice(-8);
  } catch { recentTurns = []; }
  let longTermFacts: string[] = [];
  try { const parsed = JSON.parse(row?.long_term_facts_json || '[]'); if (Array.isArray(parsed)) longTermFacts = parsed.filter((item) => typeof item === 'string').map((item) => item.slice(0, 240)).slice(-20); } catch { longTermFacts = []; }
  return { rollingSummary: String(row?.rolling_summary || '').slice(-1200), recentTurns, longTermFacts };
}

async function appendAIMunshiStoredTurn(db: PlatformDatabase, businessId: string, role: 'user' | 'assistant', content: string): Promise<void> {
  const memory = await getAIMunshiStoredMemory(db, businessId);
  const turns = [...memory.recentTurns, { role, content: String(content || '').trim().slice(0, 1200), createdAt: new Date().toISOString() }].filter((turn) => turn.content);
  let rollingSummary = memory.rollingSummary;
  while (turns.length > 8) {
    const old = turns.shift();
    if (old) rollingSummary = `${rollingSummary}\n${old.role === 'user' ? 'User' : 'Munshi'}: ${old.content.slice(0, 180)}`.trim().slice(-1200);
  }
  await db.execute(`INSERT INTO ai_conversation_memory (business_id, rolling_summary, recent_turns_json, long_term_facts_json, updated_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(business_id) DO UPDATE SET
      rolling_summary = excluded.rolling_summary, recent_turns_json = excluded.recent_turns_json, long_term_facts_json = excluded.long_term_facts_json, updated_at = excluded.updated_at`,
    [businessId, rollingSummary, JSON.stringify(turns), JSON.stringify(memory.longTermFacts), new Date().toISOString()]);
}

function isRelevantAIMunshiSummary(summary: string, message: string): boolean {
  if (!summary) return false;
  const words = message.toLowerCase().split(/[^a-z\u0600-\u06ff0-9]+/i).filter((word) => word.length >= 3);
  return !words.length || words.some((word) => summary.toLowerCase().includes(word));
}

async function rememberAIMunshiFact(db: PlatformDatabase, businessId: string, fact: string): Promise<void> {
  const memory = await getAIMunshiStoredMemory(db, businessId);
  const clean = fact.trim().slice(0, 240);
  const facts = [...memory.longTermFacts.filter((item) => item.toLowerCase() !== clean.toLowerCase()), clean].slice(-20);
  await db.execute(`INSERT INTO ai_conversation_memory (business_id, rolling_summary, recent_turns_json, long_term_facts_json, updated_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(business_id) DO UPDATE SET
      rolling_summary = excluded.rolling_summary, recent_turns_json = excluded.recent_turns_json,
      long_term_facts_json = excluded.long_term_facts_json, updated_at = excluded.updated_at`,
    [businessId, memory.rollingSummary, JSON.stringify(memory.recentTurns), JSON.stringify(facts), new Date().toISOString()]);
}

function getRelevantAIMunshiFacts(facts: string[], message: string): string[] {
  const words = message.toLowerCase().split(/[^a-z\u0600-\u06ff0-9]+/i).filter((word) => word.length >= 3);
  if (!words.length) return [];
  return facts.filter((fact) => words.some((word) => fact.toLowerCase().includes(word))).slice(0, 5);
}

async function lookupWorkerCustomerKhata(
  db: PlatformDatabase,
  businessId: string,
  query: string
): Promise<CustomerKhataLookupResult> {
  const data = await getCustomerKhataByNameOrPhone(db, businessId, query);
  if (!data.customer) {
    return { customer: null, balancePkr: 0, recentTransactions: [] };
  }
  return {
    customer: {
      id: data.customer.id,
      name: data.customer.name,
      phone: data.customer.phone,
    },
    balancePkr: data.balancePkr,
    recentTransactions: data.recentTransactions.map((t) => ({
      amountPkr: t.amountPkr,
      type: t.type,
      date: t.date,
    })),
  };
}

async function runProactiveBusinessMonitor(db: PlatformDatabase): Promise<{ businessesScanned: number; activeAlerts: number }> {
  const businesses = await db.queryAll<{ id: string; business_type?: string }>('SELECT id, business_type FROM businesses');
  const now = new Date().toISOString();
  let activeAlerts = 0;
  for (const business of businesses) {
    const businessId = String(business.id);
    const baseAlerts = await getSmartBusinessAlerts(db, businessId, business.business_type);
    const products = await db.queryAll<{ id: string; name: string; current_stock: number; purchase_price_paisa: number; selling_price_paisa: number; unit: string; created_at: string; last_movement_at: string | null; last_recorded_stock: number | null }>(
      `SELECT p.id, p.name, p.current_stock, p.purchase_price_paisa, p.selling_price_paisa, p.unit, p.created_at,
        (SELECT sm.created_at FROM stock_movements sm WHERE sm.business_id = p.business_id AND sm.product_id = p.id ORDER BY sm.created_at DESC LIMIT 1) AS last_movement_at,
        (SELECT sm.new_stock FROM stock_movements sm WHERE sm.business_id = p.business_id AND sm.product_id = p.id ORDER BY sm.created_at DESC LIMIT 1) AS last_recorded_stock
       FROM products p WHERE p.business_id = ? AND p.is_active = 1`, [businessId]);
    const deadStockCutoff = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() - 30 * 86400000));
    const productAlerts = products.flatMap((product) => {
      const found: Array<{ id: string; type: string; severity: 'high' | 'medium'; title: string; description: string }> = [];
      if (product.current_stock > 0 && product.selling_price_paisa < product.purchase_price_paisa) found.push({
        id: `xray_price_loss_${product.id}`, type: 'pricing_loss', severity: 'high', title: 'ممکنہ نقصان والی قیمت',
        description: `${product.name}: فروخت کی قیمت خرید لاگت سے کم ہے۔` });
      if (product.current_stock > 0 && product.purchase_price_paisa > 0 && product.selling_price_paisa >= product.purchase_price_paisa) {
        const margin = ((product.selling_price_paisa - product.purchase_price_paisa) / product.selling_price_paisa) * 100;
        if (margin <= 5) found.push({ id: `xray_thin_margin_${product.id}`, type: 'thin_margin', severity: 'medium', title: 'پروڈکٹ کا منافع بہت کم ہے',
          description: `${product.name}: ریکارڈ شدہ فی آئٹم مارجن تقریباً ${margin.toFixed(1)}% ہے۔` });
      }
      if (product.current_stock > 0 && product.last_recorded_stock !== null && Math.abs(Number(product.last_recorded_stock) - Number(product.current_stock)) > 0.0001) found.push({
        id: `xray_stock_mismatch_${product.id}`, type: 'stock_mismatch', severity: 'high', title: 'اسٹاک ریکارڈ میں فرق',
        description: `${product.name}: موجودہ اسٹاک اور آخری اسٹاک موومنٹ کا بیلنس مختلف ہے۔` });
      const lastActivity = product.last_movement_at || product.created_at;
      const lastActivityLocalDate = lastActivity ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(lastActivity)) : '';
      if (product.current_stock > 0 && lastActivityLocalDate && lastActivityLocalDate < deadStockCutoff) found.push({
        id: `xray_dead_stock_${product.id}`, type: 'dead_stock', severity: 'medium', title: 'ممکنہ سست اسٹاک',
        description: `${product.name}: ${product.current_stock} ${product.unit} موجود ہیں؛ آخری موومنٹ 30 دن سے پرانی ہے۔` });
      return found;
    });
    const pakistanToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const recentDate = new Date(`${pakistanToday}T12:00:00.000Z`);
    const day = (n: number) => { const d = new Date(recentDate); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
    const creditTrend = await db.queryAll<{ period: string; net_credit_paisa: number }>(
      `SELECT CASE WHEN date(created_at, '+5 hours') >= ? THEN 'recent' ELSE 'previous' END AS period,
        SUM(CASE WHEN type = 'credit_given' THEN amount_paisa WHEN type = 'payment_received' THEN -amount_paisa ELSE 0 END) AS net_credit_paisa
       FROM khata_transactions WHERE business_id = ? AND party_type = 'customer' AND is_voided = 0
         AND date(created_at, '+5 hours') >= ? AND date(created_at, '+5 hours') < ? GROUP BY period`,
      [day(6), businessId, day(13), day(-1)]);
    const recentNetCredit = Number(creditTrend.find((r) => r.period === 'recent')?.net_credit_paisa || 0);
    const previousNetCredit = Number(creditTrend.find((r) => r.period === 'previous')?.net_credit_paisa || 0);
    const marginTrend = await db.queryAll<{ period: string; revenue_paisa: number; cogs_paisa: number }>(
      `SELECT CASE WHEN date(period_sales.created_at, '+5 hours') >= ? THEN 'recent' ELSE 'previous' END AS period,
        COALESCE(SUM(period_sales.revenue_paisa), 0) AS revenue_paisa, COALESCE(SUM(period_sales.cogs_paisa), 0) AS cogs_paisa
       FROM (SELECT s.id, s.created_at, s.total_amount_paisa AS revenue_paisa,
          COALESCE(SUM(si.quantity * si.purchase_price_paisa), 0) AS cogs_paisa
         FROM sales s LEFT JOIN sale_items si ON si.sale_id = s.id AND si.business_id = s.business_id
         WHERE s.business_id = ? AND s.is_voided = 0 AND date(s.created_at, '+5 hours') >= ? AND date(s.created_at, '+5 hours') < ?
         GROUP BY s.id) AS period_sales GROUP BY period`, [day(6), businessId, day(13), day(-1)]);
    const getMargin = (period: string) => { const row = marginTrend.find((item) => item.period === period); return row && row.revenue_paisa > 0 ? ((row.revenue_paisa - row.cogs_paisa) / row.revenue_paisa) * 100 : null; };
    const currentMargin = getMargin('recent'); const previousMargin = getMargin('previous');
    if (currentMargin !== null && previousMargin !== null && previousMargin - currentMargin >= 5) productAlerts.push({
      id: 'xray_margin_decline_7d', type: 'margin_decline', severity: 'high', title: 'مجموعی منافع کا مارجن کم ہوا ہے',
      description: `تازہ سات دن کا مارجن ${currentMargin.toFixed(1)}% ہے، جو پچھلے سات دن سے کم ہے۔` });
    if (recentNetCredit > 500000 && recentNetCredit > previousNetCredit * 1.25) productAlerts.push({
      id: 'xray_credit_risk_rising', type: 'credit_risk_rising', severity: 'high', title: 'گاہکوں کا ادھار تیزی سے بڑھ رہا ہے',
      description: 'گزشتہ سات دنوں میں نیا خالص ادھار پچھلے سات دنوں کے مقابلے میں نمایاں بڑھا ہے۔' });
    const alerts = [...baseAlerts, ...productAlerts];
    const existingActive = await db.queryAll<{ alert_key: string }>(
      'SELECT alert_key FROM business_alert_events WHERE business_id = ? AND resolved_at IS NULL', [businessId]);
    const currentKeys = new Set(alerts.map((alert) => alert.id));
    for (const existing of existingActive) {
      if (!currentKeys.has(existing.alert_key)) {
        await db.execute('UPDATE business_alert_events SET resolved_at = ? WHERE business_id = ? AND alert_key = ? AND resolved_at IS NULL',
          [now, businessId, existing.alert_key]);
      }
    }
    for (const alert of alerts) {
      const recommendedAction = alert.type === 'low_stock' ? 'اسٹاک چیک کریں؛ ضرورت ہو تو خریداری درج کریں۔'
        : alert.type === 'customer_udhaar' ? 'گاہک کا کھاتہ دیکھ کر وصولی کی یاد دہانی کریں۔'
        : alert.type === 'salesman_unsettled' ? 'سیلزمین کی وصولی اور کیش کا حساب ملائیں۔'
        : alert.type === 'expiry_wastage' ? 'متاثرہ بیچ کی جسمانی تصدیق کریں۔'
        : alert.type === 'supplier_payable' ? 'سپلائر کا کھاتہ اور ادائیگی کی تاریخ دیکھیں۔'
        : alert.type === 'pricing_loss' ? 'خرید لاگت اور فروخت کی قیمت کی تصدیق کریں۔'
        : alert.type === 'stock_mismatch' ? 'اسٹاک گنیں اور موومنٹ ہسٹری چیک کریں۔'
        : alert.type === 'dead_stock' ? 'سست اسٹاک کی طلب اور ممکنہ پروموشن کا جائزہ لیں۔'
        : alert.type === 'credit_risk_rising' ? 'نئے ادھار کی حد اور پرانے بقایاجات چیک کریں۔'
        : alert.type === 'thin_margin' ? 'سپلائر لاگت اور فروخت کی قیمت کی تصدیق کریں۔'
        : alert.type === 'margin_decline' ? 'ڈسکاؤنٹ، خرید لاگت اور پروڈکٹ مکس کا جائزہ لیں۔'
        : 'دن کے اختتام پر کیش گن کر کلوزنگ مکمل کریں۔';
      await db.execute(`INSERT INTO business_alert_events
        (id, business_id, alert_key, alert_type, severity, title, description, recommended_action, first_seen_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(business_id, alert_key) DO UPDATE SET
          alert_type = excluded.alert_type, severity = excluded.severity, title = excluded.title,
          description = excluded.description, recommended_action = excluded.recommended_action,
          last_seen_at = excluded.last_seen_at,
          acknowledged_at = CASE WHEN business_alert_events.resolved_at IS NOT NULL THEN NULL ELSE business_alert_events.acknowledged_at END,
          resolved_at = NULL`,
        [`bae_${businessId}_${alert.id}`.slice(0, 180), businessId, alert.id, alert.type, alert.severity,
          alert.title, alert.description, recommendedAction, now, now]);
      activeAlerts += 1;
    }
  }
  return { businessesScanned: businesses.length, activeAlerts };
}

async function handleApiRequest(
  request: Request,
  env: WorkerEnv,
  runtimeCtx: PlatformRuntimeContext
): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const method = request.method.toUpperCase();
  const db = runtimeCtx.db;
  const storage = runtimeCtx.storage;
  const sessionSecret = resolveSessionSecret(env.AUTH_SESSION_SECRET);
  const isSecure = url.protocol === 'https:';

  // =========================================================================
  // HEALTH, RUNTIME & INTEGRATIONS STATUS
  // =========================================================================

  if ((pathname === '/health' || pathname === '/api/health') && method === 'GET') {
    return jsonResponse({
      status: 'ok',
      name: 'AsaniBiz Worker Server',
      runtime: 'cloudflare-worker',
      aiProvider: 'workers-ai',
      d1Configured: Boolean(env.DB),
      r2Configured: Boolean(env.DOCUMENTS_BUCKET),
      workersAIConfigured: Boolean(env.AI),
      timestamp: new Date().toISOString(),
    });
  }

  if (pathname === '/api/platform/runtime' && method === 'GET') {
    return jsonResponse({
      success: true,
      ...runtimeCtx.getInfo(),
    });
  }

  if (pathname === '/api/integrations/status' && method === 'GET') {
    return jsonResponse({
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
        status: runtimeCtx.ai?.isConfigured() ? 'CONNECTED' : 'LOCAL_RULE_FALLBACK',
        provider: 'cloudflare-workers-ai',
        primaryTextModel: env.WORKERS_AI_TEXT_MODEL || WORKERS_AI_MODELS.TEXT_PRIMARY,
        fallbackTextModel: env.WORKERS_AI_TEXT_FALLBACK_MODEL || WORKERS_AI_MODELS.TEXT_FALLBACK,
        primaryVisionModel: env.WORKERS_AI_VISION_MODEL || WORKERS_AI_MODELS.VISION_PRIMARY,
        fallbackVisionModel: env.WORKERS_AI_VISION_FALLBACK_MODEL || WORKERS_AI_MODELS.VISION_FALLBACK,
        speedProfile: 'EDGE_WORKERS_AI_WITH_LOCAL_ENGINE',
      },
    });
  }

  // =========================================================================
  // AUTHENTICATION & TENANT SESSION BOOTSTRAP
  // =========================================================================

  if (pathname === '/api/auth/session' && method === 'GET') {
    try {
      const token = extractSessionToken((n) => request.headers.get(n), AUTH_COOKIE_NAMES.BUSINESS);
      const claims = await verifyBusinessRequestAccess(db, { token, secret: sessionSecret });
      return jsonResponse({
        success: true,
        authenticated: true,
        businessId: claims.businessId,
        userId: claims.userId,
        role: claims.role,
        pinProtected: claims.pinProtected,
        pinRequired: false,
      });
    } catch (err: any) {
      return jsonResponse(
        {
          success: false,
          authenticated: false,
          pinRequired: Boolean(err?.pinRequired),
          error: err?.message || 'Not authenticated',
        },
        Number(err?.statusCode) || 401
      );
    }
  }

  if (pathname === '/api/auth/session' && method === 'POST') {
    const body = await readJsonBody(request);
    const requested = extractRequestedBusinessId(request, body);
    const businessId = requested || 'biz_default';

    await ensureBusinessExists(db, businessId);
    if (body.name || body.ownerName || body.phone || body.businessType) {
      const existingBiz = await getBusinessProfile(db, businessId);
      if (existingBiz && existingBiz.name === 'Meri Dukaan') {
        await updateBusinessProfile(db, businessId, {
          name: body.name,
          businessType: body.businessType,
          ownerName: body.ownerName,
          phone: body.phone,
          preferredLanguage: body.preferredLanguage,
        });
      }
    }

    const ownerRow = await db.queryFirst<{ id: string; password_hash: string | null }>(
      "SELECT id, password_hash FROM users WHERE business_id = ? AND role = 'owner' LIMIT 1",
      [businessId]
    );

    if (ownerRow?.password_hash) {
      const pin = typeof body.pin === 'string' ? body.pin : '';
      if (!pin) {
        return jsonResponse(
          {
            success: false,
            pinRequired: true,
            businessId,
            error: 'Shop security PIN verification required to sign in to this business.',
          },
          401
        );
      }
      if (!checkSharedRateLimit(`worker_pin_${businessId}`, 10)) {
        return jsonResponse({ success: false, error: 'Too many PIN attempts. Please wait a minute.' }, 429);
      }
      const validPin = await verifyStoredPinHash(pin, ownerRow.password_hash);
      if (!validPin) {
        return jsonResponse({ success: false, pinRequired: true, error: 'Ghalat PIN / Wrong PIN' }, 401);
      }
    }

    const issued = await issueBusinessSession(db, {
      businessId,
      userId: ownerRow?.id,
      role: 'owner',
      pinProtected: Boolean(ownerRow?.password_hash),
      secret: sessionSecret,
    });

    return jsonResponse(
      {
        success: true,
        authenticated: true,
        pinRequired: false,
        ...issued,
      },
      200,
      { 'Set-Cookie': buildAuthCookieHeader(issued.sessionToken, { cookieName: AUTH_COOKIE_NAMES.BUSINESS, isSecure }) }
    );
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    const token = extractSessionToken((n) => request.headers.get(n), AUTH_COOKIE_NAMES.BUSINESS);
    if (token) {
      try {
        const claims = await verifyBusinessRequestAccess(db, { token, secret: sessionSecret });
        await revokeBusinessSession(db, claims.sid);
      } catch {
        // already expired or invalid
      }
    }
    return jsonResponse(
      { success: true },
      200,
      { 'Set-Cookie': buildClearCookieHeader(AUTH_COOKIE_NAMES.BUSINESS, isSecure) }
    );
  }

  // =========================================================================
  // BUSINESS PROFILE & CORE ENTITIES (CUSTOMERS, SUPPLIERS, PRODUCTS, KHATA)
  // =========================================================================

  if (pathname === '/api/business/profile' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const biz = await getBusinessProfile(db, businessId);
    return jsonResponse({ success: true, business: biz });
  }

  if (pathname === '/api/business/profile' && method === 'PUT') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const updated = await updateBusinessProfile(db, businessId, body);
    return jsonResponse({ success: true, business: updated });
  }

  if (pathname === '/api/customers' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const search = url.searchParams.get('search') || undefined;
    const customers = await getCustomers(db, businessId, search);
    return jsonResponse({
      success: true,
      customers: customers.map((c) => ({
        ...c,
        currentBalance: paisaToPkr(c.current_balance_paisa),
        creditLimit: paisaToPkr(c.credit_limit_paisa),
      })),
    });
  }

  if (pathname === '/api/customers' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    if (!body.name || typeof body.name !== 'string' || !body.name.trim()) {
      return jsonResponse({ error: 'Customer name is required' }, 400);
    }
    const customer = await createCustomer(db, businessId, {
      name: body.name,
      phone: body.phone || '03000000000',
      address: body.address,
      creditLimitPkr: Number(body.creditLimit) || 0,
      notes: body.notes,
    });
    return jsonResponse({
      success: true,
      customer: {
        ...customer,
        currentBalance: paisaToPkr(customer.current_balance_paisa),
        creditLimit: paisaToPkr(customer.credit_limit_paisa),
      },
    });
  }

  if (pathname === '/api/suppliers' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const search = url.searchParams.get('search') || undefined;
    const suppliers = await getSuppliers(db, businessId, search);
    return jsonResponse({
      success: true,
      suppliers: suppliers.map((s) => ({
        ...s,
        payableBalance: paisaToPkr(s.payable_balance_paisa),
      })),
    });
  }

  if (pathname === '/api/suppliers' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const supplier = await createSupplier(db, businessId, body as any);
    return jsonResponse({
      success: true,
      supplier: {
        ...supplier,
        payableBalance: paisaToPkr(supplier.payable_balance_paisa),
      },
    });
  }

  if (pathname === '/api/products' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const search = url.searchParams.get('search') || undefined;
    const products = await getProducts(db, businessId, search);
    return jsonResponse({
      success: true,
      products: products.map((p) => ({
        ...p,
        purchasePrice: paisaToPkr(p.purchase_price_paisa),
        sellingPrice: paisaToPkr(p.selling_price_paisa),
        wholesalePrice: p.wholesale_price_paisa ? paisaToPkr(p.wholesale_price_paisa) : null,
      })),
    });
  }

  if (pathname === '/api/products' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    if (!body.name || typeof body.name !== 'string' || !body.name.trim()) {
      return jsonResponse({ error: 'Product name is required' }, 400);
    }
    const product = await createProduct(db, businessId, {
      name: body.name,
      categoryName: body.categoryName || 'General',
      sku: body.sku,
      barcode: body.barcode,
      purchasePricePkr: Number(body.purchasePrice ?? body.purchasePricePkr) || 0,
      sellingPricePkr: Number(body.sellingPrice ?? body.sellingPricePkr) || 0,
      wholesalePricePkr: body.wholesalePrice !== undefined ? Number(body.wholesalePrice) : undefined,
      initialStock: Number(body.initialStock ?? body.stock) || 0,
      lowStockThreshold: Number(body.lowStockThreshold) || 5,
      unit: body.unit || 'unit',
      secondaryUnit: body.secondaryUnit,
      conversionFactor: Number(body.conversionFactor) || 1,
      imageUrl: body.imageUrl,
      notes: body.notes,
    });
    return jsonResponse({
      success: true,
      product: {
        ...product,
        purchasePrice: paisaToPkr(product.purchase_price_paisa),
        sellingPrice: paisaToPkr(product.selling_price_paisa),
      },
    });
  }

  const productIdMatch = pathname.match(/^\/api\/products\/([^/]+)$/);
  if (productIdMatch && method === 'PUT') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const productId = decodeURIComponent(productIdMatch[1]);
    const updated = await updateProduct(db, businessId, productId, {
      name: body.name,
      categoryName: body.categoryName,
      sku: body.sku,
      barcode: body.barcode,
      purchasePricePkr: body.purchasePrice !== undefined ? Number(body.purchasePrice) : body.purchasePricePkr,
      sellingPricePkr: body.sellingPrice !== undefined ? Number(body.sellingPrice) : body.sellingPricePkr,
      lowStockThreshold: body.lowStockThreshold,
      unit: body.unit,
      imageUrl: body.imageUrl,
      notes: body.notes,
    });
    return jsonResponse({
      success: true,
      product: {
        ...updated,
        purchasePrice: paisaToPkr(updated.purchase_price_paisa),
        sellingPrice: paisaToPkr(updated.selling_price_paisa),
      },
    });
  }

  const stockAdjustMatch = pathname.match(/^\/api\/products\/([^/]+)\/stock$/);
  if (stockAdjustMatch && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const productId = decodeURIComponent(stockAdjustMatch[1]);
    const delta = Number(body.delta ?? body.quantityChange);
    if (!Number.isFinite(delta) || delta === 0) {
      return jsonResponse({ error: 'Non-zero finite delta is required' }, 400);
    }
    const res = await adjustStock(
      db,
      businessId,
      productId,
      delta,
      'adjustment',
      body.reason || 'Manual stock adjustment',
      body.createdBy || 'Owner'
    );
    return jsonResponse({
      success: true,
      product: {
        ...res.product,
        purchasePrice: paisaToPkr(res.product.purchase_price_paisa),
        sellingPrice: paisaToPkr(res.product.selling_price_paisa),
      },
      movement: res.movement,
    });
  }

  if (pathname === '/api/khata/transactions' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const partyId = url.searchParams.get('partyId') || undefined;
    const limit = parseLimit(url.searchParams.get('limit'), 100);
    const txs = await getKhataTransactions(db, businessId, partyId, limit);
    return jsonResponse({
      success: true,
      transactions: txs.map((t) => ({
        ...t,
        amount: paisaToPkr(t.amount_paisa),
        previousBalance: paisaToPkr(t.previous_balance_paisa),
        newBalance: paisaToPkr(t.new_balance_paisa),
      })),
    });
  }

  // =========================================================================
  // R2 OBJECT STORAGE, CLOUD BACKUP & RESTORE
  // =========================================================================

  if (pathname === '/api/storage/upload' && method === 'POST') {
    const ct = request.headers.get('content-type') || '';
    if (ct.includes('multipart/form-data')) {
      const form = await request.formData();
      const bizOverride = form.get('businessId') ? String(form.get('businessId')) : undefined;
      const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, { businessId: bizOverride });
      const file = form.get('file');
      if (!file || typeof (file as Blob).arrayBuffer !== 'function') {
        return jsonResponse({ error: 'Multipart file field is required' }, 400);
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

      const stored = await storeBusinessAttachment(db, storage, {
        businessId,
        folder,
        filename,
        mimeType,
        bytes,
        sourceChannel,
        documentType,
      });
      return jsonResponse({ success: true, ...stored });
    } else {
      const body = await readJsonBody(request);
      const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
      if (!body.base64Data || typeof body.base64Data !== 'string') {
        return jsonResponse({ error: 'base64Data is required' }, 400);
      }
      const decoded = decodeBase64OrDataUrl(body.base64Data, normalizeMimeType(body.mimeType || 'image/jpeg'));
      const rawFolder = String(body.folder || 'documents');
      const folder = (['documents', 'receipts', 'logos', 'products', 'backups'].includes(rawFolder)
        ? rawFolder
        : 'documents') as 'documents' | 'receipts' | 'logos' | 'products' | 'backups';
      const stored = await storeBusinessAttachment(db, storage, {
        businessId,
        folder,
        filename: String(body.filename || 'upload'),
        mimeType: normalizeMimeType(body.mimeType || decoded.mimeType),
        bytes: decoded.bytes,
        sourceChannel: (body.sourceChannel || 'paperclip_document') as AttachmentSourceChannel,
        documentType: (body.documentType || 'unknown') as AttachmentDocType,
        createdBy: body.createdBy,
      });
      return jsonResponse({ success: true, ...stored });
    }
  }

  if ((pathname === '/api/storage/file' || pathname.startsWith('/api/storage/file/')) && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const rawKey =
      pathname.startsWith('/api/storage/file/')
        ? decodeURIComponent(pathname.slice('/api/storage/file/'.length))
        : url.searchParams.get('key') || '';
    const key = assertValidStorageKeyForBusiness(rawKey, businessId);
    const obj = await storage.get(key);
    if (!obj) {
      return jsonResponse({ success: false, error: 'Object not found in R2 storage' }, 404);
    }
    const bodyBuf = new Uint8Array(obj.body.byteLength);
    bodyBuf.set(obj.body);
    return new Response(bodyBuf.buffer, {
      status: 200,
      headers: {
        'Content-Type': obj.contentType || 'application/octet-stream',
        'Cache-Control': 'private, max-age=3600',
        'X-AsaniBiz-Runtime': 'cloudflare-worker',
      },
    });
  }

  if (pathname === '/api/storage/list' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const folder = (url.searchParams.get('folder') || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const prefix = folder ? `${businessId}/${folder}/` : `${businessId}/`;
    const limit = parseLimit(url.searchParams.get('limit'), 50, 200);
    const objects = await storage.list(prefix, limit);
    return jsonResponse({ success: true, objects });
  }

  if (pathname === '/api/storage/file' && method === 'DELETE') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const rawKey = String(url.searchParams.get('key') || body.key || '');
    const key = assertValidStorageKeyForBusiness(rawKey, businessId);
    const approvedRef = await db.queryFirst<{ id: string }>(
      "SELECT id FROM document_attachments WHERE business_id = ? AND r2_key = ? AND status = 'approved' LIMIT 1",
      [businessId, key]
    );
    if (approvedRef) {
      return jsonResponse(
        { success: false, error: 'Cannot delete an approved document linked to accounting records.' },
        409
      );
    }
    await storage.delete(key);
    await db.execute(
      "UPDATE document_attachments SET status = 'deleted', updated_at = ? WHERE business_id = ? AND r2_key = ?",
      [new Date().toISOString(), businessId, key]
    );
    return jsonResponse({ success: true, deletedKey: key });
  }

  if (pathname === '/api/backups/export' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const saveToR2 = url.searchParams.get('saveToR2') !== 'false';
    const result = await exportBusinessBackup(db, storage, businessId, { saveToR2, createdBy: 'Owner' });
    return jsonResponse(result);
  }

  if (pathname === '/api/backups/list' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const rows = await db.queryAll<Record<string, any>>(
      'SELECT * FROM backups_metadata WHERE business_id = ? ORDER BY created_at DESC LIMIT 30',
      [businessId]
    );
    return jsonResponse({ success: true, backups: rows });
  }

  if (pathname === '/api/backups/restore' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    let backupPayload = body.backup || body;
    if (typeof body.r2Key === 'string' && body.r2Key.trim()) {
      const safeKey = assertValidStorageKeyForBusiness(body.r2Key.trim(), businessId);
      const obj = await storage.get(safeKey);
      if (!obj) {
        return jsonResponse({ success: false, error: 'Backup object not found in R2' }, 404);
      }
      backupPayload = JSON.parse(new TextDecoder().decode(obj.body));
    }
    const restored = await restoreBusinessBackup(db, storage, businessId, backupPayload, body.createdBy || 'Owner');
    return jsonResponse(restored);
  }

  // =========================================================================
  // FINANCIAL CORE & LEDGER
  // =========================================================================

  if (pathname === '/api/financial/accounts' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const accounts = await getFinancialAccounts(db, businessId);
    return jsonResponse({
      success: true,
      accounts: accounts.map((acc) => ({
        id: acc.id,
        businessId: acc.business_id,
        name: acc.name,
        type: acc.type,
        accountNumber: acc.account_number,
        bankName: acc.bank_name,
        openingBalance: paisaToPkr(acc.opening_balance_paisa),
        currentBalance: paisaToPkr(acc.current_balance_paisa),
        isActive: Boolean(acc.is_active),
      })),
    });
  }

  if (pathname === '/api/financial/transactions' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const accountId = url.searchParams.get('accountId') || undefined;
    const limit = parseLimit(url.searchParams.get('limit'), 100);
    const txs = await getFinancialTransactions(db, businessId, accountId, limit);
    return jsonResponse({
      success: true,
      transactions: txs.map((tx) => ({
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
      })),
    });
  }

  if (pathname === '/api/financial/transaction' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { accountType, accountId, type, amount, category = 'manual', description } = body;
    const allowedTxTypes = ['money_in', 'money_out', 'transfer_in', 'transfer_out'] as const;
    if (!type || !allowedTxTypes.includes(type) || !isPositiveFinite(amount)) {
      return jsonResponse(
        { error: 'Valid transaction type (money_in, money_out, transfer_in, transfer_out) and positive finite amount are required' },
        400
      );
    }

    const result = await recordFinancialTransaction(db, businessId, {
      accountType,
      accountId,
      type: type as (typeof allowedTxTypes)[number],
      amountPkr: Number(amount),
      category,
      description,
    });

    return jsonResponse({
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
  }

  if (pathname === '/api/financial/transfer' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { fromAccountType, fromAccountId, toAccountType, toAccountId, amount, description } = body;

    if (!isPositiveFinite(amount)) {
      return jsonResponse({ error: 'Valid positive transfer amount is required' }, 400);
    }
    if (fromAccountType && toAccountType && fromAccountType === toAccountType && !fromAccountId && !toAccountId) {
      return jsonResponse({ error: 'Source and destination accounts must differ' }, 400);
    }

    const result = await transferBetweenAccounts(db, businessId, {
      fromAccountType,
      fromAccountId,
      toAccountType,
      toAccountId,
      amountPkr: Number(amount),
      description,
    });

    return jsonResponse({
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
  }

  if (pathname === '/api/financial/customer-payment' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { customerId, customerName, amount, paymentMethod = 'cash', notes } = body;

    if (!customerId || !customerName || !isPositiveFinite(amount)) {
      return jsonResponse({ error: 'Customer ID, name, and positive finite amount are required' }, 400);
    }

    const result = await recordCustomerPaymentWithAccount(db, businessId, {
      customerId,
      customerName,
      amountPkr: Number(amount),
      paymentMethod,
      notes,
    });

    return jsonResponse({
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
  }

  if (pathname === '/api/financial/supplier-payment' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { supplierId, supplierName, amount, paymentMethod = 'cash', notes } = body;

    if (!supplierId || !supplierName || !isPositiveFinite(amount)) {
      return jsonResponse({ error: 'Supplier ID, name, and positive finite amount are required' }, 400);
    }

    const result = await recordSupplierPaymentWithAccount(db, businessId, {
      supplierId,
      supplierName,
      amountPkr: Number(amount),
      paymentMethod,
      notes,
    });

    return jsonResponse({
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
  }

  if (pathname === '/api/financial/reconcile' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { accountType = 'cash', physicalCountPkr, notes, createdBy = 'Owner', autoAdjust = true } = body;

    if (!['cash', 'bank', 'easypaisa', 'jazzcash'].includes(String(accountType))) {
      return jsonResponse({ error: 'Invalid accountType (allowed: cash, bank, easypaisa, jazzcash)' }, 400);
    }
    if (physicalCountPkr === undefined || physicalCountPkr === null || !Number.isFinite(Number(physicalCountPkr))) {
      return jsonResponse({ error: 'Valid finite physicalCountPkr is required' }, 400);
    }

    const result = await reconcileCashAccount(db, businessId, {
      accountType,
      physicalCountPkr: Number(physicalCountPkr),
      notes,
      createdBy,
      autoAdjust: Boolean(autoAdjust),
    });

    return jsonResponse({ success: true, ...result });
  }

  if (pathname === '/api/financial/reconciliations' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const limit = parseLimit(url.searchParams.get('limit'), 30);
    const history = await getReconciliationHistory(db, businessId, limit);
    return jsonResponse({ success: true, history });
  }

  // =========================================================================
  // SALES, PURCHASES, EXPENSES & PRODUCT VARIANTS
  // =========================================================================

  if (pathname === '/api/sales' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    if (!body || !Array.isArray(body.items) || body.items.length === 0) {
      return jsonResponse({ error: 'Sale must contain at least one item' }, 400);
    }

    const result = await createSale(db, businessId, body as any);
    return jsonResponse({
      success: true,
      sale: {
        ...result.sale,
        totalAmount: paisaToPkr(result.sale.total_amount_paisa),
        paidAmount: paisaToPkr(result.sale.paid_amount_paisa),
        subtotal: paisaToPkr(result.sale.subtotal_paisa),
      },
      items: result.items.map((it) => ({
        ...it,
        unitPrice: paisaToPkr(it.unit_price_paisa),
        total: paisaToPkr(it.total_paisa),
      })),
    });
  }

  if (pathname === '/api/sales' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const limit = parseLimit(url.searchParams.get('limit'), 100);
    const sales = await getSales(db, businessId, limit);
    return jsonResponse({ success: true, sales });
  }

  if (pathname === '/api/purchases' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    if (!body || !Array.isArray(body.items) || body.items.length === 0) {
      return jsonResponse({ error: 'Purchase must contain at least one item' }, 400);
    }

    const result = await createPurchase(db, businessId, body as any);
    return jsonResponse({
      success: true,
      purchase: {
        ...result.purchase,
        totalAmount: paisaToPkr(result.purchase.total_amount_paisa),
        paidAmount: paisaToPkr(result.purchase.paid_amount_paisa),
        balanceAmount: paisaToPkr(result.purchase.balance_amount_paisa),
      },
      items: result.items.map((it) => ({
        ...it,
        costPrice: paisaToPkr(it.cost_price_paisa),
        total: paisaToPkr(it.total_paisa),
      })),
    });
  }

  if (pathname === '/api/purchases' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const limit = parseLimit(url.searchParams.get('limit'), 100);
    const purchases = await getPurchases(db, businessId, limit);
    return jsonResponse({ success: true, purchases });
  }

  if (pathname === '/api/expenses' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { category, amount, paidVia = 'Cash', notes, date } = body;
    if (!category || typeof category !== 'string' || !category.trim() || !isPositiveFinite(amount)) {
      return jsonResponse({ error: 'Valid expense category and positive finite amount are required' }, 400);
    }

    const expense = await createExpense(db, businessId, {
      category: category.trim(),
      amountPkr: Number(amount),
      paidVia,
      notes,
      date,
    });

    return jsonResponse({
      success: true,
      expense: {
        ...expense,
        amount: paisaToPkr(expense.amount_paisa),
      },
    });
  }

  if (pathname === '/api/expenses' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const limit = parseLimit(url.searchParams.get('limit'), 100);
    const list = await getExpenses(db, businessId, limit);
    return jsonResponse({
      success: true,
      expenses: list.map((e) => ({
        ...e,
        amount: paisaToPkr(e.amount_paisa),
      })),
    });
  }

  const variantMatch = pathname.match(/^\/api\/products\/([^/]+)\/variants$/);
  if (variantMatch && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const productId = decodeURIComponent(variantMatch[1]);
    const variants = await getProductVariants(db, businessId, productId);
    return jsonResponse({
      success: true,
      variants: variants.map((v) => ({
        ...v,
        purchasePrice: paisaToPkr(v.purchase_price_paisa),
        sellingPrice: paisaToPkr(v.selling_price_paisa),
      })),
    });
  }

  if (variantMatch && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const productId = decodeURIComponent(variantMatch[1]);
    const { name, sku, purchasePrice, sellingPrice, initialStock } = body;
    if (!name || typeof name !== 'string' || !name.trim() || !isNonNegativeFinite(sellingPrice)) {
      return jsonResponse({ error: 'Variant name and valid non-negative sellingPrice are required' }, 400);
    }

    const variant = await createProductVariant(db, businessId, {
      productId,
      name: name.trim(),
      sku,
      purchasePricePkr: Number(purchasePrice) || 0,
      sellingPricePkr: Number(sellingPrice),
      initialStock: Number(initialStock) || 0,
    });

    return jsonResponse({
      success: true,
      variant: {
        ...variant,
        purchasePrice: paisaToPkr(variant.purchase_price_paisa),
        sellingPrice: paisaToPkr(variant.selling_price_paisa),
      },
    });
  }

  // =========================================================================
  // STAFF / EMPLOYEES & SALESMAN FIELD MODULE
  // =========================================================================

  if (pathname === '/api/staff' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const list = await getStaffList(db, businessId);
    return jsonResponse({
      success: true,
      staff: list.map((s) => ({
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
      })),
    });
  }

  if (pathname === '/api/staff' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { employeeId, name, phone, role, joiningDate, salary } = body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      return jsonResponse({ error: 'Staff member name is required' }, 400);
    }

    const staff = await createStaff(db, businessId, {
      employeeId,
      name,
      phone,
      role,
      joiningDate,
      salaryPkr: Number(salary) || 0,
    });

    return jsonResponse({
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
  }

  if (pathname === '/api/staff/transaction' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { staffId, type, amount, paymentMethod = 'cash', accountId, date, notes, idempotencyKey } = body;
    if (!staffId || !type || !isPositiveFinite(amount)) {
      return jsonResponse({ error: 'Staff ID, transaction type, and positive finite amount are required' }, 400);
    }

    const result = await recordStaffTransaction(db, businessId, {
      staffId,
      type,
      amountPkr: Number(amount),
      paymentMethod,
      accountId,
      date,
      notes,
      idempotencyKey,
    });

    return jsonResponse({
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
  }

  if (pathname === '/api/staff/transactions' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const staffId = url.searchParams.get('staffId') || undefined;
    const limit = parseLimit(url.searchParams.get('limit'), 100);
    const txs = await getStaffTransactions(db, businessId, staffId, limit);
    return jsonResponse({
      success: true,
      transactions: txs.map((tx) => ({
        ...tx,
        amount: paisaToPkr(tx.amount_paisa),
      })),
    });
  }

  if (pathname === '/api/salesmen' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const list = await getSalesmen(db, businessId);
    return jsonResponse({
      success: true,
      salesmen: list.map((s) => ({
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
      })),
    });
  }

  if (pathname === '/api/salesmen' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { name, phone, employeeId, salary, commissionRatePercentage } = body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      return jsonResponse({ error: 'Salesman name is required' }, 400);
    }

    const salesman = await createSalesman(db, businessId, {
      name,
      phone,
      employeeId,
      salaryPkr: Number(salary) || 0,
      commissionRatePercentage: Number(commissionRatePercentage) || 0,
    });

    return jsonResponse({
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
  }

  if (pathname === '/api/salesmen/recovery' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { salesmanId, customerId, amount, notes, idempotencyKey, createdBy } = body;
    if (!salesmanId || !customerId || !isPositiveFinite(amount)) {
      return jsonResponse({ error: 'Salesman ID, customer ID, and positive finite amount are required' }, 400);
    }

    const result = await recordSalesmanRecovery(db, businessId, {
      salesmanId,
      customerId,
      amountPkr: Number(amount),
      notes,
      idempotencyKey,
      createdBy,
    });

    return jsonResponse({
      success: true,
      cashInHand: paisaToPkr(result.staff.cash_in_hand_paisa || 0),
      customerBalance: paisaToPkr(result.customer.current_balance_paisa),
      transaction: {
        ...result.khataTransaction,
        amount: paisaToPkr(result.khataTransaction.amount_paisa),
      },
    });
  }

  if (pathname === '/api/salesmen/settle' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { salesmanId, depositAmount, targetAccountType, accountId, notes, idempotencyKey, createdBy } = body;
    if (!salesmanId || !isPositiveFinite(depositAmount)) {
      return jsonResponse({ error: 'Salesman ID and positive finite deposit amount are required' }, 400);
    }

    const result = await settleSalesmanCash(db, businessId, {
      salesmanId,
      depositAmountPkr: Number(depositAmount),
      targetAccountType,
      accountId,
      notes,
      idempotencyKey,
      createdBy,
    });

    return jsonResponse({
      success: true,
      remainingCashInHand: paisaToPkr(result.staff.cash_in_hand_paisa || 0),
      accountBalance: paisaToPkr(result.account.current_balance_paisa),
      accountType: result.account.type,
      financialTransactionId: result.financialTransaction.id,
    });
  }

  if (pathname === '/api/salesmen/commission-payout' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { salesmanId, amount, sourceAccountType, accountId, notes, idempotencyKey, createdBy } = body;
    if (!salesmanId || !isPositiveFinite(amount)) {
      return jsonResponse({ error: 'Salesman ID and positive finite payout amount are required' }, 400);
    }

    const result = await payoutSalesmanCommission(db, businessId, {
      salesmanId,
      amountPkr: Number(amount),
      sourceAccountType,
      accountId,
      notes,
      idempotencyKey,
      createdBy,
    });

    return jsonResponse({
      success: true,
      paidAmount: paisaToPkr(result.staffTransaction.amount_paisa),
      accountBalance: paisaToPkr(result.account.current_balance_paisa),
    });
  }

  const salesmanReportMatch = pathname.match(/^\/api\/salesmen\/([^/]+)\/report$/);
  if (salesmanReportMatch && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const salesmanId = decodeURIComponent(salesmanReportMatch[1]);
    const report = await getSalesmanReport(db, businessId, salesmanId);
    return jsonResponse({ success: true, report });
  }

  // =========================================================================
  // COMMISSIONS / DALALI / ARHAT
  // =========================================================================

  if (pathname === '/api/commissions' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const status = url.searchParams.get('status') || undefined;
    const list = await getCommissions(db, businessId, status);
    return jsonResponse({
      success: true,
      commissions: list.map((c) => ({
        ...c,
        amount: paisaToPkr(c.amount_paisa),
        paidAmount: paisaToPkr(c.paid_amount_paisa),
        remainingAmount: paisaToPkr(Math.max(0, c.amount_paisa - c.paid_amount_paisa)),
      })),
    });
  }

  if (pathname === '/api/commissions' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { partyName, type, amount, relatedSaleId, relatedPurchaseId, dealReference, ratePercentage, date, notes } = body;
    if (!partyName || !type || !isPositiveFinite(amount)) {
      return jsonResponse({ error: 'Party name, type, and positive finite amount are required' }, 400);
    }

    const comm = await createCommission(db, businessId, {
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

    return jsonResponse({
      success: true,
      commission: {
        ...comm,
        amount: paisaToPkr(comm.amount_paisa),
        paidAmount: paisaToPkr(comm.paid_amount_paisa),
      },
    });
  }

  if (pathname === '/api/commissions/pay' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { commissionId, amount, paymentMethod = 'cash', accountId, notes } = body;
    if (!commissionId || !isPositiveFinite(amount)) {
      return jsonResponse({ error: 'Commission ID and positive finite amount are required' }, 400);
    }

    const result = await payCommission(db, businessId, {
      commissionId,
      amountPkr: Number(amount),
      paymentMethod,
      accountId,
      notes,
    });

    return jsonResponse({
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
  }

  if (pathname === '/api/commissions/receive' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { commissionId, amount, paymentMethod = 'cash', accountId, notes } = body;
    if (!commissionId || !isPositiveFinite(amount)) {
      return jsonResponse({ error: 'Commission ID and positive finite amount are required' }, 400);
    }

    const result = await receiveCommission(db, businessId, {
      commissionId,
      amountPkr: Number(amount),
      paymentMethod,
      accountId,
      notes,
    });

    return jsonResponse({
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
  }

  // =========================================================================
  // TRANSPORT TRIPS
  // =========================================================================

  if (pathname === '/api/transport/trips' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const limit = parseLimit(url.searchParams.get('limit'), 100);
    const trips = await getTransportTrips(db, businessId, limit);
    return jsonResponse({
      success: true,
      trips: trips.map((t) => ({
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
      })),
    });
  }

  if (pathname === '/api/transport/summary' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const summary = await getTransportSummary(db, businessId);
    return jsonResponse({ success: true, summary });
  }

  if (pathname === '/api/transport/trips' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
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
    } = body;

    if (!vehicleNo || typeof vehicleNo !== 'string' || !vehicleNo.trim()) {
      return jsonResponse({ error: 'Vehicle number is required' }, 400);
    }
    if (
      !isNonNegativeFinite(freight) ||
      !isNonNegativeFinite(diesel) ||
      !isNonNegativeFinite(labour) ||
      !isNonNegativeFinite(otherExpense) ||
      !isNonNegativeFinite(paidAmount) ||
      !isNonNegativeFinite(receivedAmount)
    ) {
      return jsonResponse(
        { error: 'Freight, expenses, paidAmount, and receivedAmount must be non-negative finite numbers' },
        400
      );
    }

    const result = await createTransportTrip(db, businessId, {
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

    return jsonResponse({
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
      account: result.account
        ? {
            ...result.account,
            currentBalance: paisaToPkr(result.account.current_balance_paisa),
          }
        : undefined,
    });
  }

  // =========================================================================
  // ASSETS & LIABILITIES
  // =========================================================================

  if (pathname === '/api/assets' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const list = await getAssets(db, businessId);
    return jsonResponse({
      success: true,
      assets: list.map((a) => ({
        ...a,
        purchasePrice: paisaToPkr(a.purchase_price_paisa),
        currentValue: paisaToPkr(a.current_value_paisa),
        totalValuation: paisaToPkr(a.current_value_paisa * a.quantity),
      })),
    });
  }

  if (pathname === '/api/assets' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { name, category, purchasePrice, currentValue, quantity = 1, paymentMethod = 'cash', accountId, purchaseDate, notes } = body;
    if (!name || !category || !isPositiveFinite(purchasePrice)) {
      return jsonResponse({ error: 'Asset name, category, and positive finite purchase price are required' }, 400);
    }

    const result = await createAsset(db, businessId, {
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

    return jsonResponse({
      success: true,
      asset: {
        ...result.asset,
        purchasePrice: paisaToPkr(result.asset.purchase_price_paisa),
        currentValue: paisaToPkr(result.asset.current_value_paisa),
      },
      account: result.account
        ? {
            ...result.account,
            currentBalance: paisaToPkr(result.account.current_balance_paisa),
          }
        : undefined,
    });
  }

  const assetValueMatch = pathname.match(/^\/api\/assets\/([^/]+)\/value$/);
  if (assetValueMatch && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const assetId = decodeURIComponent(assetValueMatch[1]);
    const { currentValue } = body;
    if (!isNonNegativeFinite(currentValue)) {
      return jsonResponse({ error: 'Valid non-negative current value is required' }, 400);
    }

    const updated = await updateAssetValue(db, businessId, assetId, Number(currentValue));
    return jsonResponse({
      success: true,
      asset: {
        ...updated,
        currentValue: paisaToPkr(updated.current_value_paisa),
      },
    });
  }

  if (pathname === '/api/liabilities' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const list = await getLiabilities(db, businessId);
    return jsonResponse({
      success: true,
      liabilities: list.map((l) => ({
        ...l,
        amount: paisaToPkr(l.amount_paisa),
        remainingBalance: paisaToPkr(l.remaining_balance_paisa),
        paidAmount: paisaToPkr(Math.max(0, l.amount_paisa - l.remaining_balance_paisa)),
      })),
    });
  }

  if (pathname === '/api/liabilities' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { name, type, creditorName, amount, startDate, dueDate, notes, depositLoanIntoAccount, paymentMethod = 'bank', accountId } = body;
    if (!name || !type || !creditorName || !isPositiveFinite(amount)) {
      return jsonResponse({ error: 'Name, type, creditor name, and positive finite amount are required' }, 400);
    }

    const result = await createLiability(db, businessId, {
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

    return jsonResponse({
      success: true,
      liability: {
        ...result.liability,
        amount: paisaToPkr(result.liability.amount_paisa),
        remainingBalance: paisaToPkr(result.liability.remaining_balance_paisa),
      },
      account: result.account
        ? {
            ...result.account,
            currentBalance: paisaToPkr(result.account.current_balance_paisa),
          }
        : undefined,
    });
  }

  if (pathname === '/api/liabilities/payment' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { liabilityId, amount, paymentMethod = 'bank', accountId, paymentDate, notes } = body;
    if (!liabilityId || !isPositiveFinite(amount)) {
      return jsonResponse({ error: 'Liability ID and positive finite amount are required' }, 400);
    }

    const result = await recordLiabilityPayment(db, businessId, {
      liabilityId,
      amountPkr: Number(amount),
      paymentMethod,
      accountId,
      paymentDate,
      notes,
    });

    return jsonResponse({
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
  }

  if (pathname === '/api/liabilities/payments' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const liabilityId = url.searchParams.get('liabilityId') || undefined;
    const payments = await getLiabilityPayments(db, businessId, liabilityId);
    return jsonResponse({
      success: true,
      payments: payments.map((p) => ({
        ...p,
        amount: paisaToPkr(p.amount_paisa),
      })),
    });
  }

  // =========================================================================
  // RETURNS & SPECIALIZED TOOLS
  // =========================================================================

  if (pathname === '/api/returns/sale' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { productId, quantity, unitPrice, refundAmount = 0, paymentMethod = 'cash', accountId, customerId, customerName, reason, originalReferenceId } = body;
    if (!productId || !isPositiveFinite(quantity) || !isPositiveFinite(unitPrice)) {
      return jsonResponse({ error: 'Product ID, positive quantity, and positive unit price are required' }, 400);
    }

    const result = await recordSaleReturn(db, businessId, {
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

    return jsonResponse({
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
      account: result.account
        ? {
            ...result.account,
            currentBalance: paisaToPkr(result.account.current_balance_paisa),
          }
        : undefined,
      customer: result.customer
        ? {
            ...result.customer,
            currentBalance: paisaToPkr(result.customer.current_balance_paisa),
          }
        : undefined,
    });
  }

  if (pathname === '/api/returns/purchase' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { productId, quantity, costPrice, refundAmount = 0, paymentMethod = 'cash', accountId, supplierId, supplierName, reason, originalReferenceId } = body;
    if (!productId || !isPositiveFinite(quantity) || !isPositiveFinite(costPrice)) {
      return jsonResponse({ error: 'Product ID, positive quantity, and positive cost price are required' }, 400);
    }

    const result = await recordPurchaseReturn(db, businessId, {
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

    return jsonResponse({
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
      account: result.account
        ? {
            ...result.account,
            currentBalance: paisaToPkr(result.account.current_balance_paisa),
          }
        : undefined,
      supplier: result.supplier
        ? {
            ...result.supplier,
            payableBalance: paisaToPkr(result.supplier.payable_balance_paisa),
          }
        : undefined,
    });
  }

  if (pathname === '/api/returns' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const limit = parseLimit(url.searchParams.get('limit'), 100);
    const returns = await getReturns(db, businessId, limit);
    return jsonResponse({
      success: true,
      returns: returns.map((r) => ({
        ...r,
        unitPrice: paisaToPkr(r.unit_price_paisa),
        totalAmount: paisaToPkr(r.total_amount_paisa),
        refundAmount: paisaToPkr(r.refund_amount_paisa),
      })),
    });
  }

  if (pathname === '/api/specialized-tools/entries' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const toolId = url.searchParams.get('toolId') || undefined;
    const entries = await getSpecializedToolEntries(db, businessId, toolId);
    return jsonResponse({
      success: true,
      entries: entries.map((e) => ({
        id: e.id,
        toolId: e.tool_id,
        referenceTitle: e.reference_title,
        entryData: JSON.parse(e.entry_data_json || '{}'),
        createdAt: e.created_at,
        updatedAt: e.updated_at,
      })),
    });
  }

  if (pathname === '/api/specialized-tools/entries' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { id, toolId, referenceTitle, entryData } = body;
    if (!toolId || typeof toolId !== 'string' || !toolId.trim()) {
      return jsonResponse({ error: 'toolId is required' }, 400);
    }

    const saved = await saveSpecializedToolEntry(db, businessId, {
      id,
      toolId: toolId.trim(),
      referenceTitle,
      entryData,
    });

    return jsonResponse({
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
  }

  const specEntryMatch = pathname.match(/^\/api\/specialized-tools\/entries\/([^/]+)$/);
  if (specEntryMatch && method === 'DELETE') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const entryId = decodeURIComponent(specEntryMatch[1]);
    const deleted = await deleteSpecializedToolEntry(db, businessId, entryId);
    if (!deleted) {
      return jsonResponse({ success: false, error: 'Specialized tool entry not found' }, 404);
    }
    return jsonResponse({ success: true });
  }

  if (pathname === '/api/specialized-tools/wastage' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { toolId, productId, productName, quantity, unit, estimatedLoss = 0, reason, notes, createdBy } = body;
    if (!toolId || typeof toolId !== 'string' || !productName || typeof productName !== 'string' || !isPositiveFinite(quantity)) {
      return jsonResponse({ error: 'toolId, productName, and positive finite quantity are required' }, 400);
    }
    if (!isNonNegativeFinite(estimatedLoss)) {
      return jsonResponse({ error: 'estimatedLoss must be a non-negative finite number' }, 400);
    }

    const result = await recordSpecializedWastage(db, businessId, {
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

    return jsonResponse({
      success: true,
      entry: {
        id: result.entry.id,
        toolId: result.entry.tool_id,
        referenceTitle: result.entry.reference_title,
        entryData: JSON.parse(result.entry.entry_data_json || '{}'),
      },
      stockMovement: result.stockMovement,
    });
  }

  // =========================================================================
  // REPORTS, SMART ALERTS, PIN AUTH & OFFLINE SYNC
  // =========================================================================

  if (pathname === '/api/reports/comprehensive' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const summary = await getComprehensiveReportSummary(db, businessId);
    return jsonResponse({ success: true, summary });
  }

  if (pathname === '/api/reports/periodic' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const rawPeriod = String(url.searchParams.get('period') || 'today');
    const allowedPeriods = ['today', 'yesterday', 'this_week', 'this_month', 'custom'];
    if (!allowedPeriods.includes(rawPeriod)) {
      return jsonResponse({ error: `Invalid period (allowed: ${allowedPeriods.join(', ')})` }, 400);
    }
    const startDate = url.searchParams.get('startDate') || undefined;
    const endDate = url.searchParams.get('endDate') || undefined;
    const report = await getAdvancedPeriodicReport(db, businessId, rawPeriod as any, startDate, endDate);
    return jsonResponse({ success: true, report });
  }

  if (pathname === '/api/alerts/smart' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const businessType = url.searchParams.get('businessType') || undefined;
    const alerts = await getSmartBusinessAlerts(db, businessId, businessType);
    return jsonResponse({ success: true, alerts });
  }

  if (pathname === '/api/auth/pin-verify' && method === 'POST') {
    const body = await readJsonBody(request);
    const token = extractSessionToken((n) => request.headers.get(n), AUTH_COOKIE_NAMES.BUSINESS);
    let businessId = extractRequestedBusinessId(request, body) || 'biz_default';
    if (token) {
      try {
        const claims = await verifyBusinessRequestAccess(db, { token, secret: sessionSecret });
        if (businessId !== 'biz_default' && businessId !== claims.businessId) {
          return jsonResponse({ success: false, error: 'Forbidden: businessId mismatch with session' }, 403);
        }
        businessId = claims.businessId;
      } catch {
        // Token may exist without pinProtected=true; allow pin-verify for requestedBusinessId
      }
    }
    if (!checkSharedRateLimit(`worker_pin_${businessId}`, 10)) {
      return jsonResponse({ success: false, error: 'Too many PIN attempts. Please wait a minute.' }, 429);
    }
    const { pin } = body;
    if (!pin || typeof pin !== 'string') {
      return jsonResponse({ success: false, error: 'Security PIN is required' }, 400);
    }
    const result = await verifyOrSetShopPin(db, businessId, pin, false);
    const issued = await issueBusinessSession(db, {
      businessId,
      role: 'owner',
      pinProtected: true,
      secret: sessionSecret,
    });
    return jsonResponse(
      {
        ...result,
        businessId,
        pinProtected: true,
        sessionToken: issued.sessionToken,
        expiresAt: issued.expiresAt,
      },
      200,
      { 'Set-Cookie': buildAuthCookieHeader(issued.sessionToken, { cookieName: AUTH_COOKIE_NAMES.BUSINESS, isSecure }) }
    );
  }

  if (pathname === '/api/auth/pin-set' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { pin } = body;
    if (!pin || typeof pin !== 'string' || pin.trim().length < 4) {
      return jsonResponse({ success: false, error: 'PIN must be at least 4 characters' }, 400);
    }
    const result = await verifyOrSetShopPin(db, businessId, pin, true);
    await revokeUnpinnedSessions(db, businessId);
    const issued = await issueBusinessSession(db, {
      businessId,
      role: 'owner',
      pinProtected: true,
      secret: sessionSecret,
    });
    return jsonResponse(
      {
        ...result,
        businessId,
        pinProtected: true,
        sessionToken: issued.sessionToken,
        expiresAt: issued.expiresAt,
      },
      200,
      { 'Set-Cookie': buildAuthCookieHeader(issued.sessionToken, { cookieName: AUTH_COOKIE_NAMES.BUSINESS, isSecure }) }
    );
  }

  if (pathname === '/api/sync/batch' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const items = body.items;
    if (!Array.isArray(items)) {
      return jsonResponse({ success: false, error: 'items must be an array' }, 400);
    }
    if (items.length > 100) {
      return jsonResponse({ success: false, error: 'Maximum 100 items allowed per sync batch' }, 400);
    }
    const result = await processOfflineSyncBatch(db, businessId, items);
    return jsonResponse({ success: true, ...result });
  }

  // =========================================================================
  // ADMIN AUTHENTICATION, INFRASTRUCTURE TELEMETRY & ADMIN MUNSHI
  // =========================================================================

  if (pathname === '/api/admin/login' && method === 'POST') {
    if (!checkSharedRateLimit('worker_admin_login', 10)) {
      return jsonResponse({ success: false, error: 'Too many admin login attempts. Please wait.' }, 429);
    }
    const body = await readJsonBody(request);
    const identifier = String(body.identifier || body.email || '').trim().toLowerCase();
    const secret = String(body.secret || body.password || body.accessKey || '').trim();
    const configuredKey = (env.ADMIN_ACCESS_KEY || '').trim();
    const configuredEmail = (env.ADMIN_EMAIL || '').trim().toLowerCase();

    if (configuredKey) {
      const emailOk = !configuredEmail || identifier === configuredEmail;
      if (!emailOk || secret !== configuredKey) {
        return jsonResponse({ success: false, error: 'Invalid admin credentials' }, 401);
      }
    } else if (env.ENVIRONMENT === 'production') {
      return jsonResponse({ success: false, error: 'Admin access key is not configured on server' }, 503);
    } else {
      const validIds = ['admin@asanibiz.pk', 'admin', 'my2828679@gmail.com'];
      const validSecrets = ['asani2026', '7860'];
      if (!validIds.includes(identifier) || !validSecrets.includes(secret)) {
        return jsonResponse({ success: false, error: 'Invalid admin credentials' }, 401);
      }
    }

    const email = identifier.includes('@') ? identifier : configuredEmail || 'admin@asanibiz.pk';
    const name = email === 'my2828679@gmail.com' ? 'Platform Owner (Super Admin)' : 'Chief Administrator';
    const issued = await issueAdminSession({ email, name, secret: sessionSecret });
    return jsonResponse(
      {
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
      },
      200,
      { 'Set-Cookie': buildAuthCookieHeader(issued.adminToken, { cookieName: AUTH_COOKIE_NAMES.ADMIN, maxAgeSeconds: 12 * 3600, isSecure }) }
    );
  }

  if (pathname === '/api/admin/session' && method === 'GET') {
    const admin = await requireWorkerAdminAuth(request, sessionSecret);
    return jsonResponse({
      success: true,
      authenticated: true,
      admin: {
        id: 'adm_super_01',
        email: admin.email,
        name: admin.name,
        role: 'super_admin',
      },
    });
  }

  if (pathname === '/api/admin/logout' && method === 'POST') {
    return jsonResponse(
      { success: true },
      200,
      { 'Set-Cookie': buildClearCookieHeader(AUTH_COOKIE_NAMES.ADMIN, isSecure) }
    );
  }

  if (pathname === '/api/admin/infrastructure-telemetry' && method === 'GET') {
    await requireWorkerAdminAuth(request, sessionSecret);
    let businessesList: Array<Record<string, any>> | undefined;
    const rawBusinesses = url.searchParams.get('businesses');
    if (rawBusinesses) {
      try {
        const parsed = JSON.parse(rawBusinesses);
        if (Array.isArray(parsed)) businessesList = parsed;
      } catch {
        // ignore invalid query JSON
      }
    }
    const totalTokens = workerAiUsageHistory.reduce((s, r) => s + r.tokensEstimated, 0);
    const costPkr = workerAiUsageHistory.reduce((s, r) => s + r.costPkrEstimated, 0);
    const telemetry = await getWorkerInfrastructureTelemetry(db, businessesList, {
      requests: workerAiUsageHistory.length,
      totalTokens,
      costPkr,
      workersAiConfigured: Boolean(runtimeCtx.ai?.isConfigured()),
    });
    return jsonResponse({ success: true, telemetry });
  }

  if (pathname === '/api/admin/munshi-chat' && method === 'POST') {
    await requireWorkerAdminAuth(request, sessionSecret);
    const body = await readJsonBody(request);
    const message = body.message;
    const language = typeof body.language === 'string' ? body.language : 'ur';

    if (!message || typeof message !== 'string' || !message.trim()) {
      return jsonResponse({ error: 'Message query is required' }, 400);
    }
    if (message.length > 4000) {
      return jsonResponse({ error: 'Message exceeds safety character limit' }, 413);
    }

    const bizCountRow = await db.queryFirst<{ cnt: number }>('SELECT COUNT(*) as cnt FROM businesses');
    const salesCountRow = await db.queryFirst<{ cnt: number }>('SELECT COUNT(*) as cnt FROM sales');
    const snapshot = {
      runtime: 'cloudflare-worker',
      totalBusinesses: Number(bizCountRow?.cnt || 0),
      totalSalesRecords: Number(salesCountRow?.cnt || 0),
      aiUsageRecordedInIsolate: workerAiUsageHistory.length,
    };

    const fallbackSummary =
      language === 'en'
        ? `Cloudflare Worker Telemetry Summary: ${snapshot.totalBusinesses} businesses and ${snapshot.totalSalesRecords} sales records active in D1.`
        : `کلاؤڈ فلیئر ورکر سسٹم مانیٹر: D1 ڈیٹا بیس میں ${snapshot.totalBusinesses} کاروبار اور ${snapshot.totalSalesRecords} سیلز ریکارڈز فعال ہیں۔`;

    const result = await runPlatformAdminMunshiChat({
      ai: runtimeCtx.ai,
      message,
      language,
      telemetrySnapshot: snapshot,
      fallbackSummaryReply: fallbackSummary,
    });

    return jsonResponse(result);
  }

  // =========================================================================
  // AI MUNSHI, PAPERCLIP DOCUMENTS, ACTIONS, CUSTOMER QUERY & SMART PARCHI
  // =========================================================================

  if (pathname === '/api/ai-munshi/business-xray' && (method === 'GET' || method === 'POST')) {
    const body = method === 'POST' ? await readJsonBody(request) : undefined;
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    await ensureBusinessExists(db, businessId);
    const agentRun = await runBusinessXrayReadOnlyAgent(db, businessId);
    const { dbSummary, todaySummary } = agentRun.summary;
    const alerts = agentRun.alerts;
    const productChecks = agentRun.products;

    // Deep deterministic checks: pricing, dead stock, stock-ledger mismatch, tied-up capital, and margin trend.

    const nowDate = new Date();
    const pakistanTodayForXray = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(nowDate);
    const pakistanDate = new Date(`${pakistanTodayForXray}T12:00:00.000Z`);
    const minusDays = (days: number) => { const d = new Date(pakistanDate); d.setUTCDate(d.getUTCDate() - days); return d.toISOString().slice(0, 10); };
    const last7Start = minusDays(6);
    const previous7Start = minusDays(13);
    const tomorrowIso = minusDays(-1);
    const marginRows = await db.queryAll<{ period: string; revenue_paisa: number; cogs_paisa: number }>(
      `SELECT CASE WHEN date(period_sales.created_at, '+5 hours') >= ? THEN 'recent' ELSE 'previous' END AS period,
        COALESCE(SUM(period_sales.revenue_paisa), 0) AS revenue_paisa,
        COALESCE(SUM(period_sales.cogs_paisa), 0) AS cogs_paisa
       FROM (SELECT s.id, s.created_at, s.total_amount_paisa AS revenue_paisa,
          COALESCE(SUM(si.quantity * si.purchase_price_paisa), 0) AS cogs_paisa
         FROM sales s LEFT JOIN sale_items si ON si.sale_id = s.id AND si.business_id = s.business_id
         WHERE s.business_id = ? AND s.is_voided = 0 AND date(s.created_at, '+5 hours') >= ? AND date(s.created_at, '+5 hours') < ?
         GROUP BY s.id) AS period_sales
       GROUP BY period`, [last7Start, businessId, previous7Start, tomorrowIso]);
    const recentMargin = marginRows.find((r) => r.period === 'recent');
    const previousMargin = marginRows.find((r) => r.period === 'previous');
    const creditFlowRows = await db.queryAll<{ period: string; net_credit_paisa: number }>(
      `SELECT CASE WHEN date(created_at, '+5 hours') >= ? THEN 'recent' ELSE 'previous' END AS period,
        SUM(CASE WHEN type = 'credit_given' THEN amount_paisa WHEN type = 'payment_received' THEN -amount_paisa ELSE 0 END) AS net_credit_paisa
       FROM khata_transactions WHERE business_id = ? AND party_type = 'customer' AND is_voided = 0
         AND date(created_at, '+5 hours') >= ? AND date(created_at, '+5 hours') < ? GROUP BY period`,
      [last7Start, businessId, previous7Start, tomorrowIso]);
    const recentCreditFlow = Number(creditFlowRows.find((r) => r.period === 'recent')?.net_credit_paisa || 0);
    const previousCreditFlow = Number(creditFlowRows.find((r) => r.period === 'previous')?.net_credit_paisa || 0);
    const marginPct = (row?: { revenue_paisa: number; cogs_paisa: number }) => row && row.revenue_paisa > 0
      ? ((row.revenue_paisa - row.cogs_paisa) / row.revenue_paisa) * 100 : null;

    // Deterministic Business X-Ray / Problem Detector: no LLM call and no database mutation.
    const insights: Array<{ id: string; severity: 'high' | 'medium' | 'info'; title: string; detail: string; recommendedAction: string }> = [];
    for (const product of productChecks) {
      if (product.current_stock <= product.low_stock_threshold) {
        insights.push({ id: `alert_stock_${product.id}`, severity: product.current_stock <= 0 ? 'high' : 'medium',
          title: product.current_stock <= 0 ? 'مال ختم ہو چکا ہے' : 'اسٹاک کم ہے',
          detail: `${product.name}: صرف ${product.current_stock} ${product.unit} باقی ہے۔`,
          recommendedAction: 'موجودہ اسٹاک کی تصدیق کریں اور ضرورت ہو تو خریداری درج کریں۔' });
      }
      if (product.current_stock > 0 && product.selling_price_paisa < product.purchase_price_paisa) {
        insights.push({ id: `xray_price_loss_${product.id}`, severity: 'high', title: 'قیمت خرید سے کم فروخت ہو رہی ہے',
          detail: `${product.name}: فروخت قیمت Rs. ${(product.selling_price_paisa / 100).toLocaleString('en-PK')}، درج شدہ خرید لاگت Rs. ${(product.purchase_price_paisa / 100).toLocaleString('en-PK')} سے کم ہے۔`,
          recommendedAction: 'قیمت تبدیل کرنے سے پہلے تازہ خرید لاگت اور فروخت کی قیمت کی تصدیق کریں۔' });
      }
      if (product.current_stock > 0 && product.purchase_price_paisa > 0 && product.selling_price_paisa >= product.purchase_price_paisa) {
        const margin = ((product.selling_price_paisa - product.purchase_price_paisa) / product.selling_price_paisa) * 100;
        if (margin <= 5) insights.push({ id: `xray_thin_margin_${product.id}`, severity: 'medium', title: 'اس پروڈکٹ کا منافع بہت کم ہے',
          detail: `${product.name}: دکان کے اخراجات سے پہلے فی آئٹم مارجن تقریباً ${margin.toFixed(1)}% ہے۔`,
          recommendedAction: 'قیمت بدلنے سے پہلے سپلائر لاگت، ڈسکاؤنٹ اور مقامی مارکیٹ ریٹ چیک کریں۔' });
      }
      if (product.current_stock > 0 && product.last_recorded_stock !== null && Math.abs(Number(product.last_recorded_stock) - Number(product.current_stock)) > 0.0001) {
        insights.push({ id: `xray_stock_mismatch_${product.id}`, severity: 'high', title: 'اسٹاک کے ریکارڈ میں فرق',
          detail: `${product.name}: موجودہ اسٹاک ${product.current_stock} ہے جبکہ آخری اسٹاک موومنٹ میں ${product.last_recorded_stock} درج ہے۔`,
          recommendedAction: 'اسٹاک خود گنیں اور تبدیلی کرنے سے پہلے موومنٹ ہسٹری دیکھیں۔' });
      }
      const lastActivity = product.last_movement_at || product.created_at;
      const lastActivityLocalDate = lastActivity ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(lastActivity)) : '';
      if (product.current_stock > 0 && lastActivityLocalDate && lastActivityLocalDate < minusDays(30)) {
        insights.push({ id: `xray_dead_stock_${product.id}`, severity: 'medium', title: 'ممکنہ سست اسٹاک',
          detail: `${product.name}: ${product.current_stock} ${product.unit} موجود ہیں؛ آخری اسٹاک موومنٹ ${lastActivityLocalDate} کو ہوئی تھی۔`,
          recommendedAction: 'سامان اور طلب چیک کریں؛ مارجن دیکھنے کے بعد ہی مناسب آفر پر غور کریں۔' });
      }
    }
    for (const alert of alerts) {
      insights.push({
        id: alert.id,
        severity: alert.severity === 'high' ? 'high' : alert.severity === 'medium' ? 'medium' : 'info',
        title: alert.title,
        detail: alert.description,
        recommendedAction: alert.type === 'low_stock' ? 'Review inventory and create a purchase entry if required.'
          : alert.type === 'customer_udhaar' ? 'Review the customer ledger and send a payment reminder after checking the balance.'
          : alert.type === 'salesman_unsettled' ? 'Reconcile the salesman collection against cash received.'
          : alert.type === 'expiry_wastage' ? 'Verify the affected batch and record wastage only after physical confirmation.'
          : alert.type === 'supplier_payable' ? 'Review the supplier ledger and agree a payment plan.'
          : 'Complete the daily closing after counting cash.',
      });
    }

    if (dbSummary.totalCustomerUdhaarPkr && dbSummary.totalCustomerUdhaarPkr > 0) {
      insights.push({ id: 'xray_total_udhaar', severity: dbSummary.totalCustomerUdhaarPkr >= 50000 ? 'high' : 'medium',
        title: 'Customer credit exposure', detail: `Total customer outstanding is Rs. ${dbSummary.totalCustomerUdhaarPkr.toLocaleString('en-PK')}.`,
        recommendedAction: 'Prioritize ledger review and collection follow-ups; do not mark any payment received until confirmed.' });
    }
    if (todaySummary.todaySalesPkr === 0) {
      insights.push({ id: 'xray_no_sales_today', severity: 'info', title: 'No sales recorded today',
        detail: 'No sale is currently recorded for today. This may simply mean the shop has not opened or sales have not yet been entered.',
        recommendedAction: 'Check whether today’s sales have been entered; no action is taken automatically.' });
    }

    const recentMarginPct = marginPct(recentMargin);
    const previousMarginPct = marginPct(previousMargin);
    if (recentMarginPct !== null && previousMarginPct !== null && previousMarginPct - recentMarginPct >= 5) {
      insights.push({ id: 'xray_margin_decline_7d', severity: 'high', title: 'مجموعی منافع کا مارجن کم ہوا ہے',
        detail: `مجموعی مارجن پچھلے سات دن کے ${previousMarginPct.toFixed(1)}% سے کم ہو کر تازہ سات دن میں ${recentMarginPct.toFixed(1)}% رہ گیا ہے۔`,
        recommendedAction: 'تبدیلی سے پہلے ڈسکاؤنٹ، خرید لاگت، پروڈکٹ مکس اور قیمتوں کا جائزہ لیں۔' });
    }
    if (recentCreditFlow > 500000 && recentCreditFlow > previousCreditFlow * 1.25) {
      insights.push({ id: 'xray_credit_risk_rising', severity: 'high', title: 'گاہکوں کا ادھار تیزی سے بڑھ رہا ہے',
        detail: `تازہ سات دن میں نیا خالص گاہک ادھار Rs. ${(recentCreditFlow / 100).toLocaleString('en-PK')} ہے، جو پچھلے سات دن سے زیادہ ہے۔`,
        recommendedAction: 'مزید ادھار دینے سے پہلے کریڈٹ حد اور پرانے بقایاجات کا جائزہ لیں۔' });
    }
    const tiedUpCapitalPkr = Number(dbSummary.totalStockValuePkr || 0) + Number(dbSummary.totalCustomerUdhaarPkr || 0);
    if (tiedUpCapitalPkr > 0) insights.push({ id: 'xray_tied_up_capital', severity: tiedUpCapitalPkr >= 100000 ? 'medium' : 'info',
      title: 'سرمایہ اسٹاک اور ادھار میں پھنسا ہوا ہے',
      detail: `تقریباً Rs. ${tiedUpCapitalPkr.toLocaleString('en-PK')} سرمایہ اسٹاک (Rs. ${Number(dbSummary.totalStockValuePkr || 0).toLocaleString('en-PK')}) اور گاہکوں کے ادھار (Rs. ${Number(dbSummary.totalCustomerUdhaarPkr || 0).toLocaleString('en-PK')}) میں پھنسا ہے۔`,
      recommendedAction: 'دستیاب نقدی بہتر کرنے کے لیے سست اسٹاک اور پرانے ادھار کا جائزہ لیں۔' });

    const uniqueInsights = Array.from(new Map(insights.map((item) => [item.id, item])).values()).slice(0, 20);
    const high = uniqueInsights.filter((item) => item.severity === 'high').length;
    const medium = uniqueInsights.filter((item) => item.severity === 'medium').length;
    return jsonResponse({ success: true, generatedAt: new Date().toISOString(), mode: 'deterministic_no_llm',
      summary: { ...dbSummary, ...todaySummary, tiedUpCapitalPkr: Math.round(tiedUpCapitalPkr), recent7DayGrossMarginPct: recentMarginPct === null ? null : Number(recentMarginPct.toFixed(1)), previous7DayGrossMarginPct: previousMarginPct === null ? null : Number(previousMarginPct.toFixed(1)) },
      health: high ? 'attention_required' : medium ? 'watch' : 'stable',
      counts: { total: uniqueInsights.length, high, medium, info: uniqueInsights.length - high - medium },
      insights: uniqueInsights,
      agent: { pattern: 'bounded_react_read_only', stepsExecuted: agentRun.stepsExecuted, maxSteps: MAX_READ_ONLY_AGENT_STEPS },
      safety: { readOnly: true, actionsExecuted: 0, approvalRequiredForMutations: true },
    });
  }

  if (pathname === '/api/ai-munshi/notifications' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const rows = await db.queryAll(`SELECT id, alert_key, alert_type, severity, title, description,
      recommended_action, first_seen_at, last_seen_at, acknowledged_at
      FROM business_alert_events WHERE business_id = ? AND resolved_at IS NULL
      ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, last_seen_at DESC LIMIT 50`, [businessId]);
    return jsonResponse({ success: true, notifications: rows, unreadCount: rows.filter((row: any) => !row.acknowledged_at).length });
  }

  if (pathname === '/api/ai-munshi/notifications/acknowledge' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const alertIds = Array.isArray(body.alertIds) ? body.alertIds.filter((id: unknown) => typeof id === 'string' && id.trim()).slice(0, 50) :
      typeof body.alertId === 'string' && body.alertId.trim() ? [body.alertId] : [];
    if (!alertIds.length) return jsonResponse({ success: false, error: 'alertId or alertIds is required' }, 400);
    let acknowledgedCount = 0;
    for (const alertId of alertIds) {
      const result = await db.execute('UPDATE business_alert_events SET acknowledged_at = ? WHERE business_id = ? AND id = ? AND resolved_at IS NULL',
        [new Date().toISOString(), businessId, alertId]);
      acknowledgedCount += result.changes;
    }
    return jsonResponse({ success: true, acknowledged: acknowledgedCount > 0, acknowledgedCount });
  }

  if (pathname === '/api/ai-munshi/capabilities' && method === 'GET') {
    return jsonResponse({
      success: true,
      ...(runtimeCtx.ai?.getCapabilities() || {}),
    });
  }

  if (pathname === '/api/ai-munshi/usage-stats' && method === 'GET') {
    await requireWorkerAdminAuth(request, sessionSecret);
    const totalCalls = workerAiUsageHistory.length;
    const totalTokens = workerAiUsageHistory.reduce((sum, r) => sum + r.tokensEstimated, 0);
    const totalCost = workerAiUsageHistory.reduce((sum, r) => sum + r.costPkrEstimated, 0);
    return jsonResponse({
      totalCalls,
      totalTokens,
      totalCostPkr: Math.round(totalCost * 100) / 100,
      recentUsage: workerAiUsageHistory.slice(-20).reverse(),
    });
  }

  if (pathname === '/api/ai-munshi/analyze-document' && method === 'POST') {
    const ct = request.headers.get('content-type') || '';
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
      const form = await request.formData();
      const bizOverride = form.get('businessId') ? String(form.get('businessId')) : undefined;
      businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, { businessId: bizOverride });
      const file = form.get('file');
      if (!file || typeof (file as Blob).arrayBuffer !== 'function') {
        return jsonResponse({ error: 'Multipart file field is required' }, 400);
      }
      const bytes = new Uint8Array(await (file as Blob).arrayBuffer());
      params = {
        filename: String((file as File).name || form.get('filename') || 'document'),
        mimeType: normalizeMimeType(String((file as File).type || form.get('mimeType') || 'image/jpeg')),
        base64Data: uint8ToBase64(bytes),
        extractedText: form.get('extractedText') ? String(form.get('extractedText')) : undefined,
        previewImageBase64: form.get('previewImageBase64') ? String(form.get('previewImageBase64')) : undefined,
        sourceChannel: (String(form.get('sourceChannel') || 'paperclip_document') as AttachmentSourceChannel),
        userPrompt: form.get('userPrompt') ? String(form.get('userPrompt')) : undefined,
        language: form.get('language') ? String(form.get('language')) : 'ur',
        createdBy: form.get('createdBy') ? String(form.get('createdBy')) : 'Owner',
      };
    } else {
      const body = await readJsonBody(request);
      businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
      if (!body.base64Data || typeof body.base64Data !== 'string') {
        return jsonResponse({ error: 'Document base64Data is required' }, 400);
      }
      params = {
        filename: String(body.filename || 'document'),
        mimeType: body.mimeType,
        base64Data: body.base64Data,
        extractedText: typeof body.extractedText === 'string' ? body.extractedText : undefined,
        previewImageBase64: typeof body.previewImageBase64 === 'string' ? body.previewImageBase64 : undefined,
        sourceChannel: (body.sourceChannel || 'paperclip_document') as AttachmentSourceChannel,
        userPrompt: typeof body.userPrompt === 'string' ? body.userPrompt : undefined,
        language: typeof body.language === 'string' ? body.language : 'ur',
        createdBy: typeof body.createdBy === 'string' ? body.createdBy : 'Owner',
      };
    }

    if (!checkSharedRateLimit(`worker_doc_${businessId}`, 25)) {
      return jsonResponse({ success: false, error: 'Too many document requests. Please wait a minute.' }, 429);
    }

    const review = await analyzeDocumentAttachment(db, storage, runtimeCtx.ai, {
      businessId,
      ...params,
    });
    return jsonResponse({ success: true, review });
  }

  if (pathname === '/api/ai-munshi/documents' && method === 'GET') {
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret);
    const limit = parseLimit(url.searchParams.get('limit'), 30, 100);
    const rows = await db.queryAll<Record<string, any>>(
      `SELECT id, r2_key, original_filename, mime_type, file_size_bytes, sha256_hash,
              source_channel, document_type, status, linked_entity_type, linked_entity_id,
              duplicate_of_id, extracted_text, r2_deleted_at, created_at, updated_at
       FROM document_attachments
       WHERE business_id = ? AND status != 'deleted'
       ORDER BY created_at DESC LIMIT ?`,
      [businessId, limit]
    );
    return jsonResponse({ success: true, documents: rows });
  }

  if (pathname === '/api/ai-munshi/commit-document' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    if (!body.attachmentId || typeof body.attachmentId !== 'string') {
      return jsonResponse({ success: false, error: 'attachmentId is required' }, 400);
    }
    const committed = await commitReviewedDocument(db, storage, businessId, body as any);
    return jsonResponse(committed);
  }

  if (pathname === '/api/ai-munshi/chat' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const message = body.message;
    const language = typeof body.language === 'string' ? body.language : 'ur-roman';

    if (!message || typeof message !== 'string') {
      return jsonResponse({ error: 'Message is required' }, 400);
    }
    if (message.length > 4000) {
      return jsonResponse({ error: 'Message exceeds safety character limit of 4,000 characters' }, 413);
    }

    const businessName = String(body.businessProfile?.businessName || 'Meri Dukaan');

    if (!checkSharedRateLimit(`worker_chat_${businessId}`, 30)) {
      return jsonResponse(
        {
          reply: 'Janab, bohot ziada requests ki wajah se thora intezar karein (Rate limit reached).',
          speechSynthesisText: 'Baraye meherbani thora intezar karein.',
          rateLimited: true,
        },
        429
      );
    }

    await ensureBusinessExists(db, businessId);
    const storedMemory = await getAIMunshiStoredMemory(db, businessId);
    const rememberMatch = message.match(/^(?:\/remember|remember that|yaad rakho|یاد رکھو|ياد رکو)\s*[:\-]?\s*(.+)$/i);
    if (rememberMatch?.[1]?.trim()) {
      await rememberAIMunshiFact(db, businessId, rememberMatch[1]);
      const reply = language === 'en' ? 'Saved this as a business-specific AI Munshi memory.'
        : language === 'ur-roman' ? 'Ye baat isi dukaan ki AI Munshi memory mein save kar li hai.'
        : language === 'sd' ? 'هيءَ ڳالهه هن دڪان جي اي آءِ منشي يادگيريءَ ۾ محفوظ ڪئي وئي آهي.'
        : language === 'pa' ? 'ਇਹ ਗੱਲ ਇਸ ਦੁਕਾਨ ਦੀ AI ਮੁਨਸ਼ੀ ਯਾਦ ਵਿੱਚ ਸੰਭਾਲ ਲਈ ਗਈ ਹੈ।'
        : language === 'ps' ? 'دا خبره د همدې دوکان د AI منشي په حافظه کې وساتل شوه.'
        : 'یہ بات اسی دکان کی منشی میموری میں محفوظ کر لی گئی ہے.';
      return jsonResponse({ reply, languageDetected: language, actionProposal: null, speechSynthesisText: reply,
        routingSource: 'local_rule_engine', modelUsed: 'local-memory-manager', provider: 'local-rule-engine', tokensUsed: 0, costPkrEstimated: 0, executionSpeedMs: 0 });
    }
    const { dbSummary, todaySummary } = await getWorkerBusinessDbSummary(db, businessId);
    const suppliedHistory = Array.isArray(body.conversationHistory) ? body.conversationHistory.filter((turn: any) => !(turn?.role === 'user' && turn?.content === message)) : [];
    const relevantFacts = getRelevantAIMunshiFacts(storedMemory.longTermFacts, message);
    const memoryHistory = [
      ...(isRelevantAIMunshiSummary(storedMemory.rollingSummary, message)
        ? [{ role: 'assistant', content: `Relevant earlier business conversation summary: ${storedMemory.rollingSummary}` }]
        : []),
      ...(relevantFacts.length ? [{ role: 'assistant', content: `Relevant saved shop facts: ${relevantFacts.join(' | ')}` }] : []),
      ...(storedMemory.recentTurns.length ? storedMemory.recentTurns.slice(-5) : suppliedHistory.slice(-5)),
      { role: 'user', content: message },
    ].slice(-8);

    if (body.stream === true) {
      const stream = await tryStreamPlatformMunshiChat({
        ai: runtimeCtx.ai,
        businessId,
        businessName,
        message,
        language,
        businessProfile: body.businessProfile,
        contextData: body.contextData,
        attachedDocumentContext: body.attachedDocumentContext || null,
        conversationHistory: memoryHistory,
        dbSummary,
        todaySummary,
      });

      if (stream) {
        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            'X-AsaniBiz-Runtime': 'cloudflare-worker',
          },
        });
      }
    }

    const result = await runPlatformMunshiChat({
      ai: runtimeCtx.ai,
      businessId,
      businessName,
      message,
      language,
      businessProfile: body.businessProfile,
      contextData: body.contextData,
      attachedDocumentContext: body.attachedDocumentContext || null,
      conversationHistory: memoryHistory,
      dbSummary,
      todaySummary,
      lookupCustomerKhata: (q) => lookupWorkerCustomerKhata(db, businessId, q),
    });

    try {
      await appendAIMunshiStoredTurn(db, businessId, 'user', message);
      await appendAIMunshiStoredTurn(db, businessId, 'assistant', result.reply);
    } catch (memoryError) {
      console.error(JSON.stringify({ event: 'ai_munshi_memory_write_failed', businessId, error: String(memoryError) }));
    }

    if (result.tokensUsed > 0) {
      recordWorkerAiUsage({
        id: 'ai_' + Date.now(),
        businessId,
        businessName,
        model: result.modelUsed || WORKERS_AI_MODELS.TEXT_PRIMARY,
        promptLength: message.length,
        tokensEstimated: result.tokensUsed,
        costPkrEstimated: result.costPkrEstimated,
        timestamp: new Date().toISOString(),
        success: true,
        routingSource: result.routingSource,
      });
    }

    return jsonResponse(result);
  }

  if (pathname === '/api/ai-munshi/execute-action' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessOwnerAuth(request, db, sessionSecret, body);
    const { action, userApproved = false, createdBy = 'Owner' } = body;

    if (!action || typeof action.type !== 'string' || !action.details || typeof action.details !== 'object' || Array.isArray(action.details)) {
      return jsonResponse({ error: 'Action object with valid type and details is required' }, 400);
    }
    const auditId = `aia_${crypto.randomUUID()}`;
    const auditDetails = JSON.stringify(action.details).slice(0, 4000);
    const auditAt = new Date().toISOString();
    const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
      ? body.idempotencyKey.trim().slice(0, 128) : null;
    if (userApproved !== true) {
      try {
        await db.execute(`INSERT INTO ai_action_audit_logs (id, business_id, action_type, details_json, approved, status, result_message, created_at)
          VALUES (?, ?, ?, ?, 0, 'denied', ?, ?)`, [auditId, businessId, action.type.slice(0, 80), auditDetails, 'Action blocked: explicit confirmation missing.', auditAt]);
      } catch (auditError) { console.error(JSON.stringify({ event: 'ai_action_audit_write_failed', businessId, error: String(auditError) })); }
      return jsonResponse({ error: 'Action rejected: User confirmation is strictly required.' }, 403);
    }

    if (idempotencyKey) {
      const prior = await db.queryFirst<{ status: string; result_json: string | null; result_message: string | null }>(
        'SELECT status, result_json, result_message FROM ai_action_audit_logs WHERE business_id = ? AND idempotency_key = ?', [businessId, idempotencyKey]);
      if (prior) {
        if (prior.status === 'succeeded' && prior.result_json) {
          try { return jsonResponse({ success: true, ...(JSON.parse(prior.result_json) as Record<string, unknown>), idempotentReplay: true }); }
          catch { return jsonResponse({ error: 'The previous action completed, but its cached result could not be read.' }, 409); }
        }
        return jsonResponse({ error: prior.status === 'processing' ? 'This action is already processing.' : prior.result_message || 'This action was already attempted; create a new proposal before retrying.' }, 409);
      }
      try {
        await db.execute(`INSERT INTO ai_action_audit_logs (id, business_id, action_type, details_json, approved, idempotency_key, status, result_message, created_at)
          VALUES (?, ?, ?, ?, 1, ?, 'processing', 'Action is being processed.', ?)`, [auditId, businessId, action.type.slice(0, 80), auditDetails, idempotencyKey, auditAt]);
      } catch (insertError) {
        const raced = await db.queryFirst<{ status: string; result_json: string | null; result_message: string | null }>(
          'SELECT status, result_json, result_message FROM ai_action_audit_logs WHERE business_id = ? AND idempotency_key = ?', [businessId, idempotencyKey]);
        if (raced?.status === 'succeeded' && raced.result_json) {
          try { return jsonResponse({ success: true, ...(JSON.parse(raced.result_json) as Record<string, unknown>), idempotentReplay: true }); } catch { /* Return conflict below. */ }
        }
        return jsonResponse({ error: raced?.result_message || 'This action is already being processed.' }, 409);
      }
    }

    let result: Awaited<ReturnType<typeof executeAIMunshiAction>>;
    try {
      result = await executeAIMunshiAction(db, businessId, {
        type: action.type,
        details: action.details,
        userApproved: true,
        createdBy,
      });
    } catch (error) {
      const failureMessage = String(error instanceof Error ? error.message : error).slice(0, 500);
      try {
        if (idempotencyKey) {
          await db.execute(`UPDATE ai_action_audit_logs SET status = 'failed', result_message = ? WHERE business_id = ? AND idempotency_key = ?`, [failureMessage, businessId, idempotencyKey]);
        } else {
          await db.execute(`INSERT INTO ai_action_audit_logs (id, business_id, action_type, details_json, approved, status, result_message, created_at)
            VALUES (?, ?, ?, ?, 1, 'failed', ?, ?)`, [auditId, businessId, action.type.slice(0, 80), auditDetails, failureMessage, auditAt]);
        }
      } catch (auditError) { console.error(JSON.stringify({ event: 'ai_action_audit_write_failed', businessId, error: String(auditError) })); }
      throw error;
    }
    try {
      if (idempotencyKey) {
        await db.execute(`UPDATE ai_action_audit_logs SET status = 'succeeded', result_message = ?, result_json = ? WHERE business_id = ? AND idempotency_key = ?`,
          [String(result.message || 'Action completed').slice(0, 500), JSON.stringify(result), businessId, idempotencyKey]);
      } else {
        await db.execute(`INSERT INTO ai_action_audit_logs (id, business_id, action_type, details_json, approved, status, result_message, result_json, created_at)
          VALUES (?, ?, ?, ?, 1, 'succeeded', ?, ?, ?)`, [auditId, businessId, action.type.slice(0, 80), auditDetails, String(result.message || 'Action completed').slice(0, 500), JSON.stringify(result), auditAt]);
      }
    } catch (auditError) { console.error(JSON.stringify({ event: 'ai_action_audit_write_failed', businessId, error: String(auditError) })); }
    return jsonResponse({ success: true, ...result });
  }

  if (pathname === '/api/ai-munshi/action-history' && method === 'GET') {
    const businessId = await requireWorkerBusinessOwnerAuth(request, db, sessionSecret);
    const rows = await db.queryAll(`SELECT id, action_type, approved, status, result_message, created_at
      FROM ai_action_audit_logs WHERE business_id = ? ORDER BY created_at DESC LIMIT 50`, [businessId]);
    return jsonResponse({ success: true, actions: rows });
  }

  if (pathname === '/api/ai-munshi/query-customer' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { query } = body;
    if (!query || typeof query !== 'string' || !query.trim()) {
      return jsonResponse({ error: 'Query parameter is required' }, 400);
    }
    const data = await getCustomerKhataByNameOrPhone(db, businessId, query);
    return jsonResponse({ success: true, ...data });
  }

  if ((pathname === '/api/ai/scan-receipt' || pathname === '/api/ai/scan-parchi') && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const imageBase64 = body.imageBase64;
    const mimeType = typeof body.mimeType === 'string' ? body.mimeType : 'image/jpeg';

    if (!imageBase64 || typeof imageBase64 !== 'string') {
      return jsonResponse({ success: false, error: 'Image base64 data is required' }, 400);
    }

    if (!checkSharedRateLimit(`worker_vision_${businessId}`, 20)) {
      return jsonResponse({ success: false, error: 'Rate limit exceeded for receipt scanning' }, 429);
    }

    const result = await runPlatformReceiptScan({
      ai: runtimeCtx.ai,
      imageBase64,
      mimeType,
      language: typeof body.language === 'string' ? body.language : 'ur',
    });
    await persistTransientReceiptOcr(db, businessId, imageBase64, result, String(body.filename || 'receipt.jpg'));

    const usage = estimateTokensAndCostPkr(1200, JSON.stringify(result).length);
    if (!result.offlineFallback) {
      recordWorkerAiUsage({
        id: 'vision_' + Date.now(),
        businessId,
        businessName: 'Receipt Vision Scan',
        model: result.modelUsed || WORKERS_AI_MODELS.VISION_PRIMARY,
        promptLength: 1200,
        tokensEstimated: usage.totalTokens,
        costPkrEstimated: usage.costPkr,
        timestamp: new Date().toISOString(),
        success: true,
        routingSource: 'ai_model_primary',
      });
    }

    return jsonResponse({
      success: true,
      data: {
        ...result,
        vendorName: result.partyName || result.vendorName || 'نامعلوم پارٹی',
        customerName: result.billType === 'sale' ? result.partyName || result.customerName || 'عام گاہک' : null,
        totalAmount: result.grandTotal !== undefined ? result.grandTotal : result.totalAmount,
      },
    });
  }

  if (pathname === '/api/ai/scan-receipt-batch' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    if (!checkSharedRateLimit(`worker_vision_${businessId}`, 20)) {
      return jsonResponse({ success: false, error: 'Rate limit exceeded for batch receipt scanning' }, 429);
    }

    const images = Array.isArray(body.images) ? body.images : [];
    if (images.length === 0) {
      return jsonResponse({ success: false, error: 'Images array is required for batch scanning.' }, 400);
    }
    if (images.length > 15) {
      return jsonResponse({ success: false, error: 'Maximum 15 images allowed per batch.' }, 400);
    }

    const results: Array<Record<string, unknown>> = [];
    for (let i = 0; i < images.length; i++) {
      const img = images[i] as Record<string, any>;
      const imgId = img?.id || `parchi_${i + 1}_${Date.now()}`;
      if (!img?.imageBase64) {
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
        imageBase64: String(img.imageBase64),
        mimeType: typeof img.mimeType === 'string' ? img.mimeType : 'image/jpeg',
      });
      await persistTransientReceiptOcr(db, businessId, String(img.imageBase64), parsed, String(img.filename || `receipt-${i + 1}.jpg`));
      results.push({
        id: imgId,
        success: true,
        ...parsed,
        vendorName: parsed.partyName || parsed.vendorName || `سپلائر پرچی #${i + 1}`,
        customerName: parsed.billType === 'sale' ? parsed.partyName || 'عام گاہک' : null,
        totalAmount: parsed.grandTotal !== undefined ? parsed.grandTotal : parsed.totalAmount,
      });
    }

    return jsonResponse({
      success: true,
      count: results.length,
      results,
    });
  }

  if (pathname === '/api/ai/save-parsed-bills' && method === 'POST') {
    const body = await readJsonBody(request);
    const businessId = await requireWorkerBusinessAuth(request, db, sessionSecret, body);
    const { bills = [], approvedBy = 'Owner' } = body;

    if (!Array.isArray(bills) || bills.length === 0) {
      return jsonResponse({ success: false, error: 'Bills array is required.' }, 400);
    }
    if (bills.length > 50) {
      return jsonResponse({ success: false, error: 'Maximum 50 bills allowed per batch.' }, 400);
    }

    const savedResults = await saveApprovedParsedBills(db, businessId, bills, approvedBy);
    return jsonResponse({
      success: true,
      message: `${savedResults.length} پرچیاں کھاتے اور اسٹاک میں کامیابی سے درج کر دی گئیں۔`,
      savedCount: savedResults.length,
      results: savedResults,
    });
  }

  return jsonResponse(
    {
      success: false,
      error: `Route not found: ${method} ${pathname}`,
      runtime: 'cloudflare-worker',
    },
    404
  );
}

async function runDailyBusinessBackups(env: WorkerEnv): Promise<void> {
  if (!env.DB || !env.DOCUMENTS_BUCKET) return;
  const runtime = createCloudflareRuntimeContext(env);
  const businesses = await runtime.db.queryAll<{ id: string }>('SELECT id FROM businesses');
  const now = Date.now();
  for (const business of businesses) {
    try {
      const latest = await runtime.db.queryFirst<{ created_at: string }>(
        'SELECT created_at FROM backups_metadata WHERE business_id = ? ORDER BY created_at DESC LIMIT 1',
        [business.id]
      );
      const lastAt = latest?.created_at ? Date.parse(latest.created_at) : 0;
      if (!Number.isFinite(lastAt) || now - lastAt >= 24 * 60 * 60 * 1000) {
        await exportBusinessBackup(runtime.db, runtime.storage, business.id, {
          saveToR2: true,
          createdBy: 'AsaniBiz Automatic Daily Backup',
        });
      }
    } catch (error) {
      console.error(JSON.stringify({ event: 'business_backup_failed', businessId: business.id, error: String(error) }));
    }
  }
}

export const scheduled = (controller: { scheduledTime: number; cron: string }, env: WorkerEnv, ctx: WorkerExecutionContext): void => {
  if (!env.DB) return;
  const monitorDb = new D1DatabaseAdapter(env.DB);
  ctx.waitUntil(Promise.all([
    runProactiveBusinessMonitor(monitorDb).catch((error) => {
      console.error(JSON.stringify({ event: 'proactive_business_monitor_failed', cron: controller.cron, error: String(error) }));
    }),
    runDailyBusinessBackups(env).catch((error) => {
      console.error(JSON.stringify({ event: 'daily_business_backup_job_failed', cron: controller.cron, error: String(error) }));
    }),
  ]));
};

async function persistTransientReceiptOcr(
  db: PlatformDatabase,
  businessId: string,
  imageBase64: string,
  parsed: Record<string, any>,
  filename: string,
): Promise<void> {
  const rawText = String(parsed.rawText || '').trim();
  if (rawText.length < 5) return; // Never create a false impression of a successful transcription.
  const now = new Date().toISOString();
  const id = generateId('att');
  const sha256 = await sha256Hex(new TextEncoder().encode(imageBase64));
  const docType = parsed.billType === 'sale' ? 'sale_receipt' : 'purchase_bill';
  const key = `no-r2/${businessId}/${id}`; // metadata sentinel only; no image is written to R2.
  await db.execute(
    `INSERT INTO document_attachments (
      id, business_id, r2_key, original_filename, mime_type, file_size_bytes,
      sha256_hash, source_channel, document_type, extracted_json, extracted_text,
      extraction_completed_at, status, created_by, r2_deleted_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'image/jpeg', ?, ?, 'receipt_scanner', ?, ?, ?, ?, 'extracted', 'Owner', ?, ?, ?)`,
    [id, businessId, key, (filename || `receipt-${now.slice(0,10)}.jpg`).slice(0,180),
     Math.floor(imageBase64.length * 0.75), sha256, docType, JSON.stringify(parsed), rawText,
     now, now, now, now]
  );
}

export default {
  async fetch(request: Request, env: WorkerEnv, _ctx: WorkerExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/health' || url.pathname.startsWith('/api/')) {
      try {
        if (!env.DB || !env.DOCUMENTS_BUCKET) {
          if (url.pathname === '/health' || url.pathname === '/api/health') {
            return jsonResponse({
              status: 'ok',
              name: 'AsaniBiz Worker Server',
              runtime: 'cloudflare-worker',
              d1Configured: Boolean(env.DB),
              r2Configured: Boolean(env.DOCUMENTS_BUCKET),
              workersAIConfigured: Boolean(env.AI),
              timestamp: new Date().toISOString(),
            });
          }
          return jsonResponse(
            {
              error: 'Cloudflare bindings (DB / DOCUMENTS_BUCKET) are not configured in this environment.',
              runtime: 'cloudflare-worker',
            },
            503
          );
        }

        const runtimeCtx = createCloudflareRuntimeContext(env);
        return await handleApiRequest(request, env, runtimeCtx);
      } catch (err: unknown) {
        return sendWorkerError(err, 'Worker internal error');
      }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('AsaniBiz Worker active. Static ASSETS binding not attached.', {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  },
};
