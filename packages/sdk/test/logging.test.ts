import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Logger, Wagyu } from '../src/index.ts';
import { fakeApi, json } from './fake-api.ts';

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A logger that records every line. */
function recordingLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const keep = (level: string) => (message: string, details?: Readonly<Record<string, unknown>>) => {
    lines.push(`${level} ${message} ${JSON.stringify(details ?? {})}`);
  };
  return { lines, error: keep('error'), warn: keep('warn'), info: keep('info'), debug: keep('debug') };
}

describe('logging', () => {
  it('logs each request at debug and never the key, the session or the destination address', async () => {
    const api = fakeApi(json({ status: 'processing' }), json({ status: 'processing' }));
    const logger = recordingLogger();
    const wagyu = new Wagyu({ fetch: api.fetch, logLevel: 'debug', logger, integratorKey: 'ik_secret_key' });

    await wagyu.raw.request('getSwapOrder', { path: { id: 'ORDER1' }, sessionId: 'session-secret' });
    await wagyu.raw.request('getSwapOrder', { path: { id: 'ORDER1' }, query: { verify: '4AdestinationAddress' } });

    const all = logger.lines.join('\n');
    expect(all).toContain('debug [wagyu] GET /v2/swaps/{id}');
    expect(all).not.toContain('ORDER1');
    expect(all).not.toContain('ik_secret_key');
    expect(all).not.toContain('session-secret');
    expect(all).not.toContain('4AdestinationAddress');
  });

  it('never logs a call’s own headers or integrator key, even when the call fails', async () => {
    const api = fakeApi(json({ code: 'unavailable', error: 'down' }, { status: 503 }));
    const logger = recordingLogger();
    const wagyu = new Wagyu({ fetch: api.fetch, logLevel: 'debug', logger });

    await expect(
      wagyu.swaps.create(
        { from: 'BTC', to: 'XMR', amount: '0.01', recipient: '4AdestinationAddress' },
        { headers: { 'x-check-token': 'token-secret' }, integratorKey: 'ik_call_secret' },
      ),
    ).rejects.toMatchObject({ status: 503 });

    const all = logger.lines.join('\n');
    expect(all).toContain('POST /v2/swaps');
    expect(all).not.toMatch(/x-check-token|token-secret|ik_call_secret/);
  });

  it('logs retries at warn by default and nothing at all when off', async () => {
    const replies = () => [
      json({ code: 'unavailable', error: 'down' }, { status: 503, headers: { 'retry-after': '0' } }),
      json({}),
    ];
    const byDefault = recordingLogger();
    const api = fakeApi(...replies());
    await new Wagyu({ fetch: api.fetch, logger: byDefault }).raw.request('getSwapTerms');
    expect(byDefault.lines).toEqual([expect.stringMatching(/^warn \[wagyu\] getSwapTerms: 503 unavailable; retrying/)]);

    const silent = recordingLogger();
    const quiet = fakeApi(...replies());
    await new Wagyu({ fetch: quiet.fetch, logger: silent, logLevel: 'off' }).raw.request('getSwapTerms');
    expect(silent.lines).toEqual([]);
  });

  it('reads the level from WAGYU_LOG, the same as logLevel', async () => {
    vi.stubEnv('WAGYU_LOG', 'debug');
    const logger = recordingLogger();
    await new Wagyu({ fetch: fakeApi(json({})).fetch, logger }).raw.request('getSwapTerms');
    expect(logger.lines.some((line) => line.startsWith('debug'))).toBe(true);
  });
});
