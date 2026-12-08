import fs from 'fs';
import path from 'path';
import os from 'os';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initSchema } from '../db/database.ts';
import { LocalR2CompatibleStorage, NodeSqliteAdapter, getNodePreviewRuntimeContext } from './nodeAdapters.ts';
import worker from '../../worker/index.ts';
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
 * Create an in-memory SQLite-backed D1DatabaseLike test double that executes
 * the real AsaniBiz 29-table schema for Phase A compatibility testing.
 */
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
      return {
        results: rows,
        success: true,
        meta: {},
      };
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

async function runPhaseATests() {
  const results: Array<{ name: string; status: 'PASS' | 'FAIL'; detail?: string }> = [];

  const testCase = async (name: string, fn: () => Promise<void> | void) => {
    try {
      await fn();
      results.push({ name, status: 'PASS' });
    } catch (err: any) {
      results.push({ name, status: 'FAIL', detail: err?.message || String(err) });
      throw err;
    }
  };

  // 1. Isolation check: Worker & Platform modules must not import Node built-ins or Gemini/Firebase/GCP
  await testCase('Worker & platform modules contain zero Node-only or Gemini/Firebase imports', () => {
    const dirsToScan = [
      path.resolve(process.cwd(), 'src/worker'),
      path.resolve(process.cwd(), 'src/platform'),
    ];
    const forbidden = [
      /from\s+['"]fs['"]/,
      /from\s+['"]path['"]/,
      /from\s+['"]node:sqlite['"]/,
      /from\s+['"]express['"]/,
      /from\s+['"]dotenv['"]/,
      /@google\/genai/,
      /firebase/,
    ];

    for (const dir of dirsToScan) {
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.ts')) continue;
        const content = fs.readFileSync(path.join(dir, file), 'utf8');
        for (const pattern of forbidden) {
          assert.equal(pattern.test(content), false, `Forbidden import ${pattern} found in ${dir}/${file}`);
        }
      }
    }
  });

  // 2. Node Preview Adapters (SQLite + Local R2-compatible storage)
  await testCase('NodeSqliteAdapter executes queries cleanly', async () => {
    const adapter = new NodeSqliteAdapter();
    assert.equal(adapter.kind, 'sqlite-node');
    const tables = await adapter.queryAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='businesses'"
    );
    assert.equal(tables.length, 1);

    const previewCtx = getNodePreviewRuntimeContext();
    const info = previewCtx.getInfo();
    assert.equal(info.runtime, 'node-preview');
    assert.equal(info.databaseKind, 'sqlite-node');
    assert.equal(info.storageKind, 'local-r2-compat');
  });

  await testCase('LocalR2CompatibleStorage supports put/head/get/list/delete & rejects traversal', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asanibiz-r2-test-'));
    try {
      const storage = new LocalR2CompatibleStorage(tmpDir);
      const putMeta = await storage.put('biz_test/bills/sample.txt', 'hello-asanibiz', {
        contentType: 'text/plain',
        customMetadata: { businessId: 'biz_test' },
      });
      assert.equal(putMeta.key, 'biz_test/bills/sample.txt');
      assert.ok(putMeta.sha256 && putMeta.sha256.length === 64);

      const headMeta = await storage.head('biz_test/bills/sample.txt');
      assert.equal(headMeta?.size, 14);

      const payload = await storage.get('biz_test/bills/sample.txt');
      assert.equal(new TextDecoder().decode(payload?.body), 'hello-asanibiz');

      const listed = await storage.list('biz_test/');
      assert.equal(listed.length, 1);

      await assert.rejects(() => storage.put('../escape.txt', 'bad', { contentType: 'text/plain' }));

      await storage.delete('biz_test/bills/sample.txt');
      assert.equal(await storage.get('biz_test/bills/sample.txt'), null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 3. Cloudflare Worker Entrypoint tests
  const { d1, raw } = createMockD1();
  const r2 = createMockR2();
  const mockEnv: WorkerEnv = {
    DB: d1,
    DOCUMENTS_BUCKET: r2,
    AI: {
      async run() {
        return { response: 'Worker AI ready' };
      },
    },
    ASSETS: {
      async fetch() {
        return new Response('<html>SPA</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      },
    },
  };
  const execCtx: WorkerExecutionContext = {
    waitUntil() {},
    passThroughOnException() {},
  };

  await testCase('Worker /api/health & /api/platform/runtime return 200 with cloudflare-worker metadata', async () => {
    const healthRes = await worker.fetch(new Request('https://asanibiz.example.com/api/health'), mockEnv, execCtx);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as any;
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.runtime, 'cloudflare-worker');
    assert.equal(healthJson.d1Configured, true);
    assert.equal(healthJson.r2Configured, true);
    assert.equal(healthJson.workersAIConfigured, true);

    const rtRes = await worker.fetch(new Request('https://asanibiz.example.com/api/platform/runtime'), mockEnv, execCtx);
    assert.equal(rtRes.status, 200);
    const rtJson = (await rtRes.json()) as any;
    assert.equal(rtJson.runtime, 'cloudflare-worker');
    assert.equal(rtJson.databaseKind, 'cloudflare-d1');
    assert.equal(rtJson.storageKind, 'cloudflare-r2');
  });

  let cfTestToken = '';
  await testCase('Worker enforces fail-closed 401 without session & auto-initializes business on POST /api/auth/session', async () => {
    const unauthRes = await worker.fetch(
      new Request('https://asanibiz.example.com/api/financial/accounts', {
        headers: { 'x-business-id': 'biz_cf_test_01' },
      }),
      mockEnv,
      execCtx
    );
    assert.equal(unauthRes.status, 401, 'Unauthenticated request must fail closed with 401');

    const sessRes = await worker.fetch(
      new Request('https://asanibiz.example.com/api/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-business-id': 'biz_cf_test_01' },
        body: JSON.stringify({ businessId: 'biz_cf_test_01', name: 'CF Test Store' }),
      }),
      mockEnv,
      execCtx
    );
    assert.equal(sessRes.status, 200);
    const sessData = (await sessRes.json()) as any;
    assert.equal(sessData.authenticated, true);
    assert.ok(sessData.sessionToken);
    cfTestToken = sessData.sessionToken;

    const res = await worker.fetch(
      new Request('https://asanibiz.example.com/api/financial/accounts', {
        headers: {
          'x-business-id': 'biz_cf_test_01',
          Authorization: `Bearer ${cfTestToken}`,
        },
      }),
      mockEnv,
      execCtx
    );
    assert.equal(res.status, 200);
    const data = (await res.json()) as any;
    assert.equal(data.success, true);
    assert.equal(data.accounts.length, 4);
  });

  await testCase('Worker /api/sales POST and GET persist and query D1 atomically', async () => {
    const postRes = await worker.fetch(
      new Request('https://asanibiz.example.com/api/sales', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-business-id': 'biz_cf_test_01',
          Authorization: `Bearer ${cfTestToken}`,
        },
        body: JSON.stringify({
          customerName: 'Test Customer',
          items: [{ productId: 'p_sugar', productName: 'Sugar', quantity: 2, unitPricePkr: 150, unit: 'kg' }],
          paidAmountPkr: 300,
          paymentMethod: 'cash',
        }),
      }),
      mockEnv,
      execCtx
    );
    assert.equal(postRes.status, 200);
    const postJson = (await postRes.json()) as any;
    assert.equal(postJson.success, true);
    assert.equal(postJson.sale.totalAmount, 300);

    const getRes = await worker.fetch(
      new Request('https://asanibiz.example.com/api/sales', {
        headers: {
          'x-business-id': 'biz_cf_test_01',
          Authorization: `Bearer ${cfTestToken}`,
        },
      }),
      mockEnv,
      execCtx
    );
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as any;
    assert.equal(getJson.sales.length, 1);
  });

  await testCase('Worker forwards non-API routes to static ASSETS binding', async () => {
    const res = await worker.fetch(new Request('https://asanibiz.example.com/dashboard'), mockEnv, execCtx);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '<html>SPA</html>');
  });

  raw.close();

  console.log('\nPhase A Compatibility Test Summary:');
  for (const r of results) {
    console.log(`  [${r.status}] ${r.name}`);
  }
}

runPhaseATests().catch((err) => {
  console.error('Phase A test failed:', err);
  process.exit(1);
});
