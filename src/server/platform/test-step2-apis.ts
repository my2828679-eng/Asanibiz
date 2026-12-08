import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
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
 * Step 2 End-to-End API Audit & Parity Test Suite
 * Tests BOTH runtimes:
 *  1) Express + SQLite Preview (`server.ts` over real HTTP)
 *  2) Cloudflare Worker (`worker.fetch` over Mock D1/R2/AI) across all 66 routes
 *  3) Cross-runtime PBKDF2-SHA256 PIN interoperability
 */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asanibiz-step2-test-'));
const tmpDbFile = path.join(tmpDir, 'test.sqlite');
process.env.ASANIBIZ_NO_LISTEN = '1';
process.env.DATABASE_FILE = tmpDbFile;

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
    prepare(query: string) {
      return makeStmt(query);
    },
    async batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      const results: D1Result<T>[] = [];
      raw.exec('BEGIN IMMEDIATE');
      try {
        for (const s of statements) {
          results.push(await s.run<T>());
        }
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

type Requester = (
  method: string,
  urlPath: string,
  options?: { body?: unknown; headers?: Record<string, string> }
) => Promise<{ status: number; data: any }>;

async function runCoreSuite(name: string, req: Requester, ops?: { verifyPinHashInDb?: (bizId: string) => string | null }) {
  const BIZ_A = 'biz_alpha_01';
  const BIZ_B = 'biz_beta_02';

  // Fail-closed check before authentication
  {
    const unauth = await req('GET', '/api/financial/accounts', { headers: { 'x-business-id': BIZ_A } });
    assert.equal(unauth.status, 401, `${name}: unauthenticated call must return 401`);
  }

  // Mint signed sessions for BIZ_A, BIZ_B, and Platform Admin
  const sessA = await req('POST', '/api/auth/session', {
    headers: { 'x-business-id': BIZ_A },
    body: { businessId: BIZ_A, name: 'Alpha Store' },
  });
  assert.equal(sessA.status, 200, `${name}: POST /api/auth/session for BIZ_A must succeed`);
  assert.ok(sessA.data.sessionToken, `${name}: sessionToken missing for BIZ_A`);

  const sessB = await req('POST', '/api/auth/session', {
    headers: { 'x-business-id': BIZ_B },
    body: { businessId: BIZ_B, name: 'Beta Store' },
  });
  assert.equal(sessB.status, 200, `${name}: POST /api/auth/session for BIZ_B must succeed`);

  const adminSess = await req('POST', '/api/admin/login', {
    body: { identifier: 'admin@asanibiz.pk', secret: process.env.ADMIN_ACCESS_KEY || 'asani2026' },
  });
  assert.equal(adminSess.status, 200, `${name}: admin login must succeed`);
  assert.ok(adminSess.data.adminToken, `${name}: adminToken missing`);

  const hA = { 'x-business-id': BIZ_A, Authorization: `Bearer ${sessA.data.sessionToken}` };
  const hB = { 'x-business-id': BIZ_B, Authorization: `Bearer ${sessB.data.sessionToken}` };
  const hAdmin = { Authorization: `Bearer ${adminSess.data.adminToken}` };

  // Cross-tenant spoofing check: BIZ_A token claiming x-business-id: BIZ_B must return 403
  {
    const spoofRes = await req('GET', '/api/financial/accounts', {
      headers: { 'x-business-id': BIZ_B, Authorization: `Bearer ${sessA.data.sessionToken}` },
    });
    assert.equal(spoofRes.status, 403, `${name}: cross-tenant header spoofing must fail with 403`);
  }

  // 1. Health & Platform & Integrations
  {
    const r1 = await req('GET', '/health');
    assert.equal(r1.status, 200);
    assert.equal(r1.data.status, 'ok');

    const r2 = await req('GET', '/api/health');
    assert.equal(r2.status, 200);

    const r3 = await req('GET', '/api/platform/runtime');
    assert.equal(r3.status, 200);
    assert.equal(r3.data.success, true);

    const r4 = await req('GET', '/api/integrations/status');
    assert.equal(r4.status, 200);
    assert.ok(r4.data.workersAI);
  }

  // 2. Strict Business-ID Validation & Input Rejection
  {
    const badBiz = await req('GET', '/api/financial/accounts', {
      headers: { 'x-business-id': 'bad id!$', Authorization: `Bearer ${sessA.data.sessionToken}` },
    });
    assert.equal(badBiz.status, 400, `${name}: should reject malformed x-business-id`);

    const badTx = await req('POST', '/api/financial/transaction', {
      headers: hA,
      body: { accountType: 'cash', type: 'money_in', amount: 'abc' },
    });
    assert.equal(badTx.status, 400, `${name}: should reject NaN amount`);

    const negExp = await req('POST', '/api/expenses', {
      headers: hA,
      body: { category: 'Chai', amount: -50 },
    });
    assert.equal(negExp.status, 400, `${name}: should reject negative expense`);

    const badPeriod = await req('GET', '/api/reports/periodic?period=yearly', { headers: hA });
    assert.equal(badPeriod.status, 400, `${name}: should reject invalid periodic report period`);

    const badExecute = await req('POST', '/api/ai-munshi/execute-action', {
      headers: hA,
      body: { action: { type: 'ADD_EXPENSE', details: { amount: 100 } }, userApproved: false },
    });
    assert.equal(badExecute.status, 403, `${name}: execute-action must block userApproved !== true`);

    const missingApproval = await req('POST', '/api/ai-munshi/execute-action', {
      headers: hA,
      body: { action: { type: 'ADD_EXPENSE', details: { category: 'Tea', amount: 100 } } },
    });
    assert.equal(missingApproval.status, 403, `${name}: execute-action must reject missing approval`);
    const deniedHistory = await req('GET', '/api/ai-munshi/action-history', { headers: hA });
    assert.equal(deniedHistory.status, 200, `${name}: action audit history should be available`);
    assert.ok(deniedHistory.data.actions.some((entry: any) => entry.status === 'denied' && entry.approved === 0));

    const giantPrompt = await req('POST', '/api/admin/munshi-chat', {
      headers: hAdmin,
      body: { message: 'x'.repeat(4005), language: 'ur' },
    });
    assert.equal(giantPrompt.status, 413, `${name}: munshi-chat must reject >4000 chars`);
  }

  // 3. Financial Accounts, Transactions, Transfers, Customer/Supplier Payments, Reconcile
  let prodId = '';
  let custId = '';
  let suppId = '';
  {
    const accA = await req('GET', '/api/financial/accounts', { headers: hA });
    assert.equal(accA.status, 200);
    assert.equal(accA.data.accounts.length, 4);

    const txIn = await req('POST', '/api/financial/transaction', {
      headers: hA,
      body: { accountType: 'cash', type: 'money_in', amount: 10000, category: 'capital', description: 'Opening Cash' },
    });
    assert.equal(txIn.status, 200);
    assert.equal(txIn.data.account.currentBalance, 10000);

    const txList = await req('GET', '/api/financial/transactions?limit=10', { headers: hA });
    assert.equal(txList.status, 200);
    assert.ok(txList.data.transactions.length >= 1);

    const trf = await req('POST', '/api/financial/transfer', {
      headers: hA,
      body: { fromAccountType: 'cash', toAccountType: 'bank', amount: 2500, description: 'Bank Deposit' },
    });
    assert.equal(trf.status, 200);
    assert.equal(trf.data.fromAccount.currentBalance, 7500);
    assert.equal(trf.data.toAccount.currentBalance, 2500);

    // Multi-tenant isolation check: BIZ_B must have 0 balance!
    const accB = await req('GET', '/api/financial/accounts', { headers: hB });
    assert.equal(accB.status, 200);
    const cashB = accB.data.accounts.find((a: any) => a.type === 'cash');
    assert.equal(cashB.currentBalance, 0, `${name}: BIZ_B cash balance must remain isolated at 0`);
  }

  // 4. Purchases, Sales, Expenses & Product Variants
  {
    const purchRes = await req('POST', '/api/purchases', {
      headers: hA,
      body: {
        supplierName: 'Al-Noor Traders',
        items: [{ productName: 'Basmati Rice', quantity: 20, costPricePkr: 200, unit: 'kg' }],
        paidAmountPkr: 1000,
        paymentMethod: 'cash',
      },
    });
    assert.equal(purchRes.status, 200);
    assert.equal(purchRes.data.purchase.totalAmount, 4000);
    prodId = purchRes.data.items[0].product_id;
    suppId = purchRes.data.purchase.supplier_id;

    const purchList = await req('GET', '/api/purchases', { headers: hA });
    assert.equal(purchList.status, 200);
    assert.equal(purchList.data.purchases.length, 1);

    const varPost = await req('POST', `/api/products/${prodId}/variants`, {
      headers: hA,
      body: { name: '5kg Pack', purchasePrice: 1000, sellingPrice: 1300, initialStock: 4 },
    });
    assert.equal(varPost.status, 200);

    const varGet = await req('GET', `/api/products/${prodId}/variants`, { headers: hA });
    assert.equal(varGet.status, 200);
    assert.equal(varGet.data.variants.length, 1);

    const saleRes = await req('POST', '/api/sales', {
      headers: hA,
      body: {
        customerId: `cust_bilal_${name.replace(/[^a-zA-Z0-9]/g, '')}`,
        customerName: 'Bilal Ahmad',
        customerPhone: '03001112233',
        items: [{ productId: prodId, productName: 'Basmati Rice', quantity: 5, unitPricePkr: 300, unit: 'kg' }],
        paidAmountPkr: 500,
        paymentMethod: 'cash',
      },
    });
    assert.equal(saleRes.status, 200);
    assert.equal(saleRes.data.sale.totalAmount, 1500);
    custId = saleRes.data.sale.customer_id;

    const salesGet = await req('GET', '/api/sales', { headers: hA });
    assert.equal(salesGet.status, 200);
    assert.equal(salesGet.data.sales.length, 1);

    // Pay off part of customer credit & supplier payable
    const custPay = await req('POST', '/api/financial/customer-payment', {
      headers: hA,
      body: { customerId: custId, customerName: 'Bilal Ahmad', amount: 400, paymentMethod: 'easypaisa' },
    });
    assert.equal(custPay.status, 200);
    assert.equal(custPay.data.updatedCustomer.currentBalance, 600);

    const suppPay = await req('POST', '/api/financial/supplier-payment', {
      headers: hA,
      body: { supplierId: suppId, supplierName: 'Al-Noor Traders', amount: 1000, paymentMethod: 'cash' },
    });
    assert.equal(suppPay.status, 200);
    assert.equal(suppPay.data.updatedSupplier.payableBalance, 2000);

    const expPost = await req('POST', '/api/expenses', {
      headers: hA,
      body: { category: 'Electricity', amount: 300, paidVia: 'Cash', notes: 'Shop Bill' },
    });
    assert.equal(expPost.status, 200);

    const expGet = await req('GET', '/api/expenses', { headers: hA });
    assert.equal(expGet.status, 200);
    assert.equal(expGet.data.expenses.length, 1);
  }

  // 5. Staff & Salesman Module
  {
    const staffPost = await req('POST', '/api/staff', {
      headers: hA,
      body: { name: 'Kashif Ali', phone: '03012223344', role: 'Helper', salary: 25000 },
    });
    assert.equal(staffPost.status, 200);
    const staffId = staffPost.data.staff.id;

    const staffGet = await req('GET', '/api/staff', { headers: hA });
    assert.equal(staffGet.status, 200);
    assert.equal(staffGet.data.staff.length, 1);

    const stTx = await req('POST', '/api/staff/transaction', {
      headers: hA,
      body: { staffId, type: 'advance', amount: 500, paymentMethod: 'cash' },
    });
    assert.equal(stTx.status, 200);
    assert.equal(stTx.data.staff.advanceBalance, 500);

    const stTxList = await req('GET', `/api/staff/transactions?staffId=${staffId}`, { headers: hA });
    assert.equal(stTxList.status, 200);
    assert.equal(stTxList.data.transactions.length, 1);

    const smPost = await req('POST', '/api/salesmen', {
      headers: hA,
      body: { name: 'Usman Sales', phone: '03025556677', salary: 30000, commissionRatePercentage: 2 },
    });
    assert.equal(smPost.status, 200);
    const smId = smPost.data.salesman.id;

    const smList = await req('GET', '/api/salesmen', { headers: hA });
    assert.equal(smList.status, 200);
    assert.equal(smList.data.salesmen.length, 1);

    const smRec = await req('POST', '/api/salesmen/recovery', {
      headers: hA,
      body: { salesmanId: smId, customerId: custId, amount: 200 },
    });
    assert.equal(smRec.status, 200);
    assert.equal(smRec.data.cashInHand, 200);

    const smSettle = await req('POST', '/api/salesmen/settle', {
      headers: hA,
      body: { salesmanId: smId, depositAmount: 200, targetAccountType: 'cash' },
    });
    assert.equal(smSettle.status, 200);
    assert.equal(smSettle.data.remainingCashInHand, 0);

    const smComm = await req('POST', '/api/salesmen/commission-payout', {
      headers: hA,
      body: { salesmanId: smId, amount: 150, sourceAccountType: 'cash' },
    });
    assert.equal(smComm.status, 200);

    const smRep = await req('GET', `/api/salesmen/${smId}/report`, { headers: hA });
    assert.equal(smRep.status, 200);
  }

  // 6. Commissions, Transport, Assets, Liabilities, Returns, Specialized Tools
  {
    const commPayable = await req('POST', '/api/commissions', {
      headers: hA,
      body: { partyName: 'Broker Tariq', type: 'payable', amount: 500 },
    });
    assert.equal(commPayable.status, 200);
    const payRes = await req('POST', '/api/commissions/pay', {
      headers: hA,
      body: { commissionId: commPayable.data.commission.id, amount: 250, paymentMethod: 'cash' },
    });
    assert.equal(payRes.status, 200);

    const commRecv = await req('POST', '/api/commissions', {
      headers: hA,
      body: { partyName: 'Mill Commission', type: 'receivable', amount: 800 },
    });
    assert.equal(commRecv.status, 200);
    const recvRes = await req('POST', '/api/commissions/receive', {
      headers: hA,
      body: { commissionId: commRecv.data.commission.id, amount: 800, paymentMethod: 'cash' },
    });
    assert.equal(recvRes.status, 200);

    const commList = await req('GET', '/api/commissions', { headers: hA });
    assert.equal(commList.status, 200);
    assert.equal(commList.data.commissions.length, 2);

    const tripPost = await req('POST', '/api/transport/trips', {
      headers: hA,
      body: {
        vehicleNo: 'LHR-9900',
        driverName: 'Akram',
        route: 'Lahore -> Multan',
        freight: 5000,
        diesel: 2000,
        paidAmount: 2000,
        receivedAmount: 5000,
      },
    });
    assert.equal(tripPost.status, 200);
    const tripsGet = await req('GET', '/api/transport/trips', { headers: hA });
    assert.equal(tripsGet.status, 200);
    assert.equal(tripsGet.data.trips.length, 1);
    const tripSummary = await req('GET', '/api/transport/summary', { headers: hA });
    assert.equal(tripSummary.status, 200);

    const assetPost = await req('POST', '/api/assets', {
      headers: hA,
      body: { name: 'Freezer', category: 'Equipment', purchasePrice: 5000, paymentMethod: 'cash' },
    });
    assert.equal(assetPost.status, 200);
    const assetVal = await req('POST', `/api/assets/${assetPost.data.asset.id}/value`, {
      headers: hA,
      body: { currentValue: 4500 },
    });
    assert.equal(assetVal.status, 200);
    const assetsGet = await req('GET', '/api/assets', { headers: hA });
    assert.equal(assetsGet.status, 200);
    assert.equal(assetsGet.data.assets.length, 1);

    const liabPost = await req('POST', '/api/liabilities', {
      headers: hA,
      body: { name: 'Supplier Loan', type: 'personal_loan', creditorName: 'Haji Sahib', amount: 3000 },
    });
    assert.equal(liabPost.status, 200);
    const liabPay = await req('POST', '/api/liabilities/payment', {
      headers: hA,
      body: { liabilityId: liabPost.data.liability.id, amount: 1000, paymentMethod: 'cash' },
    });
    assert.equal(liabPay.status, 200);
    const liabGet = await req('GET', '/api/liabilities', { headers: hA });
    assert.equal(liabGet.status, 200);
    assert.equal(liabGet.data.liabilities[0].remainingBalance, 2000);
    const liabPmts = await req('GET', '/api/liabilities/payments', { headers: hA });
    assert.equal(liabPmts.status, 200);
    assert.equal(liabPmts.data.payments.length, 1);

    const saleRet = await req('POST', '/api/returns/sale', {
      headers: hA,
      body: { productId: prodId, quantity: 1, unitPrice: 300, refundAmount: 300, paymentMethod: 'cash' },
    });
    assert.equal(saleRet.status, 200);
    const purchRet = await req('POST', '/api/returns/purchase', {
      headers: hA,
      body: { productId: prodId, quantity: 1, costPrice: 200, refundAmount: 200, paymentMethod: 'cash' },
    });
    assert.equal(purchRet.status, 200);
    const retsGet = await req('GET', '/api/returns', { headers: hA });
    assert.equal(retsGet.status, 200);
    assert.equal(retsGet.data.returns.length, 2);

    const specPost = await req('POST', '/api/specialized-tools/entries', {
      headers: hA,
      body: { toolId: 'gold_calculator', referenceTitle: '22K Ring', entryData: { tola: 1 } },
    });
    assert.equal(specPost.status, 200);
    const specGet = await req('GET', '/api/specialized-tools/entries?toolId=gold_calculator', { headers: hA });
    assert.equal(specGet.status, 200);
    assert.equal(specGet.data.entries.length, 1);
    const specDel = await req('DELETE', `/api/specialized-tools/entries/${specPost.data.entry.id}`, { headers: hA });
    assert.equal(specDel.status, 200);
    const specDelMiss = await req('DELETE', '/api/specialized-tools/entries/missing_id', { headers: hA });
    assert.equal(specDelMiss.status, 404);
    const specWaste = await req('POST', '/api/specialized-tools/wastage', {
      headers: hA,
      body: { toolId: 'bakery_wastage', productId: prodId, productName: 'Basmati Rice', quantity: 0.5, estimatedLoss: 100 },
    });
    assert.equal(specWaste.status, 200);
  }

  // 7. Reconciliations, Reports, Smart Alerts, AI Munshi, Sync, Vision
  {
    const recPost = await req('POST', '/api/financial/reconcile', {
      headers: hA,
      body: { accountType: 'cash', physicalCountPkr: 5000, notes: 'Closing test', autoAdjust: false },
    });
    assert.equal(recPost.status, 200);
    const recGet = await req('GET', '/api/financial/reconciliations', { headers: hA });
    assert.equal(recGet.status, 200);
    assert.equal(recGet.data.history.length, 1);

    const compRep = await req('GET', '/api/reports/comprehensive', { headers: hA });
    assert.equal(compRep.status, 200);
    assert.ok(typeof compRep.data.summary.netProfitPkr === 'number');

    const perRep = await req('GET', '/api/reports/periodic?period=today', { headers: hA });
    assert.equal(perRep.status, 200);
    assert.ok(perRep.data.report.whatsappSummaryText.includes('آسانی بز'));

    const alerts = await req('GET', '/api/alerts/smart', { headers: hA });
    assert.equal(alerts.status, 200);
    assert.ok(Array.isArray(alerts.data.alerts));

    const xray = await req('GET', '/api/ai-munshi/business-xray', { headers: hA });
    assert.equal(xray.status, 200, `${name}: Business X-Ray should be available`);
    assert.equal(xray.data.mode, 'deterministic_no_llm');
    assert.equal(xray.data.safety?.readOnly, true);
    assert.equal(xray.data.safety?.actionsExecuted, 0);
    const notifications = await req('GET', '/api/ai-munshi/notifications', { headers: hA });
    assert.equal(notifications.status, 200, `${name}: notification inbox should be available`);
    assert.ok(Array.isArray(notifications.data.notifications));

    const caps = await req('GET', '/api/ai-munshi/capabilities');
    assert.equal(caps.status, 200);
    const usage = await req('GET', '/api/ai-munshi/usage-stats', { headers: hAdmin });
    assert.equal(usage.status, 200);

    const chatRes = await req('POST', '/api/ai-munshi/chat', {
      headers: hA,
      body: { message: 'Aaj ki total sale kitni hai?', language: 'ur-roman' },
    });
    assert.equal(chatRes.status, 200);
    assert.ok(chatRes.data.reply);

    const rememberRes = await req('POST', '/api/ai-munshi/chat', {
      headers: hA,
      body: { message: '/remember Shop closes at 10 PM', language: 'en' },
    });
    assert.equal(rememberRes.status, 200);
    assert.equal(rememberRes.data.tokensUsed, 0, `${name}: explicit memory saving must not call an LLM`);
    assert.equal(rememberRes.data.modelUsed, 'local-memory-manager');

    const execRes = await req('POST', '/api/ai-munshi/execute-action', {
      headers: hA,
      body: {
        action: { type: 'ADD_EXPENSE', details: { category: 'Tea', amount: 80, notes: 'Guests' } },
        userApproved: true,
      },
    });
    assert.equal(execRes.status, 200);
    assert.equal(execRes.data.success, true);
    const approvedHistory = await req('GET', '/api/ai-munshi/action-history', { headers: hA });
    assert.ok(approvedHistory.data.actions.some((entry: any) => entry.status === 'succeeded' && entry.approved === 1));

    const qCust = await req('POST', '/api/ai-munshi/query-customer', {
      headers: hA,
      body: { query: 'Bilal' },
    });
    assert.equal(qCust.status, 200);
    assert.ok(qCust.data.customer);

    const syncRes = await req('POST', '/api/sync/batch', {
      headers: hA,
      body: {
        items: [
          {
            id: 'off_1',
            type: 'customer_payment',
            payload: {
              partyType: 'customer',
              partyId: custId,
              partyName: 'Bilal Ahmad',
              type: 'payment_received',
              amountPkr: 50,
            },
          },
        ],
      },
    });
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.data.processed, 1);

    // Repeat identical sync batch item -> must skip idempotently!
    const syncDup = await req('POST', '/api/sync/batch', {
      headers: hA,
      body: {
        items: [
          {
            id: 'off_1',
            type: 'customer_payment',
            payload: {
              partyType: 'customer',
              partyId: custId,
              partyName: 'Bilal Ahmad',
              type: 'payment_received',
              amountPkr: 50,
            },
          },
        ],
      },
    });
    assert.equal(syncDup.status, 200);
    assert.equal(syncDup.data.skipped, 1);

    const saveBills = await req('POST', '/api/ai/save-parsed-bills', {
      headers: hA,
      body: {
        bills: [
          {
            billType: 'purchase',
            partyName: 'OCR Supplier',
            items: [{ name: 'Cooking Oil', quantity: 2, unitPricePkr: 500, totalPkr: 1000 }],
          },
        ],
      },
    });
    assert.equal(saveBills.status, 200);
    assert.equal(saveBills.data.savedCount, 1);

    const scan1 = await req('POST', '/api/ai/scan-receipt', {
      headers: hA,
      body: { imageBase64: 'dGVzdA==', mimeType: 'image/png', language: 'ur' },
    });
    assert.equal(scan1.status, 200);
    assert.equal(scan1.data.success, true);

    const scanAlias = await req('POST', '/api/ai/scan-parchi', {
      headers: hA,
      body: { imageBase64: 'dGVzdA==', mimeType: 'image/png', language: 'ur' },
    });
    assert.equal(scanAlias.status, 200);

    const scanBatch = await req('POST', '/api/ai/scan-receipt-batch', {
      headers: hA,
      body: { images: [{ id: 'p1', imageBase64: 'dGVzdA==' }] },
    });
    assert.equal(scanBatch.status, 200);
    assert.equal(scanBatch.data.count, 1);

    const adminTel = await req('GET', '/api/admin/infrastructure-telemetry', { headers: hAdmin });
    assert.equal(adminTel.status, 200);
    assert.ok(adminTel.data.telemetry.financialSummary);

    const adminChat = await req('POST', '/api/admin/munshi-chat', {
      headers: hAdmin,
      body: { message: 'Aaj AI ka kitna kharcha hua?', language: 'ur' },
    });
    assert.equal(adminChat.status, 200);
    assert.ok(adminChat.data.reply);
  }

  // 8. PBKDF2 PIN Set, Verify, PIN-Session Revocation, Fail-Closed (401), Rate-Limit (429)
  {
    const setPin = await req('POST', '/api/auth/pin-set', { headers: hA, body: { pin: '4321' } });
    assert.equal(setPin.status, 200);
    assert.equal(setPin.data.success, true);
    assert.ok(setPin.data.sessionToken, `${name}: pin-set should issue upgraded PIN sessionToken`);

    // Old unpinned session must be revoked & new session attempt without PIN must require PIN
    const oldTokenCheck = await req('GET', '/api/financial/accounts', { headers: hA });
    assert.equal(oldTokenCheck.status, 401, `${name}: unpinned session must be revoked after PIN is set`);

    const unpinnedLogin = await req('POST', '/api/auth/session', {
      headers: { 'x-business-id': BIZ_A },
      body: { businessId: BIZ_A },
    });
    assert.equal(unpinnedLogin.status, 401);
    assert.equal(unpinnedLogin.data.pinRequired, true);

    const pinnedHeader = { 'x-business-id': BIZ_A, Authorization: `Bearer ${setPin.data.sessionToken}` };
    const pinnedAccCheck = await req('GET', '/api/financial/accounts', { headers: pinnedHeader });
    assert.equal(pinnedAccCheck.status, 200, `${name}: PIN-authenticated token must access shop endpoints`);

    if (ops?.verifyPinHashInDb) {
      const stored = ops.verifyPinHashInDb(BIZ_A);
      assert.ok(stored && stored.startsWith('pbkdf2_sha256$'), `${name}: PIN must be stored with pbkdf2_sha256$`);
      assert.equal(stored.includes('4321'), false, `${name}: PIN must NEVER be stored in plaintext`);
    }

    const okPin = await req('POST', '/api/auth/pin-verify', { headers: pinnedHeader, body: { pin: '4321' } });
    assert.equal(okPin.status, 200);

    const badPin = await req('POST', '/api/auth/pin-verify', { headers: pinnedHeader, body: { pin: '0000' } });
    assert.equal(badPin.status, 401, `${name}: wrong PIN must return 401`);

    // Exhaust PIN rate limit (limit is 10/min, we already made 2 calls)
    let hit429 = false;
    for (let i = 0; i < 12; i++) {
      const r = await req('POST', '/api/auth/pin-verify', { headers: pinnedHeader, body: { pin: '0000' } });
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true, `${name}: PIN brute force must hit 429 rate limit`);
  }
}

async function runTests() {
  const { initSchema, getDatabase } = await import('../db/database.ts');
  const { app } = await import('../../../server.ts');
  const { default: worker } = await import('../../worker/index.ts');

  // 1) Express HTTP Server Test
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const expressReq: Requester = async (method, urlPath, options) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(options?.headers || {}),
      },
      body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };

  try {
    await runCoreSuite('Express+SQLite', expressReq, {
      verifyPinHashInDb: (bizId) => {
        const db = getDatabase();
        const row = db
          .prepare("SELECT password_hash FROM users WHERE business_id = ? AND role = 'owner' LIMIT 1")
          .get(bizId) as { password_hash?: string } | undefined;
        return row?.password_hash || null;
      },
    });
    console.log('  [PASS] Express + SQLite full API suite & security checks');

  // 2) Cloudflare Worker Mock D1/R2/AI Test (All 66 routes + 404 check)
  const { d1, raw } = createMockD1(initSchema);
  const r2 = createMockR2();
  const mockEnv: WorkerEnv = {
    DB: d1,
    DOCUMENTS_BUCKET: r2,
    ASSETS: {
      async fetch() {
        return new Response('<html>SPA</html>', { status: 200 });
      },
    },
  };
  const execCtx: WorkerExecutionContext = {
    waitUntil() {},
    passThroughOnException() {},
  };

  const workerReq: Requester = async (method, urlPath, options) => {
    const res = await worker.fetch(
      new Request(`https://asanibiz.example.com${urlPath}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(options?.headers || {}),
        },
        body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
      }),
      mockEnv,
      execCtx
    );
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };

  await runCoreSuite('CloudflareWorker+D1', workerReq, {
    verifyPinHashInDb: (bizId) => {
      const row = raw
        .prepare("SELECT password_hash FROM users WHERE business_id = ? AND role = 'owner' LIMIT 1")
        .get(bizId) as { password_hash?: string } | undefined;
      return row?.password_hash || null;
    },
  });

  // Unknown API route must return 404 (zero 501 stubs left)
  const unknownRes = await workerReq('GET', '/api/non-existent-route');
  assert.equal(unknownRes.status, 404, 'Worker must return 404 for unknown routes');
  console.log('  [PASS] Cloudflare Worker 66-route parity suite (zero 501s)');

  // 3) Cross-Runtime PBKDF2-SHA256 PIN Hash Interoperability Test
  const nodeDb = getDatabase();
  const nodeHashRow = nodeDb
    .prepare("SELECT password_hash FROM users WHERE business_id = ? AND role = 'owner' LIMIT 1")
    .get('biz_alpha_01') as { password_hash: string };
  assert.ok(nodeHashRow.password_hash.startsWith('pbkdf2_sha256$'));

  // Insert Node-generated hash into Worker D1 for a fresh business and verify via Worker
  const now = new Date().toISOString();
  raw
    .prepare(
      `INSERT INTO businesses (id, name, business_type, owner_name, phone, country, currency, preferred_language, theme_color, created_at, updated_at)
       VALUES ('biz_interop', 'Interop Shop', 'kiryana', 'Owner', '03000000000', 'Pakistan', 'PKR', 'ur', '#0a5e54', ?, ?)`
    )
    .run(now, now);
  raw
    .prepare(
      `INSERT INTO users (id, business_id, username, full_name, role, password_hash, created_at)
       VALUES ('user_interop', 'biz_interop', 'owner', 'Dukandaar', 'owner', ?, ?)`
    )
    .run(nodeHashRow.password_hash, now);

  const interopOk = await workerReq('POST', '/api/auth/pin-verify', {
    headers: { 'x-business-id': 'biz_interop' },
    body: { pin: '4321' },
  });
  assert.equal(interopOk.status, 200, 'Node PBKDF2 hash must verify cleanly inside Worker WebCrypto');
  assert.ok(interopOk.data.sessionToken, 'pin-verify must return authenticated sessionToken');

  const interopFail = await workerReq('POST', '/api/auth/pin-verify', {
    headers: { 'x-business-id': 'biz_interop' },
    body: { pin: '9999' },
  });
  assert.equal(interopFail.status, 401);

  // Reverse: Take Worker-generated hash and verify inside Node verifyOrSetShopPin
  const workerSet = await workerReq('POST', '/api/auth/pin-set', {
    headers: {
      'x-business-id': 'biz_interop',
      Authorization: `Bearer ${interopOk.data.sessionToken}`,
    },
    body: { pin: '7890' },
  });
  assert.equal(workerSet.status, 200);
  const workerHashRow = raw
    .prepare("SELECT password_hash FROM users WHERE business_id = ? AND role = 'owner' LIMIT 1")
    .get('biz_interop') as { password_hash: string };
  assert.ok(workerHashRow.password_hash.startsWith('pbkdf2_sha256$'));

  nodeDb
    .prepare(
      `INSERT OR IGNORE INTO businesses (id, name, business_type, owner_name, phone, country, currency, preferred_language, theme_color, created_at, updated_at)
       VALUES ('biz_interop_node', 'Interop Node Shop', 'kiryana', 'Owner', '03000000001', 'Pakistan', 'PKR', 'ur', '#0a5e54', ?, ?)`
    )
    .run(now, now);
  nodeDb
    .prepare(
      `INSERT OR REPLACE INTO users (id, business_id, username, full_name, role, password_hash, created_at)
       VALUES ('user_interop_node', 'biz_interop_node', 'owner', 'Dukandaar', 'owner', ?, ?)`
    )
    .run(workerHashRow.password_hash, now);
  const nodeVerifyWorkerHash = await expressReq('POST', '/api/auth/pin-verify', {
    headers: { 'x-business-id': 'biz_interop_node' },
    body: { pin: '7890' },
  });
  assert.equal(nodeVerifyWorkerHash.status, 200, 'Worker PBKDF2 hash must verify cleanly via Express HTTP');

  const { verifyOrSetShopPin } = await import('../db/operations.ts');
  const directCheck = verifyOrSetShopPin('biz_interop_node', '7890', false);
  assert.equal(directCheck.success, true, 'Worker PBKDF2 hash must verify cleanly inside Node crypto');
  console.log('  [PASS] Cross-runtime PBKDF2-SHA256 PIN interoperability (Node <-> Worker)');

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
    console.log('\nStep 2 API Audit & Parity Test Suite: ALL PASSED!');
  })
  .catch((err) => {
    console.error('Step 2 API Test Failed:', err);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    process.exit(1);
  });
