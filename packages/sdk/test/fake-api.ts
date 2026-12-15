// A fake `fetch` for the tests: responds from a queue and records every request.

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Headers;
  readonly body: unknown;
  readonly signal: AbortSignal | undefined;
}

type Reply = Response | Error | ((request: Recorded) => Response | Promise<Response>);

export function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
}

export function fakeApi(...replies: Reply[]): { fetch: typeof globalThis.fetch; requests: Recorded[] } {
  const requests: Recorded[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const text = typeof init?.body === 'string' ? init.body : undefined;
    const request: Recorded = {
      method: init?.method ?? 'GET',
      url: new URL(input instanceof Request ? input.url : input),
      headers: new Headers(init?.headers),
      body: text === undefined ? undefined : JSON.parse(text),
      signal: init?.signal ?? undefined,
    };
    requests.push(request);
    const reply = replies.shift();
    if (reply === undefined) throw new Error(`no response queued for ${request.method} ${request.url}`);
    if (reply instanceof Error) throw reply;
    if (typeof reply === 'function') return reply(request);
    return reply;
  };
  return { fetch, requests };
}
