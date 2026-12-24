// Msg91SendError.kind (incident 2026-12-23): the outbox retries ONLY certain non-sends, so a failed WhatsApp send must
// say whether MSG91 could have accepted it. The thrown message text is unchanged.
// Run: npx jest src/notifications/msg91.service.failure-kind.spec.ts
import { ConfigService } from '@nestjs/config';
import { Msg91SendError, Msg91Service } from './msg91.service';

const config = { get: (k: string) => (k === 'MSG91_AUTH_KEY' ? 'key-123' : undefined) } as unknown as ConfigService;
const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

async function failWith(fetchImpl: () => Promise<unknown>): Promise<Msg91SendError> {
  global.fetch = jest.fn(fetchImpl) as unknown as typeof fetch;
  try {
    await new Msg91Service(config).sendWhatsappTemplate('9000000001', 'bajaj_loyalty_points', ['a']);
  } catch (e) {
    return e as Msg91SendError;
  }
  throw new Error('expected a throw');
}
const res = (status: number, body: unknown, json = true) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => {
    if (!json) throw new SyntaxError('not json');
    return body;
  },
});

describe('Msg91SendError kinds', () => {
  it.each<[string, () => Promise<unknown>, string, number | null]>([
    ['a 10 s timeout (may have been accepted)', () => Promise.reject(Object.assign(new Error('t'), { name: 'TimeoutError' })), 'TIMEOUT', null],
    ['connection refused', () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })), 'TRANSPORT_REFUSED', null],
    ['DNS failure', () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })), 'TRANSPORT_REFUSED', null],
    ['a reset mid-request (ambiguous)', () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })), 'TRANSPORT_OTHER', null],
    ['HTTP 503', () => Promise.resolve(res(503, { type: 'error', message: 'down' })), 'HTTP', 503],
    ['HTTP 429', () => Promise.resolve(res(429, { message: 'slow down' })), 'HTTP', 429],
    ['HTTP 200 {type:error}', () => Promise.resolve(res(200, { type: 'error', message: 'template not approved' })), 'PROVIDER', null],
    ['HTTP 200 non-JSON (ambiguous)', () => Promise.resolve(res(200, null, false)), 'UNREADABLE', null],
  ])('%s', async (_l, impl, kind, status) => {
    const e = await failWith(impl);
    expect(e).toBeInstanceOf(Msg91SendError);
    expect(e.kind).toBe(kind);
    expect(e.status).toBe(status);
    expect(e.message).toMatch(/^Failed to send WhatsApp template bajaj_loyalty_points: /);
  });
});
