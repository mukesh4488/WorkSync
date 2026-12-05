import {
  AiProviderError,
  type AiCompletion,
  type AiCompletionRequest,
  type AiProvider,
} from './ai-provider';

export interface AnthropicOptions {
  apiKey: string;
  apiUrl: string;
  model: string;
  /** For tests. */
  fetchFn?: typeof fetch;
}

/** Talks to the Anthropic Messages API over plain HTTPS (no SDK, so no extra dependency). */
export class AnthropicProvider implements AiProvider {
  readonly name = 'anthropic';
  readonly model: string;
  private readonly url: string;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: AnthropicOptions) {
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.url = `${options.apiUrl.replace(/\/+$/, '')}/v1/messages`;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async complete(request: AiCompletionRequest): Promise<AiCompletion> {
    let response: Response;
    try {
      response = await this.fetchFn(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: request.maxOutputTokens,
          system: request.system,
          messages: [{ role: 'user', content: request.user }],
        }),
        signal: request.signal,
      });
    } catch {
      // Whatever went wrong (timeout, DNS, TLS), the error text is never kept.
      throw new AiProviderError(request.signal.aborted ? 'timeout' : 'provider_unavailable');
    }
    // The body of an error response is never read or stored: it can echo the prompt.
    if (response.status === 429) throw new AiProviderError('provider_rate_limited');
    if (!response.ok) throw new AiProviderError('provider_unavailable');

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new AiProviderError(request.signal.aborted ? 'timeout' : 'bad_response');
    }
    const { content, usage } = (body ?? {}) as {
      content?: { type?: string; text?: unknown }[];
      usage?: { input_tokens?: unknown; output_tokens?: unknown };
    };
    const text = Array.isArray(content)
      ? content
          .filter((part) => part?.type === 'text' && typeof part.text === 'string')
          .map((part) => part.text as string)
          .join('\n')
      : '';
    if (!text.trim()) throw new AiProviderError('bad_response');
    const count = (v: unknown) =>
      typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
    return {
      text,
      inputTokens: count(usage?.input_tokens),
      outputTokens: count(usage?.output_tokens),
    };
  }
}
