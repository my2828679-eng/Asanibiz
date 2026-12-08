import type {
  PlatformAIProvider,
  PlatformAITextRequest,
  PlatformAIVisionRequest,
  PlatformAITextResponse,
  PlatformAICapabilities,
  PlatformLanguageCapability,
} from './contracts.ts';
import { LANGUAGE_CAPABILITY_MATRIX } from './aiService.ts';

export interface QwenProviderOptions {
  apiKey?: string;
  model?: string;
  endpoint?: string;
}

/**
 * Optional Server-Side Qwen API Provider (Alibaba DashScope / OpenAI-compatible)
 * Used as primary or secondary AI provider when configured via Cloudflare Worker secrets or environment variables.
 * Automatically falls back to Cloudflare Workers AI or local deterministic engine on failure.
 */
export class QwenAPIProvider implements PlatformAIProvider {
  readonly kind = 'workers-ai' as const; // Satisfies dual-compatible contract
  private apiKey?: string;
  private model: string;
  private endpoint: string;

  constructor(options?: QwenProviderOptions) {
    this.apiKey = options?.apiKey || (typeof process !== 'undefined' ? process.env.QWEN_API_KEY : undefined);
    this.model = options?.model || (typeof process !== 'undefined' ? process.env.QWEN_MODEL : undefined) || 'qwen-plus';
    this.endpoint = options?.endpoint || 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions';
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey && this.apiKey.trim().length > 5);
  }

  async generateText(request: PlatformAITextRequest): Promise<PlatformAITextResponse> {
    if (!this.isConfigured()) {
      throw new Error('Qwen API key is not configured.');
    }

    const modelToUse = request.model || this.model;
    const timeoutMs = request.timeoutMs || 20_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const payload = {
      model: modelToUse,
      messages: request.messages.map((m) => ({
        role: m.role,
        content: m.content,
      })),
      max_tokens: request.maxTokens || 1024,
      temperature: request.temperature ?? 0.2,
      response_format: request.jsonMode ? { type: 'json_object' } : { type: 'text' },
    };

    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const startTime = Date.now();
        const res = await fetch(this.endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          throw new Error(`Qwen API HTTP ${res.status}: ${errText.slice(0, 300)}`);
        }

        const data = (await res.json()) as any;
        const text = data?.choices?.[0]?.message?.content || '';
        const usage = data?.usage || {};
        const totalTokens = Number(usage.total_tokens || Math.ceil((JSON.stringify(payload).length + text.length) / 4));

        return {
          text,
          model: modelToUse,
          provider: 'workers-ai',
          tokensEstimated: totalTokens,
          latencyMs: Date.now() - startTime,
        };
      } catch (err) {
        lastErr = err;
        if (attempt === 2) break;
        // Brief backoff before retry
        await new Promise((r) => setTimeout(r, 600));
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastErr || new Error('Qwen API request failed after retry.');
  }

  async analyzeImage(request: PlatformAIVisionRequest): Promise<PlatformAITextResponse> {
    // Qwen Vision integration via OpenAI-compatible multi-modal message format
    if (!this.isConfigured()) {
      throw new Error('Qwen API key is not configured for vision.');
    }

    const modelToUse = request.model || 'qwen-vl-max';
    const timeoutMs = request.timeoutMs || 25_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const messages = [
      ...(request.systemPrompt ? [{ role: 'system', content: request.systemPrompt }] : []),
      {
        role: 'user',
        content: [
          {
            type: 'image_url',
            image_url: {
              url: `data:${request.mimeType};base64,${request.imageBase64}`,
            },
          },
          {
            type: 'text',
            text: request.prompt,
          },
        ],
      },
    ];

    try {
      const startTime = Date.now();
      const res = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: modelToUse,
          messages,
          max_tokens: request.maxTokens || 1024,
          temperature: request.temperature ?? 0.1,
          response_format: request.jsonMode ? { type: 'json_object' } : { type: 'text' },
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Qwen Vision API HTTP ${res.status}: ${errText.slice(0, 300)}`);
      }

      const data = (await res.json()) as any;
      const text = data?.choices?.[0]?.message?.content || '';
      const usage = data?.usage || {};
      const totalTokens = Number(usage.total_tokens || 500);

      return {
        text,
        model: modelToUse,
        provider: 'workers-ai',
        tokensEstimated: totalTokens,
        latencyMs: Date.now() - startTime,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  getCapabilities(): PlatformAICapabilities {
    return {
      provider: 'workers-ai',
      configured: this.isConfigured(),
      textModels: [this.model, 'qwen-max', 'qwen-plus', 'qwen-turbo'],
      visionModels: ['qwen-vl-max', 'qwen-vl-plus'],
      supportsStreaming: true,
      supportsVision: true,
      languageCapabilities: LANGUAGE_CAPABILITY_MATRIX as any,
    };
  }
}
