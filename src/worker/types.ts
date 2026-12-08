/**
 * Structural TypeScript interfaces for Cloudflare Worker bindings.
 * Keeps Worker code strictly typed without forcing heavy ambient global conflicts
 * alongside Node.js types in tsconfig.json.
 */

export interface D1Meta {
  duration?: number;
  changes?: number;
  last_row_id?: number;
  rows_read?: number;
  rows_written?: number;
}

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: D1Meta;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec?(query: string): Promise<{ count: number; duration: number }>;
}

export interface R2ObjectLike {
  key: string;
  size: number;
  etag: string;
  httpEtag?: string;
  uploaded?: Date;
  httpMetadata?: {
    contentType?: string;
  };
  customMetadata?: Record<string, string>;
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

export interface R2ObjectsLike {
  objects: R2ObjectLike[];
  truncated: boolean;
  cursor?: string;
}

export interface R2BucketLike {
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
    options?: {
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
    }
  ): Promise<R2ObjectLike | null>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  head(key: string): Promise<R2ObjectLike | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<R2ObjectsLike>;
}

export interface WorkersAILike {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

export interface FetcherLike {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
}

export interface WorkerEnv {
  DB?: D1DatabaseLike;
  DOCUMENTS_BUCKET?: R2BucketLike;
  AI?: WorkersAILike;
  ASSETS?: FetcherLike;
  ENVIRONMENT?: string;
  APP_NAME?: string;
  AUTH_SESSION_SECRET?: string;
  ADMIN_EMAIL?: string;
  ADMIN_ACCESS_KEY?: string;
  WORKERS_AI_TEXT_MODEL?: string;
  WORKERS_AI_TEXT_FALLBACK_MODEL?: string;
  WORKERS_AI_VISION_MODEL?: string;
  WORKERS_AI_VISION_FALLBACK_MODEL?: string;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}
