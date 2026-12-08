import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getDatabase } from '../db/database.ts';
import type {
  PlatformAICapabilities,
  PlatformAIProvider,
  PlatformAITextRequest,
  PlatformAITextResponse,
  PlatformAIVisionRequest,
  PlatformDatabase,
  PlatformObjectStorage,
  PlatformQueryResult,
  PlatformRuntimeContext,
  PlatformRuntimeInfo,
  PlatformStatement,
  SqlParam,
  StoredObjectMetadata,
  StoredObjectPayload,
} from '../../platform/contracts.ts';
import { LANGUAGE_CAPABILITY_MATRIX, WORKERS_AI_MODELS } from '../../platform/aiService.ts';

/**
 * Node.js SQLite Adapter implementing PlatformDatabase for Google AI Studio Preview & local dev.
 */
export class NodeSqliteAdapter implements PlatformDatabase {
  readonly kind = 'sqlite-node' as const;

  async queryAll<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    const db = getDatabase();
    return db.prepare(sql).all(...params) as unknown as T[];
  }

  async queryFirst<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T | null> {
    const db = getDatabase();
    const row = db.prepare(sql).get(...params) as unknown as T | undefined;
    return row ?? null;
  }

  async execute(sql: string, params: SqlParam[] = []): Promise<{ changes: number; lastRowId?: number | string }> {
    const db = getDatabase();
    const res = db.prepare(sql).run(...params);
    return {
      changes: Number(res.changes ?? 0),
      lastRowId: res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : undefined,
    };
  }

  async batch(statements: PlatformStatement[]): Promise<PlatformQueryResult[]> {
    const db = getDatabase();
    const results: PlatformQueryResult[] = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const st of statements) {
        const res = db.prepare(st.sql).run(...st.params);
        results.push({
          results: [],
          meta: {
            changes: Number(res.changes ?? 0),
            lastRowId: res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : undefined,
          },
        });
      }
      db.exec('COMMIT');
      return results;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }
}

/**
 * Local R2-Compatible Object Storage implementing PlatformObjectStorage for Node.js Preview.
 * Persists objects + metadata JSON under `data/r2_objects/` with path-traversal protection.
 */
export class LocalR2CompatibleStorage implements PlatformObjectStorage {
  readonly kind = 'local-r2-compat' as const;
  private readonly rootDir: string;

  constructor(rootDir?: string) {
    this.rootDir = path.resolve(rootDir || process.env.ASANIBIZ_R2_DIR || path.join(process.cwd(), 'data', 'r2_objects'));
  }

  private resolveSafePath(key: string): { dataPath: string; metaPath: string; cleanKey: string } {
    const cleanKey = key.replace(/^\/+/, '').replace(/\\/g, '/');
    if (!cleanKey || cleanKey.includes('..') || cleanKey.includes('\0')) {
      throw new Error(`Invalid object storage key: "${key}"`);
    }
    const dataPath = path.resolve(this.rootDir, cleanKey);
    if (!dataPath.startsWith(this.rootDir + path.sep) && dataPath !== this.rootDir) {
      throw new Error(`Path traversal rejected for key: "${key}"`);
    }
    return {
      dataPath,
      metaPath: `${dataPath}.meta.json`,
      cleanKey,
    };
  }

  async put(
    key: string,
    data: Uint8Array | ArrayBuffer | string,
    options: { contentType: string; sha256?: string; customMetadata?: Record<string, string> }
  ): Promise<StoredObjectMetadata> {
    const { dataPath, metaPath, cleanKey } = this.resolveSafePath(key);
    const parent = path.dirname(dataPath);
    if (!fs.existsSync(parent)) {
      fs.mkdirSync(parent, { recursive: true });
    }

    const bytes =
      typeof data === 'string'
        ? Buffer.from(data, 'utf8')
        : data instanceof ArrayBuffer
        ? Buffer.from(new Uint8Array(data))
        : Buffer.from(data);

    const computedSha = options.sha256 || crypto.createHash('sha256').update(bytes).digest('hex');
    const meta: StoredObjectMetadata = {
      key: cleanKey,
      size: bytes.byteLength,
      contentType: options.contentType,
      sha256: computedSha,
      etag: `"${computedSha.slice(0, 16)}"`,
      uploadedAt: new Date().toISOString(),
      customMetadata: options.customMetadata,
    };

    fs.writeFileSync(dataPath, bytes);
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
    return meta;
  }

  async get(key: string): Promise<StoredObjectPayload | null> {
    const { dataPath, metaPath } = this.resolveSafePath(key);
    if (!fs.existsSync(dataPath)) return null;

    const body = new Uint8Array(fs.readFileSync(dataPath));
    const meta = await this.head(key);
    if (meta) {
      return { ...meta, body };
    }

    return {
      key,
      size: body.byteLength,
      contentType: 'application/octet-stream',
      uploadedAt: fs.statSync(dataPath).mtime.toISOString(),
      body,
    };
  }

  async head(key: string): Promise<StoredObjectMetadata | null> {
    const { dataPath, metaPath, cleanKey } = this.resolveSafePath(key);
    if (!fs.existsSync(dataPath)) return null;
    if (fs.existsSync(metaPath)) {
      try {
        return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as StoredObjectMetadata;
      } catch {
        // fall through to stat
      }
    }
    const stat = fs.statSync(dataPath);
    return {
      key: cleanKey,
      size: stat.size,
      contentType: 'application/octet-stream',
      uploadedAt: stat.mtime.toISOString(),
    };
  }

  async delete(key: string): Promise<void> {
    const { dataPath, metaPath } = this.resolveSafePath(key);
    if (fs.existsSync(dataPath)) fs.unlinkSync(dataPath);
    if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
  }

  async list(prefix: string = '', limit: number = 50): Promise<StoredObjectMetadata[]> {
    if (!fs.existsSync(this.rootDir)) return [];
    const results: StoredObjectMetadata[] = [];
    const cleanPrefix = prefix.replace(/^\/+/, '');

    const walk = (dir: string) => {
      if (results.length >= limit) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (results.length >= limit) return;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (!entry.name.endsWith('.meta.json')) {
          const relKey = path.relative(this.rootDir, full).replace(/\\/g, '/');
          if (!cleanPrefix || relKey.startsWith(cleanPrefix)) {
            const metaPath = `${full}.meta.json`;
            if (fs.existsSync(metaPath)) {
              try {
                results.push(JSON.parse(fs.readFileSync(metaPath, 'utf8')) as StoredObjectMetadata);
                continue;
              } catch {
                // fallback
              }
            }
            const stat = fs.statSync(full);
            results.push({
              key: relKey,
              size: stat.size,
              contentType: 'application/octet-stream',
              uploadedAt: stat.mtime.toISOString(),
            });
          }
        }
      }
    };

    walk(this.rootDir);
    return results;
  }
}

/**
 * Secure Server-Side Workers AI Remote Adapter for Google AI Studio Preview.
 * Uses CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN (or CLOUDFLARE_AI_TOKEN) when present.
 * Never exposes tokens to client code and never imports Google AI SDKs.
 */
export class PreviewWorkersAIAdapter implements PlatformAIProvider {
  readonly kind = 'preview-compat' as const;

  private getCredentials(): { accountId: string; token: string } | null {
    const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
    const token = (process.env.CLOUDFLARE_API_TOKEN || process.env.CLOUDFLARE_AI_TOKEN || '').trim();
    if (!accountId || !token) return null;
    return { accountId, token };
  }

  isConfigured(): boolean {
    return Boolean(this.getCredentials());
  }

  async generateText(request: PlatformAITextRequest): Promise<PlatformAITextResponse> {
    const creds = this.getCredentials();
    if (!creds) {
      throw new Error('Cloudflare Workers AI credentials (CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN) not configured in Preview.');
    }

    const model =
      request.model ||
      (process.env.WORKERS_AI_TEXT_MODEL || '').trim() ||
      WORKERS_AI_MODELS.TEXT_PRIMARY;
    const timeoutMs = request.timeoutMs ?? 20_000;
    const started = Date.now();
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(creds.accountId)}/ai/run/${model}`;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messages: request.messages,
        max_tokens: request.maxTokens ?? 1024,
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      const err: any = new Error(`Cloudflare Workers AI HTTP ${res.status}: ${errText.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }

    const json = (await res.json()) as { result?: { response?: string }; response?: string };
    const text = json?.result?.response || json?.response || '';
    return {
      text,
      model,
      provider: 'preview-adapter',
      latencyMs: Date.now() - started,
    };
  }

  async generateTextStream(request: PlatformAITextRequest): Promise<ReadableStream<Uint8Array> | null> {
    const creds = this.getCredentials();
    if (!creds) return null;

    const model =
      request.model ||
      (process.env.WORKERS_AI_TEXT_MODEL || '').trim() ||
      WORKERS_AI_MODELS.TEXT_PRIMARY;
    const timeoutMs = request.timeoutMs ?? 25_000;
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(creds.accountId)}/ai/run/${model}`;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messages: request.messages,
        max_tokens: request.maxTokens ?? 1024,
        temperature: request.temperature ?? 0.25,
        stream: true,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok || !res.body) {
      return null;
    }
    return res.body;
  }

  async analyzeImage(request: PlatformAIVisionRequest): Promise<PlatformAITextResponse> {
    const creds = this.getCredentials();
    if (!creds) {
      throw new Error('Cloudflare Workers AI credentials not configured for vision analysis in Preview.');
    }

    const model =
      request.model ||
      (process.env.WORKERS_AI_VISION_MODEL || '').trim() ||
      WORKERS_AI_MODELS.VISION_PRIMARY;
    const timeoutMs = request.timeoutMs ?? 30_000;
    const started = Date.now();
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(creds.accountId)}/ai/run/${model}`;

    const cleanBase64 = request.imageBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
    const safeMime = ['image/jpeg', 'image/png', 'image/webp'].includes(request.mimeType.toLowerCase())
      ? request.mimeType.toLowerCase()
      : 'image/jpeg';
    const dataUri = `data:${safeMime};base64,${cleanBase64}`;

    const messages = [
      ...(request.systemPrompt ? [{ role: 'system', content: request.systemPrompt }] : []),
      { role: 'user', content: request.prompt },
    ];

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messages,
        image: dataUri,
        max_tokens: request.maxTokens ?? 1500,
        temperature: request.temperature ?? 0.1,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      const err: any = new Error(`Cloudflare Workers AI Vision HTTP ${res.status}: ${errText.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }

    const json = (await res.json()) as { result?: { response?: string }; response?: string };
    const text = json?.result?.response || json?.response || '';
    return {
      text,
      model,
      provider: 'preview-adapter',
      latencyMs: Date.now() - started,
    };
  }

  getCapabilities(): PlatformAICapabilities {
    const textPrimary = (process.env.WORKERS_AI_TEXT_MODEL || '').trim() || WORKERS_AI_MODELS.TEXT_PRIMARY;
    const textFallback = (process.env.WORKERS_AI_TEXT_FALLBACK_MODEL || '').trim() || WORKERS_AI_MODELS.TEXT_FALLBACK;
    const visionPrimary = (process.env.WORKERS_AI_VISION_MODEL || '').trim() || WORKERS_AI_MODELS.VISION_PRIMARY;
    const visionFallback = (process.env.WORKERS_AI_VISION_FALLBACK_MODEL || '').trim() || WORKERS_AI_MODELS.VISION_FALLBACK;
    return {
      provider: 'preview-compat',
      configured: this.isConfigured(),
      textModels: [textPrimary, textFallback],
      visionModels: [visionPrimary, visionFallback],
      supportsStreaming: this.isConfigured(),
      supportsVision: this.isConfigured(),
      languageCapabilities: LANGUAGE_CAPABILITY_MATRIX,
    };
  }
}

let cachedPreviewRuntime: PlatformRuntimeContext | null = null;

export function getNodePreviewRuntimeContext(): PlatformRuntimeContext {
  if (!cachedPreviewRuntime) {
    const db = new NodeSqliteAdapter();
    const storage = new LocalR2CompatibleStorage();
    const ai: PlatformAIProvider = new PreviewWorkersAIAdapter();

    cachedPreviewRuntime = {
      runtime: 'node-preview',
      db,
      storage,
      ai,
      getInfo(): PlatformRuntimeInfo {
        return {
          runtime: 'node-preview',
          databaseKind: db.kind,
          storageKind: storage.kind,
          aiProviderKind: ai.kind,
          aiConfigured: ai.isConfigured(),
          r2Configured: true,
          d1Configured: false,
          timestamp: new Date().toISOString(),
        };
      },
    };
  }
  return cachedPreviewRuntime;
}
