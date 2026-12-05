import {
  AiProviderError,
  type AiCompletion,
  type AiCompletionRequest,
  type AiProvider,
} from '../src/ai/ai-provider';

/**
 * A stand-in for the model in tests: it records every request it gets and answers from a
 * function the test can replace. No network, no key.
 */
export class FakeAiProvider implements AiProvider {
  readonly name = 'fake';
  readonly model = 'fake-model-1';
  calls: AiCompletionRequest[] = [];
  /** Replace this in a test to change the answer, throw, or hang. */
  behaviour: (request: AiCompletionRequest) => Promise<AiCompletion> | AiCompletion = defaultAnswer;

  complete(request: AiCompletionRequest): Promise<AiCompletion> {
    this.calls.push(request);
    return Promise.resolve(this.behaviour(request));
  }
  reset() {
    this.calls = [];
    this.behaviour = defaultAnswer;
  }
  /** The facts document the server put between <data> tags in the last request. */
  lastFacts(): Record<string, unknown> {
    const user = this.calls.at(-1)!.user;
    return JSON.parse(user.slice(user.indexOf('<data>') + 6, user.lastIndexOf('</data>')));
  }
}

/** Risk requests get the measured sentences back (so they only use numbers that were given). */
function defaultAnswer(request: AiCompletionRequest): AiCompletion {
  const user = request.user;
  const json = user.slice(user.indexOf('<data>') + 6, user.lastIndexOf('</data>'));
  const facts = JSON.parse(json) as { indicators?: { detail: string }[] };
  const text = facts.indicators
    ? facts.indicators.map((i) => i.detail).join(' ') || 'Nothing risky was measured.'
    : 'A short summary written by the fake provider.';
  return { text, inputTokens: 120, outputTokens: 30 };
}

export { AiProviderError };
