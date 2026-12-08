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
} from '../platform/contracts.ts';
import { LANGUAGE_CAPABILITY_MATRIX, WORKERS_AI_MODELS } from '../platform/aiService.ts';
import type { D1DatabaseLike, R2BucketLike, WorkerEnv, WorkersAILike } from './types.ts';

/**
 * Cloudflare D1 Database Adapter implementing PlatformDatabase
 */
export class D1DatabaseAdapter implements PlatformDatabase {
  readonly kind = 'cloudflare-d1' as const;

  constructor(private readonly db: D1DatabaseLike) {}

  async queryAll<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    const stmt = this.db.prepare(sql);
    const bound = params.length > 0 ? stmt.bind(...params) : stmt;
    const res = await bound.all<T>();
    return res.results || [];
  }

  async queryFirst<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T | null> {
    const stmt = this.db.prepare(sql);
    const bound = params.length > 0 ? stmt.bind(...params) : stmt;
    const row = await bound.first<T>();
    return row ?? null;
  }

  async execute(sql: string, params: SqlParam[] = []): Promise<{ changes: number; lastRowId?: number | string }> {
    const stmt = this.db.prepare(sql);
    const bound = params.length > 0 ? stmt.bind(...params) : stmt;
    const res = await bound.run();
    return {
      changes: res.meta?.changes ?? 0,
      lastRowId: res.meta?.last_row_id,
    };
  }

  async batch(statements: PlatformStatement[]): Promise<PlatformQueryResult[]> {
    const prepared = statements.map((st) => {
      const stmt = this.db.prepare(st.sql);
      return st.params.length > 0 ? stmt.bind(...st.params) : stmt;
    });
    const results = await this.db.batch(prepared);
    return results.map((r) => ({
      results: (r.results || []) as Record<string, unknown>[],
      meta: {
        changes: r.meta?.changes,
        lastRowId: r.meta?.last_row_id,
      },
    }));
  }
}

/**
 * Cloudflare R2 Storage Adapter implementing PlatformObjectStorage
 */
export class R2StorageAdapter implements PlatformObjectStorage {
  readonly kind = 'cloudflare-r2' as const;

  constructor(private readonly bucket: R2BucketLike) {}

  async put(
    key: string,
    data: Uint8Array | ArrayBuffer | string,
    options: { contentType: string; sha256?: string; customMetadata?: Record<string, string> }
  ): Promise<StoredObjectMetadata> {
    const customMeta: Record<string, string> = {
      ...(options.customMetadata || {}),
      ...(options.sha256 ? { sha256: options.sha256 } : {}),
    };

    const obj = await this.bucket.put(key, data, {
      httpMetadata: { contentType: options.contentType },
      customMetadata: customMeta,
    });

    const byteLength =
      typeof data === 'string'
        ? new TextEncoder().encode(data).byteLength
        : data instanceof ArrayBuffer
        ? data.byteLength
        : data.byteLength;

    return {
      key: obj?.key || key,
      size: obj?.size ?? byteLength,
      contentType: obj?.httpMetadata?.contentType || options.contentType,
      sha256: customMeta.sha256,
      etag: obj?.etag,
      uploadedAt: (obj?.uploaded || new Date()).toISOString(),
      customMetadata: obj?.customMetadata || customMeta,
    };
  }

  async get(key: string): Promise<StoredObjectPayload | null> {
    const obj = await this.bucket.get(key);
    if (!obj) return null;
    const buffer = await obj.arrayBuffer();
    return {
      key: obj.key,
      size: obj.size,
      contentType: obj.httpMetadata?.contentType || 'application/octet-stream',
      sha256: obj.customMetadata?.sha256,
      etag: obj.etag,
      uploadedAt: (obj.uploaded || new Date()).toISOString(),
      customMetadata: obj.customMetadata,
      body: new Uint8Array(buffer),
    };
  }

  async head(key: string): Promise<StoredObjectMetadata | null> {
    const obj = await this.bucket.head(key);
    if (!obj) return null;
    return {
      key: obj.key,
      size: obj.size,
      contentType: obj.httpMetadata?.contentType || 'application/octet-stream',
      sha256: obj.customMetadata?.sha256,
      etag: obj.etag,
      uploadedAt: (obj.uploaded || new Date()).toISOString(),
      customMetadata: obj.customMetadata,
    };
  }

  async delete(key: string): Promise<void> {
    await this.bucket.delete(key);
  }

  async list(prefix?: string, limit: number = 50): Promise<StoredObjectMetadata[]> {
    const res = await this.bucket.list({ prefix, limit });
    return (res.objects || []).map((obj) => ({
      key: obj.key,
      size: obj.size,
      contentType: obj.httpMetadata?.contentType || 'application/octet-stream',
      sha256: obj.customMetadata?.sha256,
      etag: obj.etag,
      uploadedAt: (obj.uploaded || new Date()).toISOString(),
      customMetadata: obj.customMetadata,
    }));
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise
      .then((val) => {
        clearTimeout(timer);
        resolve(val);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

function extractWorkersAIText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (!result || typeof result !== 'object') return '';
  const obj = result as Record<string, any>;
  if (typeof obj.response === 'string') return obj.response;
  if (obj.result && typeof obj.result.response === 'string') return obj.result.response;
  if (Array.isArray(obj.choices) && obj.choices[0]?.message?.content) {
    return String(obj.choices[0].message.content);
  }
  return '';
}

export interface WorkersAIModelOverrides {
  textPrimary?: string;
  textFallback?: string;
  visionPrimary?: string;
  visionFallback?: string;
}

/**
 * Cloudflare Workers AI Adapter implementing PlatformAIProvider via env.AI
 */
export class WorkersAIAdapter implements PlatformAIProvider {
  readonly kind = 'workers-ai' as const;
  private readonly defaultTextModel: string;
  private readonly fallbackTextModel: string;
  private readonly defaultVisionModel: string;
  private readonly fallbackVisionModel: string;

  constructor(private readonly ai?: WorkersAILike, overrides?: WorkersAIModelOverrides) {
    this.defaultTextModel = overrides?.textPrimary?.trim() || WORKERS_AI_MODELS.TEXT_PRIMARY;
    this.fallbackTextModel = overrides?.textFallback?.trim() || WORKERS_AI_MODELS.TEXT_FALLBACK;
    this.defaultVisionModel = overrides?.visionPrimary?.trim() || WORKERS_AI_MODELS.VISION_PRIMARY;
    this.fallbackVisionModel = overrides?.visionFallback?.trim() || WORKERS_AI_MODELS.VISION_FALLBACK;
  }

  isConfigured(): boolean {
    return Boolean(this.ai);
  }

  async generateText(request: PlatformAITextRequest): Promise<PlatformAITextResponse> {
    if (!this.ai) {
      throw new Error('Cloudflare Workers AI binding (env.AI) is not configured');
    }

    const model = request.model || this.defaultTextModel;
    const timeoutMs = request.timeoutMs ?? 20_000;
    const started = Date.now();

    const inputs: Record<string, unknown> = {
      messages: request.messages,
      max_tokens: request.maxTokens ?? 1024,
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    };

    const result = await withTimeout(this.ai.run(model, inputs), timeoutMs, `WorkersAI.generateText(${model})`);
    const text = extractWorkersAIText(result);

    return {
      text,
      model,
      provider: 'workers-ai',
      latencyMs: Date.now() - started,
    };
  }

  async generateTextStream(request: PlatformAITextRequest): Promise<ReadableStream<Uint8Array> | null> {
    if (!this.ai) {
      return null;
    }

    const model = request.model || this.defaultTextModel;
    const timeoutMs = request.timeoutMs ?? 25_000;

    const result = await withTimeout(
      this.ai.run(model, {
        messages: request.messages,
        max_tokens: request.maxTokens ?? 1024,
        temperature: request.temperature ?? 0.25,
        stream: true,
      }),
      timeoutMs,
      `WorkersAI.generateTextStream(${model})`
    );

    if (result && typeof (result as ReadableStream<Uint8Array>).getReader === 'function') {
      return result as ReadableStream<Uint8Array>;
    }
    return null;
  }

  async analyzeImage(request: PlatformAIVisionRequest): Promise<PlatformAITextResponse> {
    if (!this.ai) {
      throw new Error('Cloudflare Workers AI binding (env.AI) is not configured');
    }

    const model = request.model || this.defaultVisionModel;
    const timeoutMs = request.timeoutMs ?? 30_000;
    const started = Date.now();

    const cleanBase64 = request.imageBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
    const safeMime = ['image/jpeg', 'image/png', 'image/webp'].includes(request.mimeType.toLowerCase())
      ? request.mimeType.toLowerCase()
      : 'image/jpeg';
    const dataUri = `data:${safeMime};base64,${cleanBase64}`;

    const messages = [
      ...(request.systemPrompt ? [{ role: 'system', content: request.systemPrompt }] : []),
      { role: 'user', content: request.prompt },
    ];

    const result = await withTimeout(
      this.ai.run(model, {
        messages,
        image: dataUri,
        max_tokens: request.maxTokens ?? 1500,
        temperature: request.temperature ?? 0.1,
      }),
      timeoutMs,
      `WorkersAI.analyzeImage(${model})`
    );

    const text = extractWorkersAIText(result);
    return {
      text,
      model,
      provider: 'workers-ai',
      latencyMs: Date.now() - started,
    };
  }

  getCapabilities(): PlatformAICapabilities {
    return {
      provider: 'workers-ai',
      configured: this.isConfigured(),
      textModels: [this.defaultTextModel, this.fallbackTextModel],
      visionModels: [this.defaultVisionModel, this.fallbackVisionModel],
      supportsStreaming: true,
      supportsVision: true,
      languageCapabilities: LANGUAGE_CAPABILITY_MATRIX,
    };
  }
}

export function createCloudflareRuntimeContext(env: WorkerEnv): PlatformRuntimeContext {
  if (!env.DB) {
    throw new Error('Cloudflare D1 binding (env.DB) is required');
  }
  if (!env.DOCUMENTS_BUCKET) {
    throw new Error('Cloudflare R2 binding (env.DOCUMENTS_BUCKET) is required');
  }

  const db = new D1DatabaseAdapter(env.DB);
  const storage = new R2StorageAdapter(env.DOCUMENTS_BUCKET);
  const ai = new WorkersAIAdapter(env.AI, {
    textPrimary: env.WORKERS_AI_TEXT_MODEL,
    textFallback: env.WORKERS_AI_TEXT_FALLBACK_MODEL,
    visionPrimary: env.WORKERS_AI_VISION_MODEL,
    visionFallback: env.WORKERS_AI_VISION_FALLBACK_MODEL,
  });

  return {
    runtime: 'cloudflare-worker',
    db,
    storage,
    ai,
    getInfo(): PlatformRuntimeInfo {
      return {
        runtime: 'cloudflare-worker',
        databaseKind: db.kind,
        storageKind: storage.kind,
        aiProviderKind: ai.kind,
        aiConfigured: ai.isConfigured(),
        r2Configured: true,
        d1Configured: true,
        timestamp: new Date().toISOString(),
      };
    },
  };
}
