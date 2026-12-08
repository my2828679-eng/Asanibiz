/**
 * Platform-Agnostic Runtime Contracts for AsaniBiz Dual-Compatible Architecture
 *
 * Keeps core business logic decoupled from runtime-specific implementations:
 * - Preview / Local Dev: Node.js + Express + node:sqlite + Local R2-compatible disk storage
 * - Production: Cloudflare Workers + D1 + R2 + Workers AI
 *
 * ZERO Node-only, Cloudflare-only, Google AI, or Firebase imports allowed in this file.
 */

export type PlatformRuntimeKind = 'node-preview' | 'cloudflare-worker';

export type SqlParam = string | number | null | Uint8Array;

export interface PlatformQueryResult<T = Record<string, unknown>> {
  results: T[];
  meta?: {
    changes?: number;
    lastRowId?: number | string;
  };
}

export interface PlatformStatement {
  sql: string;
  params: SqlParam[];
}

export interface PlatformDatabase {
  readonly kind: 'sqlite-node' | 'cloudflare-d1';
  queryAll<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]>;
  queryFirst<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T | null>;
  execute(sql: string, params?: SqlParam[]): Promise<{ changes: number; lastRowId?: number | string }>;
  batch(statements: PlatformStatement[]): Promise<PlatformQueryResult[]>;
}

export interface StoredObjectMetadata {
  key: string;
  size: number;
  contentType: string;
  sha256?: string;
  etag?: string;
  uploadedAt: string;
  customMetadata?: Record<string, string>;
}

export interface StoredObjectPayload extends StoredObjectMetadata {
  body: Uint8Array;
}

export interface PlatformObjectStorage {
  readonly kind: 'local-r2-compat' | 'cloudflare-r2';
  put(
    key: string,
    data: Uint8Array | ArrayBuffer | string,
    options: {
      contentType: string;
      sha256?: string;
      customMetadata?: Record<string, string>;
    }
  ): Promise<StoredObjectMetadata>;
  get(key: string): Promise<StoredObjectPayload | null>;
  head(key: string): Promise<StoredObjectMetadata | null>;
  delete(key: string): Promise<void>;
  list(prefix?: string, limit?: number): Promise<StoredObjectMetadata[]>;
}

export type SupportedAILanguage = 'en' | 'ur' | 'ur-roman' | 'pa' | 'sd' | 'ps';

export interface PlatformLanguageCapability {
  code: SupportedAILanguage;
  label: string;
  localDeterministicSupport: 'full';
  aiTextSupport: 'strong' | 'moderate' | 'limited-script';
  aiVisionSupport: 'strong' | 'moderate' | 'limited-script';
  voiceSpeechSupport: 'browser-dependent';
  notes: string;
}

export interface PlatformAIMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface PlatformAITextRequest {
  messages: PlatformAIMessage[];
  model?: string;
  maxTokens?: number;
  temperature?: number;
  jsonMode?: boolean;
  timeoutMs?: number;
  stream?: boolean;
}

export interface PlatformAIVisionRequest {
  imageBase64: string;
  mimeType: string;
  prompt: string;
  systemPrompt?: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  jsonMode?: boolean;
  timeoutMs?: number;
}

export interface PlatformAITextResponse {
  text: string;
  model: string;
  provider: 'workers-ai' | 'local-rule-engine' | 'preview-adapter';
  tokensEstimated?: number;
  latencyMs?: number;
}

export interface PlatformAICapabilities {
  provider: 'workers-ai' | 'preview-compat';
  configured: boolean;
  textModels: string[];
  visionModels: string[];
  supportsStreaming: boolean;
  supportsVision: boolean;
  languageCapabilities: PlatformLanguageCapability[];
}

export interface PlatformAIProvider {
  readonly kind: 'workers-ai' | 'preview-compat';
  isConfigured(): boolean;
  generateText(request: PlatformAITextRequest): Promise<PlatformAITextResponse>;
  generateTextStream?(request: PlatformAITextRequest): Promise<ReadableStream<Uint8Array> | null>;
  analyzeImage(request: PlatformAIVisionRequest): Promise<PlatformAITextResponse>;
  getCapabilities(): PlatformAICapabilities;
}

export interface PlatformRuntimeInfo {
  runtime: PlatformRuntimeKind;
  databaseKind: PlatformDatabase['kind'];
  storageKind: PlatformObjectStorage['kind'];
  aiProviderKind: PlatformAIProvider['kind'];
  aiConfigured: boolean;
  r2Configured: boolean;
  d1Configured: boolean;
  timestamp: string;
}

export interface PlatformRuntimeContext {
  readonly runtime: PlatformRuntimeKind;
  readonly db: PlatformDatabase;
  readonly storage: PlatformObjectStorage;
  readonly ai?: PlatformAIProvider;
  getInfo(): PlatformRuntimeInfo;
}
