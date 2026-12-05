import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';

/** Every AI setting in one place. The key is read once and never leaves this process. */
@Injectable()
export class AiConfig {
  readonly apiKey: string | null;
  readonly apiUrl: string;
  readonly model: string;
  readonly timeoutMs: number;
  readonly maxOutputTokens: number;
  readonly userRequestsPer10Minutes: number;
  readonly orgRequestsPerHour: number;
  /** The answer is cut to this many characters, whatever the model sent. */
  readonly maxOutputCharacters = 4000;

  constructor(config: ConfigService<Env, true>) {
    const get = <K extends keyof Env>(key: K) => config.get(key, { infer: true }) as Env[K];
    this.apiKey = get('ANTHROPIC_API_KEY') ?? null;
    this.apiUrl = get('ANTHROPIC_API_URL');
    this.model = get('AI_MODEL');
    this.timeoutMs = get('AI_TIMEOUT_MS');
    this.maxOutputTokens = get('AI_MAX_OUTPUT_TOKENS');
    this.userRequestsPer10Minutes = get('AI_USER_REQUESTS_PER_10_MIN');
    this.orgRequestsPerHour = get('AI_ORG_REQUESTS_PER_HOUR');
  }
}
