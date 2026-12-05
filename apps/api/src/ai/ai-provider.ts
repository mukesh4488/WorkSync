/**
 * The only thing the rest of the application knows about "an AI". A new vendor means one new
 * class that implements this, and one line in the module; no business logic changes.
 */
export interface AiCompletionRequest {
  system: string;
  user: string;
  maxOutputTokens: number;
  /** Aborted when the time limit passes. An implementation must stop its network call. */
  signal: AbortSignal;
}

export interface AiCompletion {
  text: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface AiProvider {
  readonly name: string;
  readonly model: string;
  complete(request: AiCompletionRequest): Promise<AiCompletion>;
}

/** Injection token. The value is null when no provider is configured. */
export const AI_PROVIDER = Symbol('AI_PROVIDER');

export type AiErrorCode =
  'timeout' | 'provider_unavailable' | 'provider_rate_limited' | 'bad_response';

const MESSAGES: Record<AiErrorCode, string> = {
  timeout: 'The AI service took too long to answer',
  provider_unavailable: 'The AI service is not available right now',
  provider_rate_limited: 'The AI service is busy; try again in a moment',
  bad_response: 'The AI service sent an answer that could not be used',
};

/**
 * The only error a provider may throw. Its message is one of the fixed sentences above, never the
 * provider's own text (which can echo the prompt or contain secrets), so it is safe to log and show.
 */
export class AiProviderError extends Error {
  constructor(public readonly code: AiErrorCode) {
    super(MESSAGES[code]);
    this.name = 'AiProviderError';
  }
}
