import fs from 'fs';
import path from 'path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initSchema } from '../db/database.ts';
import { executeAIMunshiAction, getOrCreateBusiness } from '../db/operations.ts';
import { parseMultiStepCommand } from '../../services/dynamicBusinessVocabulary.ts';
import { aiMunshiSessionStore } from '../../services/aiMunshiContextStore.ts';
import { PreviewWorkersAIAdapter } from './nodeAdapters.ts';
import { WorkersAIAdapter } from '../../worker/adapters.ts';
import worker, { scheduled as runScheduledBusinessMonitor } from '../../worker/index.ts';
import {
  clearSharedAICachesForTest,
  normalizeDigitsToAscii,
  runPlatformMunshiChat,
  runPlatformReceiptScan,
  sanitizeActionProposal,
  WORKERS_AI_MODELS,
} from '../../platform/aiService.ts';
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

function createMockD1(): { d1: D1DatabaseLike; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');
  initSchema(raw);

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
      const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(0);
      const meta: R2ObjectLike = {
        key,
        size: bytes.byteLength,
        etag: 'etag_1',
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
          return item.bytes.buffer as ArrayBuffer;
        },
        async text() {
          return new TextDecoder().decode(item.bytes);
        },
      };
    },
    async head(key) {
      return store.get(key)?.meta || null;
    },
    async delete() {},
    async list() {
      return { objects: [], truncated: false };
    },
  };
}

function collectFilesRecursive(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, out);
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

async function runPhaseBTests() {
  const results: Array<{ name: string; status: 'PASS' | 'FAIL' }> = [];
  const testCase = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    results.push({ name, status: 'PASS' });
  };

  // 1. Verify Gemini is strictly isolated from Cloudflare Worker, shared platform & UI (temporary Preview adapter only until Step 7)
  await testCase('Zero @google/genai imports or Gemini references in Worker, platform, server.ts, or UI components', () => {
    const serverCode = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
    assert.equal(/@google\/genai/.test(serverCode), false, 'server.ts must not directly import @google/genai');

    const isolatedDirs = [
      path.resolve(process.cwd(), 'src/worker'),
      path.resolve(process.cwd(), 'src/platform'),
      path.resolve(process.cwd(), 'src/components'),
    ];
    for (const dir of isolatedDirs) {
      const files = collectFilesRecursive(dir);
      for (const file of files) {
        const content = fs.readFileSync(file, 'utf8');
        assert.equal(/gemini/i.test(content), false, `Gemini reference found outside temporary Preview adapter: ${file}`);
        assert.equal(/@google\/genai/.test(content), false, `@google/genai import found outside temporary Preview adapter: ${file}`);
      }
    }
  });

  // 2. PreviewWorkersAIAdapter checks (unconfigured & mocked Cloudflare REST API)
  await testCase('PreviewWorkersAIAdapter handles unconfigured state and Cloudflare REST API calls securely', async () => {
    const prevAcc = process.env.CLOUDFLARE_ACCOUNT_ID;
    const prevTok = process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;

    const adapter = new PreviewWorkersAIAdapter();
    assert.equal(adapter.isConfigured(), false);
    await assert.rejects(() => adapter.generateText({ messages: [{ role: 'user', content: 'hi' }] }));

    // Test configured remote REST call using a temporary fetch mock
    process.env.CLOUDFLARE_ACCOUNT_ID = 'cf_acc_test';
    process.env.CLOUDFLARE_API_TOKEN = 'cf_tok_test';
    assert.equal(adapter.isConfigured(), true);

    const originalFetch = globalThis.fetch;
    try {
      let calledUrl = '';
      let calledAuth = '';
      let calledBody: any = null;
      globalThis.fetch = (async (url: any, init: any) => {
        calledUrl = String(url);
        calledAuth = String(init?.headers?.Authorization || '');
        calledBody = JSON.parse(String(init?.body || '{}'));
        return new Response(JSON.stringify({ result: { response: '{"reply":"Workers AI ok"}' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as any;

      const textRes = await adapter.generateText({
        messages: [{ role: 'user', content: 'Salam' }],
      });
      assert.ok(calledUrl.includes('/accounts/cf_acc_test/ai/run/' + WORKERS_AI_MODELS.TEXT_PRIMARY));
      assert.equal(calledAuth, 'Bearer cf_tok_test');
      assert.equal(textRes.provider, 'preview-adapter');
      assert.ok(textRes.text.includes('Workers AI ok'));

      const visionRes = await adapter.analyzeImage({
        imageBase64: 'ZmFrZV9pbWFnZQ==',
        mimeType: 'image/png',
        prompt: 'Extract items',
      });
      assert.ok(calledUrl.includes(WORKERS_AI_MODELS.VISION_PRIMARY));
      assert.ok(String(calledBody.image).startsWith('data:image/png;base64,'));
      assert.equal(visionRes.provider, 'preview-adapter');
    } finally {
      globalThis.fetch = originalFetch;
      if (prevAcc !== undefined) process.env.CLOUDFLARE_ACCOUNT_ID = prevAcc;
      else delete process.env.CLOUDFLARE_ACCOUNT_ID;
      if (prevTok !== undefined) process.env.CLOUDFLARE_API_TOKEN = prevTok;
      else delete process.env.CLOUDFLARE_API_TOKEN;
    }
  });

  // 3. WorkersAIAdapter unit checks (text, stream, vision, fallback on transient 503)
  await testCase('WorkersAIAdapter supports text, streaming, vision, and model fallback on transient error', async () => {
    clearSharedAICachesForTest();
    let calls: string[] = [];
    const mockBinding = {
      async run(model: string, inputs: Record<string, unknown>) {
        calls.push(model);
        if (inputs.stream) {
          return new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('data: {"response":"Salam"}\n\n'));
              controller.close();
            },
          });
        }
        if (model === WORKERS_AI_MODELS.TEXT_PRIMARY) {
          const err: any = new Error('503 temporary overload');
          err.status = 503;
          throw err;
        }
        if (model === WORKERS_AI_MODELS.TEXT_FALLBACK) {
          return {
            response: JSON.stringify({
              reply: 'Fallback model handled request safely.',
              languageDetected: 'english',
              actionProposal: {
                type: 'ADD_UDHAAR',
                title: 'Add Udhaar',
                details: { customerName: 'Ali', amount: 500 },
                requiresConfirmation: false, // Test that sanitizer forces true!
              },
              speechSynthesisText: 'Fallback handled.',
            }),
          };
        }
        return { response: '{}' };
      },
    };

    const adapter = new WorkersAIAdapter(mockBinding);
    const chatRes = await runPlatformMunshiChat({
      ai: adapter,
      businessId: 'biz_fallback_test',
      businessName: 'Test Store',
      message: 'Give Ali 500 credit',
      language: 'en',
    });

    assert.equal(chatRes.routingSource, 'ai_model_fallback');
    assert.equal(chatRes.modelUsed, WORKERS_AI_MODELS.TEXT_FALLBACK);
    assert.equal(chatRes.actionProposal?.requiresConfirmation, true, 'Mutating AI action must always force requiresConfirmation=true');
    assert.ok(calls.includes(WORKERS_AI_MODELS.TEXT_PRIMARY));
    assert.ok(calls.includes(WORKERS_AI_MODELS.TEXT_FALLBACK));

    const stream = await adapter.generateTextStream({
      messages: [{ role: 'user', content: 'Stream test' }],
      stream: true,
    });
    assert.ok(stream !== null);
  });

  await testCase('Action output is type-safe and all external/write actions require explicit confirmation', () => {
    const proposal = sanitizeActionProposal({ type: 'WHATSAPP_SUMMARY', title: 'Send report', details: { messageText: 'Report' }, requiresConfirmation: false });
    assert.equal(proposal?.requiresConfirmation, true);
    assert.equal(sanitizeActionProposal({ type: 'DROP_DATABASE', details: {} }), null);
    assert.equal(sanitizeActionProposal({ type: 'ADD_EXPENSE', details: { amount: -50 } }), null);
    const sale = sanitizeActionProposal({ type: 'QUICK_SALE', details: { items: [{ productName: 'Sugar', quantity: 2, unitPrice: 100 }] } });
    assert.equal((sale?.details.items as any[])?.[0]?.total, 200);
  });

  await testCase('Planner caps multi-step commands and session memory remains bounded', () => {
    const tooMany = parseMultiStepCommand('counter kholo aur sugar add karo aur rice add karo aur khata kholo aur report dikhao aur stock batao');
    assert.equal(tooMany.length, 1);
    assert.equal(tooMany[0].intent, 'UNKNOWN');
    assert.equal(tooMany[0].details?.reason, 'plan_step_limit_exceeded');

    const memoryId = 'biz_agent_memory_test';
    aiMunshiSessionStore.resetSession(memoryId);
    for (let i = 0; i < 12; i++) aiMunshiSessionStore.appendTurn(memoryId, i % 2 ? 'assistant' : 'user', `turn-${i} shop stock`);
    assert.equal(aiMunshiSessionStore.getRecentTurns(memoryId, 8).length, 8);
    assert.ok(aiMunshiSessionStore.getRelevantMemory(memoryId, 'shop stock').includes('turn-0'));
    aiMunshiSessionStore.resetSession(memoryId);
  });

  // 4. Multilingual deterministic & AI Munshi test across all 5 languages + Roman Urdu
  await testCase('All 5 languages (ur, sd, pa, ps, en) + ur-roman produce localized responses & safe proposals', async () => {
    clearSharedAICachesForTest();
    const langs = ['en', 'ur', 'ur-roman', 'pa', 'sd', 'ps'];
    for (const lang of langs) {
      const res = await runPlatformMunshiChat({
        businessId: `biz_lang_${lang}`,
        businessName: 'Lang Store',
        message: 'Ali ko 1500 udhaar do',
        language: lang,
        todaySummary: {
          todaySalesPkr: 5000,
          todaySalesCount: 4,
          todayExpensesPkr: 300,
          todayGrossProfitPkr: 1200,
          todayNetProfitPkr: 900,
          totalCustomerUdhaarPkr: 4000,
          totalLiquidCashPkr: 25000,
        },
      });
      assert.equal(res.routingSource, 'local_rule_engine');
      assert.equal(res.tokensUsed, 0);
      assert.equal(res.actionProposal?.type, 'ADD_UDHAAR');
      assert.equal(res.actionProposal?.requiresConfirmation, true);
      assert.ok(res.reply.length > 10, `Empty reply for ${lang}`);
    }
  });

  // 5. Vision Receipt Scan test (honest offline fallback + Workers AI Vision + Urdu numerals)
  await testCase('Receipt scan normalizes Urdu numerals with Workers AI Vision and returns honest empty slip offline', async () => {
    clearSharedAICachesForTest();
    assert.equal(normalizeDigitsToAscii('۱۲۳۴۵۶۷۸۹۰'), '1234567890');

    const offlineScan = await runPlatformReceiptScan({
      imageBase64: 'b2ZmbGluZV90ZXN0X2ltZ18x',
      mimeType: 'image/jpeg',
    });
    assert.equal(offlineScan.offlineFallback, true);
    assert.equal(offlineScan.items.length, 0, 'Offline fallback must never return fake scanned items');

    const mockVisionAi = new WorkersAIAdapter({
      async run(model) {
        assert.equal(model, WORKERS_AI_MODELS.VISION_PRIMARY);
        return {
          response: JSON.stringify({
            billType: 'purchase',
            partyName: 'Al-Madina Wholesale',
            partyType: 'supplier',
            date: '2026-11-15',
            invoiceNumber: 'INV-۷۸۶',
            items: [{ name: 'Basmati Rice', quantity: '۵', unit: 'kg', rate: '۲۸۰', lineTotal: '۱۴۰۰', confidence: 'high' }],
            subtotal: '۱۴۰۰',
            discount: 0,
            tax: 0,
            grandTotal: '۱۴۰۰',
            confidence: 'high',
            warnings: [],
          }),
        };
      },
    });

    const onlineScan = await runPlatformReceiptScan({
      ai: mockVisionAi,
      imageBase64: 'b25saW5lX3Rlc3RfaW1nXzI=',
      mimeType: 'image/jpeg',
    });
    assert.equal(onlineScan.provider, 'workers-ai');
    assert.equal(onlineScan.invoiceNumber, 'INV-786');
    assert.equal(onlineScan.items.length, 1);
    assert.equal(onlineScan.items[0].quantity, 5);
    assert.equal(onlineScan.items[0].rate, 280);
    assert.equal(onlineScan.grandTotal, 1400);
  });

  // 6. Cloudflare Worker End-to-End AI endpoints + rate limits + security guards
  await testCase('Cloudflare Worker AI, Business X-Ray, memory, notifications, and Action Agent routes pass', async () => {
    clearSharedAICachesForTest();
    const { d1, raw } = createMockD1();
    const r2 = createMockR2();
    let lastAiInput: unknown = null;
    const mockEnv: WorkerEnv = {
      DB: d1,
      DOCUMENTS_BUCKET: r2,
      AI: {
        async run(model, input) {
          lastAiInput = input;
          if (model === WORKERS_AI_MODELS.VISION_PRIMARY) {
            return {
              response: JSON.stringify({
                billType: 'sale',
                partyName: 'Tariq Traders',
                items: [{ name: 'Sugar', quantity: 3, unit: 'kg', rate: 150, lineTotal: 450, confidence: 'high' }],
                grandTotal: 450,
                confidence: 'high',
              }),
            };
          }
          return {
            response: JSON.stringify({
              reply: 'Aaj ki sales summary check kar li gayi hai.',
              languageDetected: 'roman-urdu',
              actionProposal: null,
              speechSynthesisText: 'Sales summary tayyar hai.',
            }),
          };
        },
      },
    };
    const execCtx: WorkerExecutionContext = { waitUntil() {}, passThroughOnException() {} };

    const intRes = await worker.fetch(new Request('https://asanibiz.example.com/api/integrations/status'), mockEnv, execCtx);
    assert.equal(intRes.status, 200);
    const intJson = (await intRes.json()) as any;
    assert.equal(intJson.workersAI.status, 'CONNECTED');
    assert.equal(intJson.geminiAI, undefined);

    // Mint signed business & admin sessions for protected AI routes
    const bizSessRes = await worker.fetch(
      new Request('https://asanibiz.example.com/api/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-business-id': 'biz_cf_ai' },
        body: JSON.stringify({ businessId: 'biz_cf_ai' }),
      }),
      mockEnv,
      execCtx
    );
    assert.equal(bizSessRes.status, 200);
    const bizToken = ((await bizSessRes.json()) as any).sessionToken as string;

    const adminLoginRes = await worker.fetch(
      new Request('https://asanibiz.example.com/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'admin@asanibiz.pk', secret: process.env.ADMIN_ACCESS_KEY || 'asani2026' }),
      }),
      mockEnv,
      execCtx
    );
    assert.equal(adminLoginRes.status, 200);
    const adminToken = ((await adminLoginRes.json()) as any).adminToken as string;

    const chatRes = await worker.fetch(
      new Request('https://asanibiz.example.com/api/ai-munshi/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-business-id': 'biz_cf_ai',
          Authorization: `Bearer ${bizToken}`,
        },
        body: JSON.stringify({ message: 'Karobar ka jaiza batao', language: 'ur-roman' }),
      }),
      mockEnv,
      execCtx
    );
    assert.equal(chatRes.status, 200);
    const chatJson = (await chatRes.json()) as any;
    assert.equal(chatJson.routingSource, 'ai_model_primary');
    assert.equal(chatJson.modelUsed, WORKERS_AI_MODELS.TEXT_PRIMARY);

    const xrayRes = await worker.fetch(new Request('https://asanibiz.example.com/api/ai-munshi/business-xray', {
      headers: { 'x-business-id': 'biz_cf_ai', Authorization: `Bearer ${bizToken}` },
    }), mockEnv, execCtx);
    assert.equal(xrayRes.status, 200);
    const xrayJson = await xrayRes.json() as any;
    assert.equal(xrayJson.mode, 'deterministic_no_llm');
    assert.equal(xrayJson.safety.readOnly, true);
    assert.equal(xrayJson.safety.actionsExecuted, 0);
    assert.equal(xrayJson.agent.pattern, 'bounded_react_read_only');

    const inboxRes = await worker.fetch(new Request('https://asanibiz.example.com/api/ai-munshi/notifications', {
      headers: { 'x-business-id': 'biz_cf_ai', Authorization: `Bearer ${bizToken}` },
    }), mockEnv, execCtx);
    assert.equal(inboxRes.status, 200);
    assert.ok(Array.isArray((await inboxRes.json() as any).notifications));

    const rememberRes = await worker.fetch(new Request('https://asanibiz.example.com/api/ai-munshi/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-business-id': 'biz_cf_ai', Authorization: `Bearer ${bizToken}` },
      body: JSON.stringify({ message: '/remember Shop closes at 10 PM', language: 'en' }),
    }), mockEnv, execCtx);
    assert.equal(rememberRes.status, 200);
    const rememberJson = await rememberRes.json() as any;
    assert.equal(rememberJson.tokensUsed, 0);
    assert.equal(rememberJson.modelUsed, 'local-memory-manager');
    const storedMemory = raw.prepare('SELECT long_term_facts_json FROM ai_conversation_memory WHERE business_id = ?').get('biz_cf_ai') as any;
    assert.ok(JSON.parse(storedMemory.long_term_facts_json).includes('Shop closes at 10 PM'));
    const memoryRecallRes = await worker.fetch(new Request('https://asanibiz.example.com/api/ai-munshi/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-business-id': 'biz_cf_ai', Authorization: `Bearer ${bizToken}` },
      body: JSON.stringify({ message: 'Explain the shop detail I asked you to remember.', language: 'en' }),
    }), mockEnv, execCtx);
    assert.equal(memoryRecallRes.status, 200);
    assert.ok(JSON.stringify(lastAiInput).includes('Shop closes at 10 PM'), 'saved shop facts should be recalled into relevant chat context');

    const deniedActionRes = await worker.fetch(new Request('https://asanibiz.example.com/api/ai-munshi/execute-action', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-business-id': 'biz_cf_ai', Authorization: `Bearer ${bizToken}` },
      body: JSON.stringify({ action: { type: 'ADD_EXPENSE', details: { category: 'Tea', amount: 10 } } }),
    }), mockEnv, execCtx);
    assert.equal(deniedActionRes.status, 403);
    const approvedActionRes = await worker.fetch(new Request('https://asanibiz.example.com/api/ai-munshi/execute-action', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-business-id': 'biz_cf_ai', Authorization: `Bearer ${bizToken}` },
      body: JSON.stringify({ action: { type: 'ADD_EXPENSE', details: { category: 'Tea', amount: 10, paidVia: 'cash' } }, userApproved: true, createdBy: 'Test Owner', idempotencyKey: 'phase-b-expense-1' }),
    }), mockEnv, execCtx);
    assert.equal(approvedActionRes.status, 200);
    assert.equal((await approvedActionRes.json() as any).success, true);
    const replayActionRes = await worker.fetch(new Request('https://asanibiz.example.com/api/ai-munshi/execute-action', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-business-id': 'biz_cf_ai', Authorization: `Bearer ${bizToken}` },
      body: JSON.stringify({ action: { type: 'ADD_EXPENSE', details: { category: 'Tea', amount: 10, paidVia: 'cash' } }, userApproved: true, createdBy: 'Test Owner', idempotencyKey: 'phase-b-expense-1' }),
    }), mockEnv, execCtx);
    assert.equal(replayActionRes.status, 200);
    assert.equal((await replayActionRes.json() as any).idempotentReplay, true, 'a retried action must return its cached result, not write twice');
    const idempotentExpenseCount = raw.prepare('SELECT COUNT(*) AS count FROM expenses WHERE business_id = ? AND category = ?').get('biz_cf_ai', 'Tea') as { count: number };
    assert.equal(idempotentExpenseCount.count, 1, 'idempotent retry must not duplicate the expense row');
    const cashAccount = raw.prepare("SELECT id FROM financial_accounts WHERE business_id = ? AND type = 'cash' LIMIT 1").get('biz_cf_ai') as { id: string };
    raw.prepare('UPDATE financial_accounts SET current_balance_paisa = 100000 WHERE id = ?').run(cashAccount.id);
    const transferRes = await worker.fetch(new Request('https://asanibiz.example.com/api/ai-munshi/execute-action', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-business-id': 'biz_cf_ai', Authorization: `Bearer ${bizToken}` },
      body: JSON.stringify({ action: { type: 'TRANSFER_CASH_BANK', details: { amount: 200, fromAccountType: 'cash', toAccountType: 'bank' } }, userApproved: true, createdBy: 'Test Owner' }),
    }), mockEnv, execCtx);
    assert.equal(transferRes.status, 200);
    assert.equal((await transferRes.json() as any).success, true);
    const actionHistoryRes = await worker.fetch(new Request('https://asanibiz.example.com/api/ai-munshi/action-history', {
      headers: { 'x-business-id': 'biz_cf_ai', Authorization: `Bearer ${bizToken}` },
    }), mockEnv, execCtx);
    assert.equal(actionHistoryRes.status, 200);
    const actionHistory = (await actionHistoryRes.json() as any).actions;
    assert.ok(actionHistory.some((item: any) => item.status === 'denied'));
    assert.ok(actionHistory.some((item: any) => item.status === 'succeeded' && item.approved === 1));

    raw.prepare(`INSERT INTO products (id, business_id, category_name, name, sku, purchase_price_paisa, selling_price_paisa,
      current_stock, low_stock_threshold, unit, is_active, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`).run('xray_low_stock_1', 'biz_cf_ai', 'General', 'Test low stock', 'XRAY-LOW-1', 10000, 12000, 0, 5, 'pcs', new Date().toISOString(), new Date().toISOString());
    const scheduledTasks: Promise<unknown>[] = [];
    runScheduledBusinessMonitor({ scheduledTime: Date.now(), cron: '0 * * * *' }, mockEnv, {
      waitUntil(promise) { scheduledTasks.push(promise); }, passThroughOnException() {},
    });
    await Promise.all(scheduledTasks);
    const proactiveCount = raw.prepare('SELECT COUNT(*) AS count FROM business_alert_events WHERE business_id = ? AND resolved_at IS NULL').get('biz_cf_ai') as { count: number };
    assert.ok(proactiveCount.count >= 1, 'hourly monitor should persist at least the test low-stock alert');
    const activeAlert = raw.prepare('SELECT id, alert_key FROM business_alert_events WHERE business_id = ? AND resolved_at IS NULL LIMIT 1').get('biz_cf_ai') as { id: string; alert_key: string };
    const ackRes = await worker.fetch(new Request('https://asanibiz.example.com/api/ai-munshi/notifications/acknowledge', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-business-id': 'biz_cf_ai', Authorization: `Bearer ${bizToken}` },
      body: JSON.stringify({ alertIds: [activeAlert.id] }),
    }), mockEnv, execCtx);
    assert.equal(ackRes.status, 200);
    assert.equal((await ackRes.json() as any).acknowledged, true);
    raw.prepare('UPDATE products SET current_stock = 10 WHERE id = ?').run('xray_low_stock_1');
    const secondScheduledTasks: Promise<unknown>[] = [];
    runScheduledBusinessMonitor({ scheduledTime: Date.now(), cron: '0 * * * *' }, mockEnv, {
      waitUntil(promise) { secondScheduledTasks.push(promise); }, passThroughOnException() {},
    });
    await Promise.all(secondScheduledTasks);
    const resolvedAlert = raw.prepare('SELECT resolved_at FROM business_alert_events WHERE business_id = ? AND alert_key = ?').get('biz_cf_ai', activeAlert.alert_key) as { resolved_at: string | null };
    assert.ok(resolvedAlert.resolved_at, 'resolved business problems should close their active notification');
    raw.prepare('UPDATE products SET current_stock = 0 WHERE id = ?').run('xray_low_stock_1');
    const thirdScheduledTasks: Promise<unknown>[] = [];
    runScheduledBusinessMonitor({ scheduledTime: Date.now(), cron: '0 * * * *' }, mockEnv, {
      waitUntil(promise) { thirdScheduledTasks.push(promise); }, passThroughOnException() {},
    });
    await Promise.all(thirdScheduledTasks);
    const reopenedAlert = raw.prepare('SELECT resolved_at, acknowledged_at FROM business_alert_events WHERE business_id = ? AND alert_key = ?').get('biz_cf_ai', activeAlert.alert_key) as { resolved_at: string | null; acknowledged_at: string | null };
    assert.equal(reopenedAlert.resolved_at, null);
    assert.equal(reopenedAlert.acknowledged_at, null, 'reopened problems should become unread again');

    // Oversized prompt safety guard
    const bigRes = await worker.fetch(
      new Request('https://asanibiz.example.com/api/ai-munshi/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-business-id': 'biz_cf_ai',
          Authorization: `Bearer ${bizToken}`,
        },
        body: JSON.stringify({ message: 'x'.repeat(4100) }),
      }),
      mockEnv,
      execCtx
    );
    assert.equal(bigRes.status, 413);

    // Receipt vision route
    const scanRes = await worker.fetch(
      new Request('https://asanibiz.example.com/api/ai/scan-receipt', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-business-id': 'biz_cf_ai',
          Authorization: `Bearer ${bizToken}`,
        },
        body: JSON.stringify({ imageBase64: 'd29ya2VyX3NjYW5fMQ==', mimeType: 'image/jpeg' }),
      }),
      mockEnv,
      execCtx
    );
    assert.equal(scanRes.status, 200);
    const scanJson = (await scanRes.json()) as any;
    assert.equal(scanJson.success, true);
    assert.equal(scanJson.data.totalAmount, 450);

    // Admin Munshi route
    const adminRes = await worker.fetch(
      new Request('https://asanibiz.example.com/api/admin/munshi-chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ message: 'System status', language: 'en' }),
      }),
      mockEnv,
      execCtx
    );
    assert.equal(adminRes.status, 200);
    const adminJson = (await adminRes.json()) as any;
    assert.equal(adminJson.source, 'workers_ai_telemetry_grounded');

    raw.close();
  });

  // 7. Node SQLite AI action confirmation guard
  await testCase('executeAIMunshiAction rejects unapproved mutations (userApproved: false)', () => {
    getOrCreateBusiness({
      id: 'biz_guard_test',
      name: 'Guard Test Store',
      businessType: 'kiryana',
      ownerName: 'Tester',
      phone: '03001112233',
    });
    assert.throws(() =>
      executeAIMunshiAction('biz_guard_test', {
        type: 'ADD_EXPENSE',
        details: { category: 'Tea', amount: 100 },
        userApproved: false,
      })
    );
  });

  console.log('\nPhase B Workers AI & Gemini Removal Test Summary:');
  for (const r of results) {
    console.log(`  [${r.status}] ${r.name}`);
  }
}

runPhaseBTests().catch((err) => {
  console.error('Phase B test failed:', err);
  process.exit(1);
});
