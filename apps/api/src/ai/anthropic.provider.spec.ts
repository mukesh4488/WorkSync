import { AiProviderError } from './ai-provider';
import { AnthropicProvider } from './anthropic.provider';

const KEY = 'sk-ant-test-SECRET-123';
const request = (signal = new AbortController().signal) => ({
  system: 'rules',
  user: 'PROMPT-CONTENT',
  maxOutputTokens: 300,
  signal,
});
const make = (fetchFn: unknown) =>
  new AnthropicProvider({
    apiKey: KEY,
    apiUrl: 'https://api.example.test/',
    model: 'test-model',
    fetchFn: fetchFn as typeof fetch,
  });
const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

describe('AnthropicProvider', () => {
  it('sends the key in a header only, with the model, limits and prompt in the body', async () => {
    const fetchFn = jest.fn(() =>
      json({
        content: [
          { type: 'text', text: 'Hello' },
          { type: 'text', text: 'world' },
        ],
        usage: { input_tokens: 11, output_tokens: 5 },
      }),
    );
    const out = await make(fetchFn).complete(request());
    expect(out).toEqual({ text: 'Hello\nworld', inputTokens: 11, outputTokens: 5 });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.test/v1/messages');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe(KEY);
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(String(init.body)).not.toContain(KEY);
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'test-model',
      max_tokens: 300,
      system: 'rules',
      messages: [{ role: 'user', content: 'PROMPT-CONTENT' }],
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('ignores non-text parts and treats odd token numbers as unknown', async () => {
    const out = await make(() =>
      json({
        content: [{ type: 'tool_use' }, { type: 'text', text: 'Ok' }],
        usage: { input_tokens: -1, output_tokens: 'x' },
      }),
    ).complete(request());
    expect(out).toEqual({ text: 'Ok', inputTokens: null, outputTokens: null });
  });

  it.each([
    [429, 'provider_rate_limited'],
    [500, 'provider_unavailable'],
    [401, 'provider_unavailable'],
    [400, 'provider_unavailable'],
  ])('maps HTTP %i to %s and never reads or repeats the response body', async (status, code) => {
    const response = new Response(`echo: PROMPT-CONTENT ${KEY}`, { status });
    const text = jest.spyOn(response, 'text');
    const error = await make(() => Promise.resolve(response))
      .complete(request())
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AiProviderError);
    expect((error as AiProviderError).code).toBe(code);
    expect((error as Error).message).not.toContain('PROMPT-CONTENT');
    expect((error as Error).message).not.toContain(KEY);
    expect(text).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty answer', { content: [] }],
    ['no content at all', {}],
    ['only whitespace', { content: [{ type: 'text', text: '   ' }] }],
    ['null', null],
  ])('rejects %s as a bad response', async (_name, body) => {
    await expect(make(() => json(body)).complete(request())).rejects.toMatchObject({
      code: 'bad_response',
    });
  });

  it('a body that is not JSON is a bad response', async () => {
    const fetchFn = () => Promise.resolve(new Response('not json', { status: 200 }));
    await expect(make(fetchFn).complete(request())).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('a network failure is "unavailable", and the original error text is dropped', async () => {
    const fetchFn = () => Promise.reject(new Error(`connect failed for ${KEY} PROMPT-CONTENT`));
    const error = (await make(fetchFn)
      .complete(request())
      .catch((e: unknown) => e)) as AiProviderError;
    expect(error.code).toBe('provider_unavailable');
    expect(error.message).not.toContain(KEY);
    expect(error.message).not.toContain('PROMPT-CONTENT');
  });

  it('an aborted call is a timeout', async () => {
    const controller = new AbortController();
    const fetchFn = (_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const pending = make(fetchFn).complete(request(controller.signal));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'timeout' });
  });
});
