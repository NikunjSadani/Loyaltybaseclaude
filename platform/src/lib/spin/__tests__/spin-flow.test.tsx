/** Both doors against a small stand-in for the wheel API that keeps its own state, as the real one does. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LinkWheel } from '../LinkWheel';
import PortalWheel from '../PortalWheel';
import type { CampaignView, EntryState } from '../spin-api';

const h = vi.hoisted(() => ({
  push: vi.fn(),
  logout: vi.fn(),
  switchActivePartner: vi.fn(),
  announce: vi.fn(),
  /** The wheel's own turn. */
  turn: (async () => undefined) as () => Promise<void>,
  identity: { loading: false, activePartnerId: 'p1', operableOutlets: [] as Record<string, unknown>[] },
}));

vi.mock('next/font/google', () => ({ Poppins: () => ({ variable: 'font-spin' }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: h.push }) }));
vi.mock('@/lib/auth-client', () => ({ logout: h.logout }));
vi.mock('@/lib/partner-identity', () => ({
  usePartnerIdentity: () => h.identity,
  switchActivePartner: h.switchActivePartner,
  announceActivePartnerChanged: h.announce,
  rememberActiveOutletDisplay: vi.fn(),
}));
vi.mock('@/components/spin/sounds', () => ({ playSpinSound: vi.fn() }));
vi.mock('framer-motion', async (original) => {
  const { useState } = await import('react');
  const start = () => h.turn();
  return {
    ...(await original<typeof import('framer-motion')>()),
    useAnimation: () =>
      useState(() => ({ start, stop: vi.fn(), set: vi.fn(), subscribe: () => () => undefined, mount: () => () => undefined }))[0],
  };
});
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const HOUR = 3_600_000;
const OLD = 'a'.repeat(64);
const NEW = 'b'.repeat(64);
const LINK = '/api/public/spin/campaigns/diwali';
const PORTAL = '/api/spin/partner';

const campaign = (over: Partial<CampaignView> = {}): CampaignView => ({
  code: 'diwali',
  name: 'Diwali Draw',
  state: 'LIVE',
  message: null,
  startAt: new Date(Date.now() - HOUR).toISOString(),
  endAt: new Date(Date.now() + 48 * HOUR).toISOString(),
  look: { logoKey: null, backgroundKey: null, colours: {}, labels: {} },
  terms: 'Rule one.\nRule two.\n\nI agree to the use of my details.',
  termsHash: OLD,
  ...over,
});

const entryState = (over: Partial<EntryState> = {}): EntryState => ({
  entryId: 'e1',
  outletName: 'Kumar Stores',
  outletCode: 'K1',
  tierName: 'Gold',
  tierColours: {},
  zoneName: 'North',
  casesPurchased: '120',
  spinsTotal: 2,
  spinsUsed: 0,
  spinsRemaining: 2,
  hasWon: false,
  spins: [],
  step: 'SPIN',
  gifts: null,
  claim: null,
  ...over,
});

const GIFTS = [
  { prizeId: 'g1', name: 'Kettle', description: null, imageKey: 'spin-public/c/k/2026-01/a-gift.png' },
  { prizeId: 'g2', name: 'Watch', description: null, imageKey: null },
];
const claimOf = (over: Partial<NonNullable<EntryState['claim']>> = {}): NonNullable<EntryState['claim']> => ({
  status: 'CHOSEN',
  version: 3,
  prizeId: 'g1',
  giftName: 'Kettle',
  giftImageKey: null,
  submittedAt: null,
  sentBackReason: null,
  panNumberNeeded: true,
  panPhotoNeeded: true,
  details: { name: 'Asha Kumar', address: '1 Test Street', city: 'Pune', state: 'Maharashtra', pincode: '411001' },
  ...over,
});
const used = { spinsUsed: 2, spinsRemaining: 0 };
const claiming = (over: Partial<NonNullable<EntryState['claim']>> = {}) =>
  entryState({ ...used, hasWon: true, step: 'CLAIM', gifts: over.status === 'SENT_BACK' ? null : GIFTS, claim: claimOf(over) });

interface Sent {
  method: string;
  url: string;
  body: unknown;
}
type Reply = { status?: number; data?: unknown; code?: string; details?: Record<string, unknown> } | 'LOST' | 'SAVED_BUT_UNSURE';

/** The stand-in. `next` queues one-off replies for a call; without one the server's own state answers. */
class Server {
  campaign = campaign();
  signedIn = true;
  entries: EntryState[] = [entryState()];
  campaigns: Record<string, CampaignView> = {};
  results: ('WIN' | 'LOSE')[] = [];
  /** The outlet's KYC is approved: a claim that sends another PAN is refused every time, as by the real API. */
  kycApproved = false;
  /** False = an API from before the list told the step. */
  listsSteps = true;
  /** The terms each outlet ticked with this mobile number. Left out = the first version; null = never. */
  accepted: Record<string, string | null> = {};
  /** The other outlets of the login; undefined = an API from before they were listed. */
  others: { partnerId: string; entries: unknown[] }[] | undefined;
  plays = new Map<string, { result: 'WIN' | 'LOSE'; spinNumber: number }>();
  sent: Sent[] = [];
  private queue: [string, Reply][] = [];
  /** Calls that are answered only later. */
  hold: { call: string; until: Promise<void> } | null = null;

  next(call: string, ...replies: Reply[]) {
    for (const r of replies) this.queue.push([call, r]);
  }
  calls(call: string) {
    return this.sent.filter((s) => `${s.method} ${s.url}`.endsWith(call));
  }

  fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    this.sent.push({ method, url, body });
    expect(url.startsWith('/')).toBe(true);
    expect(init.credentials).toBe('same-origin');
    if (this.hold && `${method} ${url}`.endsWith(this.hold.call)) await this.hold.until;
    const at = this.queue.findIndex(([call]) => `${method} ${url}`.endsWith(call));
    if (at >= 0) {
      const [, reply] = this.queue.splice(at, 1)[0];
      if (reply === 'LOST') {
        this.answer(method, url, body); // done on the server; only the reply is lost
        throw new TypeError('Failed to fetch');
      }
      if (reply === 'SAVED_BUT_UNSURE') {
        this.answer(method, url, body);
        return this.reply({ status: 409, code: 'MAYBE_SAVED' });
      }
      return this.reply(reply);
    }
    return this.reply(this.answer(method, url, body));
  };

  private acceptedBy(id: string) {
    return id in this.accepted ? this.accepted[id] : OLD;
  }
  /** As the real one: a sent hash must be the current one; none is fine only when the current one was ticked before. */
  private refuseTerms(id: string, sent: string | null | undefined): Exclude<Reply, string> | null {
    const { terms, termsHash } = this.campaign;
    if ((sent ?? this.acceptedBy(id)) === termsHash) {
      this.accepted[id] = termsHash;
      return null;
    }
    return { status: 409, code: sent || this.acceptedBy(id) ? 'TERMS_CHANGED' : 'TERMS_NOT_ACCEPTED', details: { terms, termsHash } };
  }

  private reply(r: Exclude<Reply, string>): Response {
    const status = r.status ?? 200;
    const json = status < 400 ? { success: true, data: r.data } : { success: false, error: 'SERVER TEXT', details: r.code ? { code: r.code, ...r.details } : undefined };
    return new Response(JSON.stringify(json), { status });
  }

  private answer(method: string, url: string, body: unknown): Exclude<Reply, string> {
    const portal = url.startsWith(PORTAL);
    const base = portal ? PORTAL : LINK;
    if (!portal && !url.startsWith(LINK)) {
      // The first look-up may use the typed code; nothing else may.
      return method === 'GET' && /^\/api\/public\/spin\/campaigns\/[^/]+$/.test(url) ? { data: this.campaign } : { status: 404, code: 'CAMPAIGN_NOT_FOUND' };
    }
    const path = url.slice(base.length);
    if (path === '') return { data: this.campaign };
    if (path === '/otp') return { data: { sent: true, otpRef: 'ref1234567', expiresInSeconds: 300, resendAfterSeconds: 30 } };
    if (path === '/otp/verify') {
      this.signedIn = true;
      return { data: { verified: true } };
    }
    if (path === '/logout') {
      this.signedIn = false;
      return { data: { loggedOut: true } };
    }
    if (!this.signedIn) return portal ? { status: 401 } : { status: 401, code: 'SESSION_ENDED' };
    if (path === '/outlets') {
      const outlets = this.entries.map((e) => ({
        entryId: e.entryId, outletName: e.outletName, outletCode: e.outletCode, tierName: e.tierName, spinsRemaining: e.spinsRemaining,
        termsAccepted: this.acceptedBy(e.entryId) === this.campaign.termsHash,
        ...(this.listsSteps && { step: e.step }),
        ...(portal && { campaign: this.campaigns[e.entryId] ?? this.campaign }),
      }));
      return { data: portal ? { outlets, others: this.others } : { campaign: this.campaign, outlets } };
    }
    const [, , id, what] = path.split('/');
    const e = this.entries.find((x) => x.entryId === id);
    if (!e) return { status: 404, code: 'OUTLET_NOT_FOUND' };
    if (what === 'spin') {
      const { requestKey, termsHash, ...unknown } = body as { requestKey: string; termsHash?: string };
      if (Object.keys(unknown).length) return { status: 400 };
      let play = this.plays.get(requestKey);
      if (!play) {
        if (e.spinsRemaining === 0) return { status: 409, code: 'NO_SPINS' };
        const refused = this.refuseTerms(id, termsHash);
        if (refused) return refused;
        const result = this.results.shift() ?? 'LOSE';
        e.spinsUsed += 1;
        e.spinsRemaining -= 1;
        e.hasWon ||= result === 'WIN';
        if (e.spinsRemaining === 0) {
          e.step = e.hasWon ? 'CHOOSE_GIFT' : 'FINISHED';
          e.gifts = e.hasWon ? GIFTS : null;
        }
        play = { result, spinNumber: e.spinsUsed };
        e.spins = [...e.spins, play];
        this.plays.set(requestKey, play);
      }
      return { data: { ...play, spinsTotal: e.spinsTotal, spinsRemaining: e.spinsRemaining, hasWon: e.hasWon } };
    }
    if (what === 'gift') {
      const gift = GIFTS.find((g) => g.prizeId === (body as { prizeId: string }).prizeId)!;
      const { panNumberNeeded = true, panPhotoNeeded = true } = e.claim ?? {};
      const { spins, entryId, outletName } = e;
      Object.assign(e, claiming({ prizeId: gift.prizeId, giftName: gift.name, version: (e.claim?.version ?? 0) + 1, panNumberNeeded, panPhotoNeeded }), { entryId, outletName, spins });
    }
    if (what === 'claim') {
      if (e.step === 'THANK_YOU') return { status: 409, code: 'ALREADY_SUBMITTED' };
      const form = body as FormData;
      if (form.has('consent') || form.has('consentHash')) return { status: 400 };
      if (this.kycApproved && (form.has('panNumber') || form.has('panPhoto'))) return { status: 409, code: 'DETAILS_CHANGED' };
      const refused = this.refuseTerms(id, form.get('termsHash') as string | null);
      if (refused) return refused;
      Object.assign(e, { step: 'THANK_YOU', gifts: null, claim: claimOf({ status: 'SUBMITTED', version: (e.claim?.version ?? 0) + 1, detailsBy: 'OUTLET', details: null }) });
    }
    return { data: structuredClone(e) };
  }
}

let server: Server;

beforeEach(() => {
  server = new Server();
  vi.stubGlobal('fetch', server.fetch);
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/spin/DIWALI');
  h.identity = { loading: false, activePartnerId: 'p1', operableOutlets: [] };
  h.switchActivePartner.mockReset().mockResolvedValue(undefined);
  h.turn = async () => undefined;
  for (const f of [h.push, h.logout, h.announce]) f.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

const openLink = () => render(<LinkWheel code="DIWALI" />);
const openPortal = () => {
  window.history.replaceState(null, '', '/partner/spin');
  return render(<PortalWheel />);
};
const refreshPage = (open: () => unknown) => {
  cleanup();
  const { pathname, search } = window.location;
  open();
  window.history.replaceState(null, '', pathname + search);
};
const spinButton = () => screen.findByRole('button', { name: /spin now/i });
const comeBack = () => act(async () => void document.dispatchEvent(new Event('visibilitychange')));
const button = (name: string | RegExp) => screen.findByRole('button', { name });
const keysSent = () => server.sent.filter((s) => s.url.endsWith('/spin')).map((s) => (s.body as { requestKey: string }).requestKey);

const signIn = async () => {
  fireEvent.change(await screen.findByLabelText('Phone Number'), { target: { value: '9876543210' } });
  await userEvent.click(screen.getByRole('checkbox'));
  await userEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
};
const enterOtp = async () => {
  fireEvent.change(await screen.findByLabelText('Verification Code'), { target: { value: '123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Verify OTP' }));
};
const photo = () => new File(['x'], 'pan.png', { type: 'image/png' });
const sentTerms = (call: '/spin' | '/claim') =>
  server.calls(call).map(({ body }) => (body instanceof FormData ? (body.get('termsHash') ?? undefined) : (body as { termsHash?: string }).termsHash));
/** The words of the open terms, paragraph by paragraph. */
const readTerms = async () => {
  await userEvent.click(await button('Terms & Conditions'));
  const popup = await screen.findByRole('dialog', { name: /Terms and Conditions/ });
  const text = Array.from(popup.querySelectorAll('p'), (p) => p.textContent);
  fireEvent.keyDown(popup, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  return text;
};
const submit = async () => fireEvent.click(await button(/submit details/i));

describe('campaign link: sign-in', () => {
  beforeEach(() => {
    server.signedIn = false;
  });

  it('signs in with mobile and OTP and opens the only outlet, always calling with the code the server returned', async () => {
    openLink();
    await signIn();
    await enterOtp();
    expect(await screen.findByText('Welcome, Kumar Stores! Redirecting you...')).toBeInTheDocument();
    await spinButton();
    expect(server.sent[0].url).toBe('/api/public/spin/campaigns/DIWALI');
    for (const s of server.sent.slice(1)) expect(s.url.startsWith(LINK)).toBe(true);
    expect(server.calls('/otp/verify')[0].body).toEqual({ mobile: '9876543210', otpRef: 'ref1234567', otp: '123456' });
    const stored = JSON.stringify([{ ...window.localStorage }, { ...window.sessionStorage }, window.location.href]);
    expect(stored).not.toMatch(/9876543210|123456/);
  });

  it('tells an unlisted number at once', async () => {
    server.next('/otp', { status: 404, code: 'NOT_LISTED' });
    openLink();
    await signIn();
    expect(await screen.findByText('Could not send OTP')).toBeInTheDocument();
    expect(screen.getByText("We couldn't find your registration for this number.")).toBeInTheDocument();
    expect(screen.queryByLabelText('Verification Code')).toBeNull();
  });

  it.each([
    ['MOBILE_INVALID', 400, {}, /valid 10-digit phone/],
    ['OTP_NOT_AVAILABLE', 503, {}, /cannot be sent right now/],
    ['VISITOR_IP_MISSING', 503, {}, /Sign-in is not available/],
    ['OTP_NOT_SENT', 502, {}, "Couldn't send the OTP. Please try again in a moment."],
    ['TOO_MANY', 429, { retryAfterSeconds: 90 }, 'Too many requests. Please wait a few minutes and try again.'],
    [undefined, 500, {}, "Couldn't reach the server. Please try again."],
  ])('sending the OTP: %s', async (code, status, details, words) => {
    server.next('/otp', { status, code, details });
    openLink();
    await signIn();
    expect(await screen.findByText(words)).toBeInTheDocument();
  });

  it.each([
    ['OTP_WRONG', 400, { attemptsLeft: 1 }, 'Invalid OTP'],
    ['OTP_EXPIRED', 400, {}, 'Invalid OTP'],
    ['TOO_MANY', 429, { retryAfterSeconds: 20 }, 'Too many attempts. Please wait a few minutes and try again.'],
    [undefined, 500, {}, 'Network error, please try again'],
    ['BUSY', 409, {}, 'The service is temporarily unavailable. Please tap Verify OTP again.'],
    ['MAYBE_SAVED', 409, {}, 'We could not finish signing you in. Please tap Change phone number and send a new OTP.'],
  ])('checking the OTP: %s %s', async (code, status, details, words) => {
    server.next('/otp/verify', { status, code, details });
    openLink();
    await signIn();
    await enterOtp();
    expect(await screen.findByText(words)).toBeInTheDocument();
    // The way to a new code, as in the original: back to the number, which is still there, and send again.
    fireEvent.click(screen.getByRole('button', { name: 'Change phone number' }));
    expect(screen.getByLabelText('Phone Number')).toHaveValue('9876543210');
    fireEvent.click(await button('Send OTP'));
    await waitFor(() => expect(server.calls('/otp')).toHaveLength(2));
  });

  it('BUSY while checking the OTP: the same OTP can be sent again', async () => {
    server.next('/otp/verify', { status: 409, code: 'BUSY' });
    openLink();
    await signIn();
    await enterOtp();
    await screen.findByText(/tap Verify OTP again/);
    fireEvent.click(await button('Verify OTP'));
    await spinButton();
    const [first, second] = server.calls('/otp/verify');
    expect(second.body).toEqual(first.body);
  });

  it('MAYBE_SAVED while checking the OTP never opens an older sign-in', async () => {
    openLink();
    await signIn();
    server.next('/otp/verify', { status: 409, code: 'MAYBE_SAVED' });
    server.signedIn = true;
    const reads = server.calls('/outlets').length;
    await enterOtp();
    await screen.findByText(/could not finish signing you in/);
    expect(server.calls('/outlets')).toHaveLength(reads);
    expect(screen.getByLabelText('Verification Code')).toBeInTheDocument();
  });

  it('TOO_MANY right after OTP_NOT_AVAILABLE is explained too', async () => {
    server.next('/otp', { status: 503, code: 'OTP_NOT_AVAILABLE' }, { status: 429, code: 'TOO_MANY', details: { retryAfterSeconds: 30 } });
    openLink();
    await signIn();
    await screen.findByText(/cannot be sent right now/);
    fireEvent.click(await button('Send OTP'));
    expect(await screen.findByText('Too many requests. Please wait a few minutes and try again.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Verification Code')).toBeNull();
  });

  it('a winner who still has to choose goes straight to the gifts, without the access page', async () => {
    Object.assign(server.entries[0], { ...used, hasWon: true, step: 'CHOOSE_GIFT', gifts: GIFTS });
    openLink();
    await signIn();
    await enterOtp();
    expect(await screen.findByText('You Won !')).toBeInTheDocument();
    expect(screen.queryByText('Verifying Access')).toBeNull();
  });

  it('shows the terms of the campaign as plain text', async () => {
    server.campaign = campaign({ terms: '<b>Bold</b> rule' });
    openLink();
    await userEvent.click(await button('Terms & Conditions'));
    expect(await screen.findByText('<b>Bold</b> rule')).toBeInTheDocument();
  });

  it('shows the terms with their line breaks, and the PAN sentence as the last paragraph', async () => {
    openLink();
    expect(await readTerms()).toEqual(['Rule one.\nRule two.', 'I agree to the use of my details.']);
  });

  it('a number refused after the code step is not registered for this campaign', async () => {
    server.next('/otp/verify', { status: 404, code: 'NOT_LISTED' });
    openLink();
    await signIn();
    await enterOtp();
    expect(await screen.findByText("We couldn't find your registration for this campaign.")).toBeInTheDocument();
  });
});

describe('campaign pages', () => {
  it.each([
    ['PAUSED', 'Campaign Paused', true],
    ['NOT_STARTED', 'Not Started Yet', true],
    ['STOPPED', 'Campaign Closed', false],
  ] as const)('%s is a page, not an error', async (state, title, canCheck) => {
    server.campaign = campaign({ state });
    openLink();
    expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check Again' }) != null).toBe(canCheck);
    expect(screen.queryByText('SERVER TEXT')).toBeNull();
    expect(server.calls('/outlets')).toHaveLength(0);
  });

  it('goes on when a paused campaign is open again', async () => {
    server.campaign = campaign({ state: 'PAUSED' });
    openLink();
    const check = await button('Check Again');
    server.campaign = campaign();
    fireEvent.click(check);
    await spinButton();
  });

  it.each([
    ['CAMPAIGN_PAUSED', 'Campaign Paused'],
    ['CAMPAIGN_NOT_STARTED', 'Not Started Yet'],
    ['CAMPAIGN_STOPPED', 'Campaign Closed'],
  ])('%s during a spin: "Event Not Active" on the wheel, then the page instead of the old wheel', async (code, title) => {
    server.next('/spin', { status: 409, code });
    openLink();
    fireEvent.click(await spinButton());
    const popup = await screen.findByRole('dialog', { name: 'Event Not Active' });
    expect(screen.getByTestId('spins-count')).toBeInTheDocument();
    fireEvent.click(within(popup).getByRole('button', { name: 'OK' }));
    expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.queryByTestId('spins-count')).toBeNull();
  });

  it('an unknown code, and no connection at the start, both offer a way on', async () => {
    server.next('/DIWALI', { status: 404, code: 'CAMPAIGN_NOT_FOUND' }, 'LOST');
    openLink();
    expect(await screen.findByRole('heading', { name: 'Campaign Not Found' })).toBeInTheDocument();
    fireEvent.click(await button('Try Again'));
    expect(await screen.findByRole('heading', { name: 'No Connection' })).toBeInTheDocument();
    fireEvent.click(await button('Try Again'));
    await spinButton();
  });
});

describe('spinning', () => {
  it('a lost reply is asked for again with the same key, and costs one spin only', async () => {
    server.results = ['LOSE', 'LOSE'];
    server.next('/spin', 'LOST');
    openLink();
    fireEvent.click(await spinButton());
    expect(await screen.findByText(/temporarily unavailable/)).toBeInTheDocument();
    fireEvent.click(await spinButton());
    const popup = await screen.findByRole('dialog');
    const [first, second] = keysSent();
    expect(second).toBe(first);
    expect(server.entries[0].spinsUsed).toBe(1);
    expect(screen.getByTestId('spins-count')).toHaveTextContent('1/2');

    fireEvent.click(within(popup).getByRole('button', { name: 'Try Again' }));
    fireEvent.click(await spinButton());
    await waitFor(() => expect(keysSent()).toHaveLength(3));
    expect(keysSent()[2]).not.toBe(first);
  });

  it('a page refresh after a lost reply lists the result, and the next tap is a new spin', async () => {
    server.results = ['WIN'];
    server.next('/spin', 'LOST');
    openLink();
    fireEvent.click(await spinButton());
    await screen.findByText(/temporarily unavailable/);
    refreshPage(openLink);
    await spinButton();
    expect(screen.getByRole('listitem')).toHaveTextContent('#1🎉 Won!');
    expect(screen.getByTestId('spins-count')).toHaveTextContent('1/2');
    expect(server.entries[0].spinsUsed).toBe(1);
    fireEvent.click(await spinButton());
    await waitFor(() => expect(keysSent()).toHaveLength(2));
    expect(keysSent()[1]).not.toBe(keysSent()[0]);
  });

  it('keeps the key over a page refresh while the server has not counted the spin', async () => {
    server.next('/spin', { status: 500 });
    openLink();
    fireEvent.click(await spinButton());
    await screen.findByText('Unable to spin');
    refreshPage(openLink);
    fireEvent.click(await spinButton());
    await screen.findByRole('dialog');
    expect(keysSent()[1]).toBe(keysSent()[0]);
    expect(server.entries[0].spinsUsed).toBe(1);
  });

  it('still shares the key between retries when the browser blocks storage', async () => {
    const blocked = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    server.next('/spin', 'LOST');
    openLink();
    fireEvent.click(await spinButton());
    await screen.findByText(/temporarily unavailable/);
    fireEvent.click(await spinButton());
    await screen.findByRole('dialog');
    blocked.mockRestore();
    expect(keysSent()[1]).toBe(keysSent()[0]);
  });

  it.each(['SERVER', 'NOT_READY', 'CAMPAIGN_PAUSED', 'SESSION_ENDED'])('keeps the key after %s', async (code) => {
    server.next('/spin', { status: 500, code });
    openLink();
    fireEvent.click(await spinButton());
    await waitFor(() => expect(keysSent()).toHaveLength(1));
    await waitFor(() => expect(window.localStorage.getItem('spin-pending:e1')).toBe(`${keysSent()[0]} 0`));
  });

  it.each([
    ['BUSY', 409],
    ['SERVER', 500],
  ])('a failed spin (%s) uses the original words and keeps its key', async (code, status) => {
    server.next('/spin', { status, code });
    openLink();
    fireEvent.click(await spinButton());
    expect(await screen.findByText('Unable to spin')).toBeInTheDocument();
    expect(screen.getByText(code === 'BUSY' ? /temporarily unavailable/ : /Failed to complete the spin/)).toBeInTheDocument();
    fireEvent.click(await spinButton());
    await screen.findByRole('dialog');
    expect(keysSent()[1]).toBe(keysSent()[0]);
  });

  it('MAYBE_SAVED and saved: reads the state first, then turns the wheel to the saved result', async () => {
    server.results = ['WIN'];
    server.next('/spin', 'SAVED_BUT_UNSURE');
    openLink();
    fireEvent.click(await spinButton());
    expect(await screen.findByRole('dialog', { name: '🎉 Congratulations!' })).toBeInTheDocument();
    expect(screen.queryByText('Unable to spin')).toBeNull();
    expect(server.entries[0].spinsUsed).toBe(1);
    expect(keysSent()[1]).toBe(keysSent()[0]);
    const order = server.sent.slice(-3).map((s) => `${s.method} ${s.url.split('/').pop()}`);
    expect(order).toEqual(['POST spin', 'GET e1', 'POST spin']);
  });

  it('MAYBE_SAVED and not saved: says so after reading the state, and the next tap uses the same key', async () => {
    server.next('/spin', { status: 409, code: 'MAYBE_SAVED' });
    openLink();
    fireEvent.click(await spinButton());
    expect(await screen.findByText('Failed to complete the spin. Please try again.')).toBeInTheDocument();
    expect(keysSent()).toHaveLength(1);
    fireEvent.click(await spinButton());
    await screen.findByRole('dialog');
    expect(keysSent()[1]).toBe(keysSent()[0]);
    expect(server.entries[0].spinsUsed).toBe(1);
  });

  it('shows the results of earlier visits after a refresh, once each', async () => {
    server.entries[0].spinsTotal = 4;
    server.entries[0].spinsRemaining = 4;
    server.results = ['WIN', 'LOSE'];
    openLink();
    fireEvent.click(await spinButton());
    await screen.findByRole('dialog');
    refreshPage(openLink);
    await spinButton();
    const lines = () => screen.getAllByRole('listitem').map((li) => li.textContent);
    expect(lines()).toEqual(['#1🎉 Won!']);
    fireEvent.click(await spinButton());
    await screen.findByRole('dialog');
    expect(lines()).toEqual(['#1🎉 Won!', '#2Try Again']);
  });

  it('a winner whose gifts cannot be loaded still gets the gift page, with Retry', async () => {
    Object.assign(server.entries[0], { spinsUsed: 1, spinsRemaining: 1 });
    server.results = ['WIN'];
    openLink();
    const spin = await spinButton();
    server.next('GET ' + `${LINK}/outlets/e1`, 'LOST');
    fireEvent.click(spin);
    expect(await screen.findByText('Something went wrong loading your prizes. Please retry.', {}, { timeout: 5000 })).toBeInTheDocument();
    fireEvent.click(await button('Retry'));
    expect(await button('Select prize Kettle')).toBeInTheDocument();
  });

  it('an outlet that finished earlier comes back to the wheel page with its results, and "No Spins Left"', async () => {
    Object.assign(server.entries[0], { ...used, step: 'FINISHED', spins: [{ spinNumber: 1, result: 'LOSE' }, { spinNumber: 2, result: 'LOSE' }] });
    openLink();
    fireEvent.click(await spinButton());
    expect(await screen.findByRole('dialog', { name: 'No Spins Left' })).toBeInTheDocument();
    expect(screen.getByTestId('spins-count')).toHaveTextContent('0/2');
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(keysSent()).toHaveLength(0);
  });

  it('another tab used the last spin without a win: "No Spins Left" on the wheel', async () => {
    openLink();
    const spin = await spinButton();
    Object.assign(server.entries[0], { ...used, step: 'FINISHED' });
    fireEvent.click(spin);
    expect(await screen.findByRole('dialog', { name: 'No Spins Left' })).toBeInTheDocument();
  });

  it('a win before a refresh still leads to the gifts after a losing last spin', async () => {
    Object.assign(server.entries[0], { spinsUsed: 1, spinsRemaining: 1, hasWon: true });
    openLink();
    fireEvent.click(await spinButton());
    expect(await screen.findByText('You Won !')).toBeInTheDocument();
  });

  it('no win at all ends on the thank-you page', async () => {
    Object.assign(server.entries[0], { spinsUsed: 1, spinsRemaining: 1 });
    openLink();
    fireEvent.click(await spinButton());
    expect(await screen.findByText('Thank You for Playing!')).toBeInTheDocument();
  });

  it('follows the server when another tab used the last spin', async () => {
    openLink();
    const spin = await spinButton();
    Object.assign(server.entries[0], { ...used, hasWon: true, step: 'CHOOSE_GIFT', gifts: GIFTS });
    fireEvent.click(spin);
    expect(await screen.findByText('You Won !')).toBeInTheDocument();
  });

  it('coming back to the tab shows what the other tab did, but never cuts off a turning wheel', async () => {
    openLink();
    await spinButton();
    Object.assign(server.entries[0], { spinsUsed: 1, spinsRemaining: 1 });
    await comeBack();
    await waitFor(() => expect(screen.getByTestId('spins-count')).toHaveTextContent('1/2'));

    fireEvent.click(await spinButton());
    await waitFor(() => expect(server.entries[0].spinsRemaining).toBe(0));
    const reads = server.calls('GET ' + `${LINK}/outlets/e1`).length;
    await comeBack();
    expect(server.calls('GET ' + `${LINK}/outlets/e1`)).toHaveLength(reads);
    expect(await screen.findByText('Thank You for Playing!')).toBeInTheDocument();
  });

  it('an ended session goes back to the mobile number and says why', async () => {
    openLink();
    const spin = await spinButton();
    server.signedIn = false;
    fireEvent.click(spin);
    expect(await screen.findByLabelText('Phone Number')).toBeInTheDocument();
    expect(await screen.findByText('Your session has expired. Please sign in again.')).toBeInTheDocument();
  });
});

describe('gift and claim', () => {
  const choosing = () => Object.assign(server.entries[0], { ...used, hasWon: true, step: 'CHOOSE_GIFT', gifts: GIFTS });
  const pick = async (name: string) => {
    fireEvent.click(await button(`Select prize ${name}`));
    fireEvent.click(await button('Claim Your Prize'));
  };

  it('chooses, changes the gift after a refresh, sends the details, and a later visit shows the wheel page', async () => {
    choosing();
    openLink();
    await pick('Kettle');
    await screen.findByLabelText('PAN Number *');
    // Right after choosing, the form is as in the original: the gift is shown only when it is opened again later.
    expect(screen.queryByText('Your gift')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change gift' })).toBeNull();
    refreshPage(openLink);
    // The details form is what is left to do; the gift can still be changed.
    expect(await screen.findByLabelText('PAN Number *')).toBeInTheDocument();
    expect(screen.queryByText('You Won !')).toBeNull();
    expect(screen.getByText('Kettle')).toBeInTheDocument();
    fireEvent.click(await button('Change gift'));
    expect(await button('Select prize Kettle')).toHaveAttribute('aria-pressed', 'true');
    expect(await button('Claim Your Prize')).toBeEnabled();
    await pick('Watch');
    await screen.findByLabelText('PAN Number *');
    expect(screen.queryByText('Your gift')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change gift' })).toBeNull();
    expect(server.entries[0].claim!.giftName).toBe('Watch');
    expect(screen.queryByLabelText('Phone Number *')).toBeNull();
    expect(screen.queryByText(/I agree to/)).toBeNull();

    fireEvent.change(await screen.findByLabelText('PAN Number *'), { target: { value: 'abcde1234f' } });
    fireEvent.change(screen.getByLabelText('Address Line 2'), { target: { value: 'Near Park' } });
    const file = photo();
    await userEvent.upload(screen.getByLabelText('Upload PAN Card *'), file);
    await submit();
    expect(await screen.findByText('Thank You, Asha Kumar!')).toBeInTheDocument();
    const form = server.calls('/claim')[0].body as FormData;
    const file2 = form.get('panPhoto') as File;
    expect(file2.name).toBe('pan.png');
    form.delete('panPhoto');
    expect(Object.fromEntries(form)).toEqual({
      version: '2', name: 'Asha Kumar', address: '1 Test Street, Near Park', city: 'Pune', state: 'Maharashtra', pincode: '411001',
      panNumber: 'ABCDE1234F',
    });
    expect(JSON.stringify({ ...window.localStorage })).not.toMatch(/ABCDE1234F|Asha/);

    refreshPage(openLink);
    await spinButton();
    expect(screen.getByTestId('spins-count')).toHaveTextContent('0/2');
  });

  const ready = { panNumberNeeded: false, panPhotoNeeded: false };
  /** A winner who has chosen comes back to the form. */
  const toForm = () => button(/submit details/i);

  describe('a form that was replaced', () => {
    const fill = async () => {
      fireEvent.change(screen.getByLabelText('PAN Number *'), { target: { value: 'ABCDE1234F' } });
      fireEvent.change(screen.getByLabelText('Full Name *'), { target: { value: 'New Name' } });
      fireEvent.change(screen.getByLabelText('Address Line 2'), { target: { value: 'Near Park' } });
      await userEvent.upload(screen.getByLabelText('Upload PAN Card *'), photo());
    };
    const expectAllThere = async () => {
      expect(await screen.findByLabelText('PAN Number *')).toHaveValue('ABCDE1234F');
      expect(screen.getByLabelText('Full Name *')).toHaveValue('New Name');
      expect(screen.getByLabelText('Address Line 2')).toHaveValue('Near Park');
      expect(screen.getByText('Photo chosen: pan.png')).toBeInTheDocument();
      expect(JSON.stringify([{ ...window.localStorage }, { ...window.sessionStorage }, window.location.href])).not.toMatch(/ABCDE1234F|New Name/);
    };
    const expectEmpty = () => {
      expect(screen.getByLabelText('PAN Number *')).toHaveValue('');
      expect(screen.getByLabelText('Full Name *')).toHaveValue('Asha Kumar');
      expect(screen.queryByText('Photo chosen: pan.png')).toBeNull();
    };
    const pause = () => (server.campaign = campaign({ state: 'PAUSED' }));

    it.each([
      ['CAMPAIGN_PAUSED', 'Campaign Paused'],
      ['CAMPAIGN_STOPPED', 'Campaign Closed'],
      ['OUTLET_NOT_FOUND', 'Outlet Not Available'],
    ])('%s: the page says it, with no message on top', async (code, title) => {
      server.entries = [claiming()];
      openLink();
      server.next('/gift', { status: 409, code });
      fireEvent.click(await button('Change gift'));
      await pick('Kettle');
      await screen.findByRole('heading', { name: title });
      await act(async () => {});
      expect(screen.queryByText("Couldn't claim prize")).toBeNull();
      if (code === 'CAMPAIGN_STOPPED') return;
      fireEvent.click(await button(code === 'CAMPAIGN_PAUSED' ? 'Check Again' : 'Try Again'));
      await toForm();
      await fill();
      server.next('/claim', { status: 409, code });
      await submit();
      await screen.findByRole('heading', { name: title });
      await act(async () => {});
      expect(screen.queryByText('Error')).toBeNull();
    });

    it.each([
      ['link', openLink],
      ['portal', openPortal],
    ])('sent during a pause (%s): after the pause the form is back with the photo, and can be sent', async (_, open) => {
      server.entries = [claiming()];
      open();
      await toForm();
      await fill();
      server.next('/claim', { status: 409, code: 'CAMPAIGN_PAUSED' });
      pause();
      await submit();
      await screen.findByRole('heading', { name: 'Campaign Paused' });
      fireEvent.click(await button('Check Again'));
      await screen.findByRole('heading', { name: 'Campaign Paused' });
      server.campaign = campaign();
      fireEvent.click(await button('Check Again'));
      await expectAllThere();
      await submit();
      await screen.findByText('Thank You, New Name!');
      expect(((server.calls('/claim')[1].body as FormData).get('panPhoto') as File).name).toBe('pan.png');
    });

    it('a pause noticed when coming back to the tab does not lose it either', async () => {
      server.entries = [claiming()];
      openLink();
      await toForm();
      await fill();
      pause();
      server.next(`GET ${LINK}/outlets/e1`, { status: 409, code: 'CAMPAIGN_PAUSED' });
      await comeBack();
      await screen.findByRole('heading', { name: 'Campaign Paused' });
      server.campaign = campaign();
      await comeBack();
      await expectAllThere();
    });

    it('an ended session: the same mobile number finds it again, another one does not', async () => {
      server.entries = [claiming()];
      server.signedIn = false;
      openLink();
      await signIn();
      await enterOtp();
      await toForm();
      for (const mobile of ['9876543210', '9876543211']) {
        await fill();
        server.signedIn = false;
        await submit();
        fireEvent.change(await screen.findByLabelText('Phone Number'), { target: { value: mobile } });
        await userEvent.click(screen.getByRole('checkbox'));
        await userEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
        await enterOtp();
        if (mobile === '9876543210') await expectAllThere();
      }
      await toForm();
      expectEmpty();
    });

    it('a page that does not know the earlier mobile number (reloaded while signed in) never hands it to the next sign-in', async () => {
      server.entries = [claiming()];
      openLink();
      await toForm();
      await fill();
      server.signedIn = false;
      await submit();
      fireEvent.change(await screen.findByLabelText('Phone Number'), { target: { value: '9876543211' } });
      await userEvent.click(screen.getByRole('checkbox'));
      await userEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
      await enterOtp();
      await toForm();
      expectEmpty();
    });

    it('having to choose the gift again keeps it; details changed by someone else win over the typed ones', async () => {
      server.entries = [claiming()];
      openLink();
      await toForm();
      await fill();
      server.next('/claim', { status: 409, code: 'CHOOSE_GIFT_FIRST' });
      Object.assign(server.entries[0], { step: 'CHOOSE_GIFT', claim: null });
      await submit();
      await pick('Kettle');
      await toForm();
      await expectAllThere();

      server.next('/claim', { status: 409, code: 'DETAILS_CHANGED' });
      server.entries[0].claim = claimOf({ version: 9, details: { ...claimOf().details!, city: 'Nagpur' } });
      await submit();
      await waitFor(() => expect(screen.getByLabelText('City *')).toHaveValue('Nagpur'));
      await expectAllThere();
    });

    it('a stopped campaign closes everything', async () => {
      server.entries = [claiming()];
      openLink();
      await toForm();
      await fill();
      server.next('/claim', { status: 409, code: 'CAMPAIGN_STOPPED' });
      await submit();
      await screen.findByRole('heading', { name: 'Campaign Closed' });
      await comeBack();
      await toForm();
      expectEmpty();
    });

    it('another outlet never sees it, nor does the same one afterwards', async () => {
      server.entries = [claiming(), { ...claiming(), entryId: 'e2', outletName: 'Verma Mart' }];
      openLink();
      fireEvent.click(await button(/Kumar Stores/));
      await toForm();
      await fill();
      for (const name of [/Verma Mart/, /Kumar Stores/]) {
        fireEvent.click(await button('Change outlet'));
        fireEvent.click(await button(name));
        await toForm();
        expectEmpty();
      }
    });
  });

  it.each([
    ['link', openLink],
    ['portal', openPortal],
  ])('every step starts at its top (%s)', async (_, open) => {
    server.entries = [entryState({ spinsUsed: 1, spinsRemaining: 1, hasWon: true })];
    server.next('/claim', { status: 400, code: 'PAN_PHOTO_INVALID' });
    open();
    const page = document.documentElement;
    fireEvent.click(await spinButton());
    page.scrollTop = 279;
    await screen.findByText('You Won !');
    expect(page.scrollTop).toBe(0);
    fireEvent.click(await button('Select prize Kettle'));
    page.scrollTop = 300;
    fireEvent.click(await button('Claim Your Prize'));
    await button(/submit details/i);
    expect(page.scrollTop).toBe(0);
    fireEvent.change(screen.getByLabelText('PAN Number *'), { target: { value: 'ABCDE1234F' } });
    await userEvent.upload(screen.getByLabelText('Upload PAN Card *'), photo());
    page.scrollTop = 600;
    await submit();
    // A refusal that keeps the form does not move the page.
    await screen.findByText(/must be a clear JPG/);
    expect(page.scrollTop).toBe(600);
    await submit();
    await screen.findByText('Thank You, Asha Kumar!');
    expect(page.scrollTop).toBe(0);
    // ... and its message does not follow to the next step.
    expect(screen.queryByText(/must be a clear JPG/)).toBeNull();
  });

  it('"OTP Sent" does not follow to the gifts', async () => {
    choosing();
    server.signedIn = false;
    openLink();
    await signIn();
    await screen.findByText('OTP Sent');
    await enterOtp();
    await screen.findByText('You Won !');
    expect(screen.queryByText('OTP Sent')).toBeNull();
  });

  it('DETAILS_CHANGED because the KYC was approved: says which PAN is used and stops asking for it', async () => {
    server.entries = [claiming()];
    openLink();
    await toForm();
    await userEvent.upload(screen.getByLabelText('Upload PAN Card *'), photo());
    fireEvent.change(screen.getByLabelText('PAN Number *'), { target: { value: 'ABCDE1234F' } });
    Object.assign(server.entries[0].claim!, ready);
    server.kycApproved = true;
    // The first time the state cannot be read again: the fields stay, and the next answer must still lead out.
    server.next(`GET ${LINK}/outlets/e1`, 'LOST');
    await submit();
    expect(await screen.findByText(/details changed after you opened/)).toBeInTheDocument();
    await submit();
    expect(await screen.findByText(/PAN is already approved in your registration/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByLabelText('PAN Number *')).toBeNull());
    await submit();
    await screen.findByText('Thank You, Asha Kumar!');
    // No loop: once the page knows, the typed PAN and the photo are never sent again.
    expect(server.calls('/claim')).toHaveLength(3);
    const form = server.calls('/claim')[2].body as FormData;
    expect([form.has('panNumber'), form.has('panPhoto')]).toEqual([false, false]);
  });

  it('a claim that is MAYBE_SAVED: thank-you page if it was, else asked again with everything still there', async () => {
    server.entries = [claiming(ready)];
    openLink();
    await toForm();
    fireEvent.change(screen.getByLabelText('Full Name *'), { target: { value: 'New Name' } });
    server.next('/claim', { status: 409, code: 'MAYBE_SAVED' }, 'SAVED_BUT_UNSURE');
    await submit();
    expect(await screen.findByText('This was not saved. Please try again.')).toBeInTheDocument();
    expect(screen.getByLabelText('Full Name *')).toHaveValue('New Name');
    await submit();
    // Not the typed name and address: another tab may have been first, with others.
    expect(await screen.findByText('Thank You, Kumar Stores!')).toBeInTheDocument();
    expect(server.calls('/claim')).toHaveLength(2);
  });

  it('a gift choice that is MAYBE_SAVED: goes on if it was, else stays with the original words', async () => {
    choosing();
    openLink();
    server.next('/gift', { status: 409, code: 'MAYBE_SAVED' }, 'SAVED_BUT_UNSURE');
    await pick('Kettle');
    expect(await screen.findByText('Failed to claim this prize. Please try again.')).toBeInTheDocument();
    fireEvent.click(await button('Claim Your Prize'));
    expect(await button(/submit details/i)).toBeInTheDocument();
    expect(server.calls('/gift')).toHaveLength(2);
  });

  it('BUSY while sending says that nothing was saved', async () => {
    server.entries = [claiming(ready)];
    openLink();
    await toForm();
    server.next('/claim', { status: 409, code: 'BUSY' });
    await submit();
    expect(await screen.findByText(/nothing was saved. Please try again/)).toBeInTheDocument();
  });

  it('a gift that has gone stays on the gift page with the new list', async () => {
    choosing();
    server.next('/gift', { status: 409, code: 'GIFT_GONE' });
    openLink();
    fireEvent.click(await button('Select prize Kettle'));
    server.entries[0].gifts = [GIFTS[1]];
    fireEvent.click(await button('Claim Your Prize'));
    expect(await screen.findByText(/no longer available. Please choose another/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Select prize Kettle' })).toBeNull());
    expect(screen.getByRole('button', { name: 'Select prize Watch' })).toBeInTheDocument();
  });

  it('a gift picture that cannot be loaded leaves a usable card', async () => {
    choosing();
    openLink();
    const card = await button('Select prize Kettle');
    const picture = card.querySelector('img')!;
    expect(picture.getAttribute('src')).toBe('/api/public/spin/images/spin-public/c/k/2026-01/a-gift.png');
    fireEvent.error(picture);
    expect(card.querySelector('img')).toBeNull();
    expect(within(card).getByText('🎁')).toBeInTheDocument();
  });

  it.each([
    ['nothing', { panNumberNeeded: false, panPhotoNeeded: false }, false, false],
    ['the photo only', { panNumberNeeded: false }, false, true],
    ['the number only', { panPhotoNeeded: false }, true, false],
  ])('asks for %s of the PAN when that is what is missing', async (_, over, number, picture) => {
    server.entries = [claiming(over)];
    openLink();
    await toForm();
    expect(screen.queryByLabelText('PAN Number *') != null).toBe(number);
    expect(screen.queryByLabelText('Upload PAN Card *') != null).toBe(picture);
    expect(screen.queryByText(/I agree to/)).toBeNull();
    if (picture) await userEvent.upload(screen.getByLabelText('Upload PAN Card *'), photo());
    if (number) fireEvent.change(screen.getByLabelText('PAN Number *'), { target: { value: 'ABCDE1234F' } });
    await submit();
    expect(await screen.findByText('Thank You, Asha Kumar!')).toBeInTheDocument();
    const form = server.calls('/claim')[0].body as FormData;
    expect([form.has('panNumber'), form.has('panPhoto')]).toEqual([number, picture]);
  });

  it('sent back: shows why, locks the gift, and lets a PAN on file be replaced or kept', async () => {
    server.entries = [claiming({ status: 'SENT_BACK', sentBackReason: 'PAN photo is blurred', panNumberNeeded: false, panPhotoNeeded: false })];
    openLink();
    expect(await screen.findByText('PAN photo is blurred')).toBeInTheDocument();
    expect(screen.getByText('Your gift')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Change gift' })).toBeNull();
    expect(screen.queryByText('You Won !')).toBeNull();
    await userEvent.upload(screen.getByLabelText(/New PAN card photo/), photo());
    await submit();
    await screen.findByText('Thank You, Asha Kumar!');
    const form = server.calls('/claim')[0].body as FormData;
    expect([form.has('panNumber'), form.has('panPhoto')]).toEqual([false, true]);
  });

  it.each([
    ['PAN_PHOTO_INVALID', 400, /must be a clear JPG/],
    ['UPLOAD_FAILED', 502, /nothing was submitted/],
    [undefined, 413, /photo is too large/],
    [undefined, 400, /details were not accepted/],
    [undefined, 500, /cannot be sent twice/],
  ])('claim refused (%s, %i) keeps what was typed', async (code, status, words) => {
    server.entries = [claiming({ panNumberNeeded: false, panPhotoNeeded: false })];
    server.next('/claim', { status, code });
    openLink();
    await toForm();
    fireEvent.change(await screen.findByLabelText('Full Name *'), { target: { value: 'New Name' } });
    await submit();
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(screen.queryByText('SERVER TEXT')).toBeNull();
    expect(screen.getByLabelText('Full Name *')).toHaveValue('New Name');
  });

  it('DETAILS_MISSING asks for the missing part and keeps what was typed', async () => {
    server.entries = [claiming({ panNumberNeeded: false, panPhotoNeeded: false })];
    server.next('/claim', { status: 400, code: 'DETAILS_MISSING', details: { missing: ['PAN number'] } });
    openLink();
    await toForm();
    fireEvent.change(await screen.findByLabelText('Full Name *'), { target: { value: 'New Name' } });
    server.entries[0].claim!.panNumberNeeded = true;
    await submit();
    expect(await screen.findByText(/Still needed: PAN number/)).toBeInTheDocument();
    expect(await screen.findByLabelText('PAN Number *')).toBeInTheDocument();
    expect(screen.getByLabelText('Full Name *')).toHaveValue('New Name');
  });

  it('DETAILS_CHANGED shows the new details', async () => {
    server.entries = [claiming({ panNumberNeeded: false, panPhotoNeeded: false })];
    server.next('/claim', { status: 409, code: 'DETAILS_CHANGED' });
    openLink();
    await toForm();
    server.entries[0].claim = claimOf({ version: 5, panNumberNeeded: false, panPhotoNeeded: false, details: { ...claimOf().details!, name: 'Ravi Kumar' } });
    await submit();
    expect(await screen.findByText(/details changed after you opened/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('Full Name *')).toHaveValue('Ravi Kumar'));
  });

  it('a claim whose reply was lost ends on the thank-you page when sent again', async () => {
    server.entries = [claiming({ panNumberNeeded: false, panPhotoNeeded: false })];
    server.next('/claim', 'LOST');
    openLink();
    await toForm();
    await submit();
    await screen.findByText(/cannot be sent twice/);
    await submit();
    expect(await screen.findByText('Thank You, Kumar Stores!')).toBeInTheDocument();
  });

  describe('the claim moved on while the outlet had it open', () => {
    const notSaved = /^Your last changes were not saved: these details were already completed/;
    const correcting = () => (server.entries = [claiming({ status: 'SENT_BACK', sentBackReason: 'x', ...ready })]);
    const type = async () => fireEvent.change(await screen.findByLabelText('Full Name *'), { target: { value: 'New Name' } });
    const over = (claim: Partial<NonNullable<EntryState['claim']>>) =>
      Object.assign(server.entries[0], { step: 'THANK_YOU', gifts: null, claim: claimOf({ status: 'SUBMITTED', version: 4, details: null, ...claim }) });
    const completed = () => over({ detailsBy: 'GIFSY' });
    const byOtherTab = () => over({ detailsBy: 'OUTLET' });
    const cancelled = () => Object.assign(server.entries[0], { step: 'CLOSED', gifts: null, claim: null });
    const settled = () => act(async () => {});
    const expectOneMessage = () => {
      expect(screen.getAllByText(/not saved/)).toHaveLength(1);
      expect(screen.queryByText('SUCCESS!')).toBeNull();
      expect(screen.queryByText('Error')).toBeNull();
      expect(screen.queryByText(/already been submitted/)).toBeNull();
    };

    it.each([
      ['link', openLink],
      ['portal', openPortal],
    ])('completed or checked by Gifsy: not saved, and no success (%s)', async (_, open) => {
      correcting();
      open();
      await type();
      completed();
      await submit();
      expect(await screen.findByText(notSaved)).toBeInTheDocument();
      await settled();
      expectOneMessage();
      expect(await button('Exit')).toBeInTheDocument();
    });

    it('a first submission that somebody else completed is not a success either', async () => {
      server.entries = [claiming(ready)];
      openLink();
      await type();
      completed();
      await submit();
      expect(await screen.findByText(notSaved)).toBeInTheDocument();
      await settled();
      expectOneMessage();
    });

    it('cancelled: closed and not saved, in one message', async () => {
      correcting();
      openLink();
      await type();
      cancelled();
      server.next('/claim', { status: 409, code: 'CLAIM_CLOSED' });
      await submit();
      expect(await screen.findByRole('heading', { name: 'Claim Closed' })).toBeInTheDocument();
      expect(screen.getByText(/^Your last changes were not saved: your prize claim is closed/)).toBeInTheDocument();
      await settled();
      expectOneMessage();
    });

    it('campaign stopped: its page only', async () => {
      correcting();
      openLink();
      await type();
      server.next('/claim', { status: 409, code: 'CAMPAIGN_STOPPED' });
      await submit();
      expect(await screen.findByRole('heading', { name: 'Campaign Closed' })).toBeInTheDocument();
      await settled();
      expect(screen.queryByText('Error')).toBeNull();
      expect(screen.queryByText('SUCCESS!')).toBeNull();
    });

    it.each(['LOST', 'SAVED_BUT_UNSURE'] as const)('its own details sent twice (%s) are a success, without an error', async (first) => {
      server.entries = [claiming(ready)];
      server.next('/claim', first);
      openLink();
      await type();
      await submit();
      if (first === 'LOST') {
        await screen.findByText(/cannot be sent twice/);
        await submit();
      }
      expect(await screen.findByText('SUCCESS!')).toBeInTheDocument();
      await settled();
      expect(screen.queryByText('Error')).toBeNull();
      expect(screen.queryByText(/not saved/)).toBeNull();
    });

    it('an attempt known not to be saved does not make the next refusal a success', async () => {
      correcting();
      server.next('/claim', { status: 409, code: 'MAYBE_SAVED' });
      openLink();
      await type();
      await submit();
      await screen.findByText('This was not saved. Please try again.');
      completed();
      await submit();
      expect(await screen.findByText(notSaved)).toBeInTheDocument();
      expect(screen.queryByText('SUCCESS!')).toBeNull();
    });

    it.each([
      [completed, notSaved],
      [cancelled, /^Your last changes were not saved: your prize claim is closed/],
    ])('noticed when coming back to the tab with something typed (%#)', async (move, words) => {
      correcting();
      openLink();
      await type();
      move();
      await comeBack();
      expect(await screen.findByText(words)).toBeInTheDocument();
      expectOneMessage();
    });

    describe('after a reply that was lost or unclear', () => {
      const later = /^Your details were received, but the change you made afterwards was not saved/;
      const unknown = /^Your claim is complete, but we could not confirm that your last details/;
      const typeCity = () => fireEvent.change(screen.getByLabelText('City *'), { target: { value: 'Nagpur' } });
      /** Sends once, without a clear answer. */
      const unsureOnce = async (reply: Reply, start = () => void (server.entries = [claiming(ready)])) => {
        start();
        server.next('/claim', reply);
        openLink();
        await type();
        await submit();
        await screen.findByText(/cannot be sent twice/);
      };
      const expectOnly = async (words: RegExp) => {
        expect(await screen.findByText(words)).toBeInTheDocument();
        await settled();
        expect(screen.queryByText('SUCCESS!')).toBeNull();
        expect(screen.queryByText('Error')).toBeNull();
        expect(screen.getAllByText(/not saved|not confirm/)).toHaveLength(1);
      };
      const expectSuccess = async () => {
        expect(await screen.findByText('SUCCESS!')).toBeInTheDocument();
        await settled();
        expect(screen.queryByText(/not saved|not confirm/)).toBeNull();
      };

      it.each(['a field', 'the photo'])('%s changed afterwards: received, but that change is not saved', async (what) => {
        await unsureOnce('LOST', () => void correcting());
        if (what === 'a field') typeCity();
        else await userEvent.upload(screen.getByLabelText(/New PAN card photo/), photo());
        await submit();
        await expectOnly(later);
      });

      it('changed afterwards and seen when coming back to the tab', async () => {
        await unsureOnce('LOST');
        typeCity();
        await comeBack();
        await expectOnly(later);
      });

      it('changed and sent again without an answer: which of the two was saved is not known', async () => {
        await unsureOnce({ status: 500 });
        typeCity();
        server.next('/claim', 'LOST');
        await submit();
        await waitFor(() => expect(server.calls('/claim')).toHaveLength(2));
        await settled();
        await submit();
        await expectOnly(unknown);
      });

      describe('and the outlet was left and opened again', () => {
        const start = async () => {
          server.entries = [claiming(ready), { ...claiming(ready), entryId: 'e2', outletName: 'Verma Mart' }];
          server.next('/claim', 'LOST');
          openLink();
          fireEvent.click(await button(/Kumar Stores/));
          await type();
          await submit();
          await screen.findByText(/cannot be sent twice/);
        };
        const leave = async () => fireEvent.click(await button('Change outlet'));
        const reopen = async () => fireEvent.click(await button(/Kumar Stores/));

        it('nothing changed since: a success', async () => {
          await start();
          await leave();
          await reopen();
          await expectSuccess();
        });

        it('a change typed and never sent is not saved', async () => {
          await start();
          typeCity();
          await leave();
          await reopen();
          await expectOnly(later);
        });

        it.each([false, true])('a change sent, again without an answer: not known (other outlet unclear too: %s)', async (other) => {
          await start();
          typeCity();
          server.next('/claim', 'LOST');
          await submit();
          await waitFor(() => expect(server.calls('/claim')).toHaveLength(2));
          await settled();
          await leave();
          if (other) {
            fireEvent.click(await button(/Verma Mart/));
            await type();
            server.next('/claim', 'LOST');
            await submit();
            await screen.findByText(/cannot be sent twice/);
            await leave();
          }
          await reopen();
          await expectOnly(unknown);
          if (!other) return;
          await leave();
          fireEvent.click(await button(/Verma Mart/));
          await expectSuccess();
        });

        it('not saved the first time, then sent again without an answer: the first one still counts', async () => {
          server.entries = [claiming(ready), { ...claiming(ready), entryId: 'e2', outletName: 'Verma Mart' }];
          server.next('/claim', { status: 500 }, 'LOST');
          openLink();
          await reopen();
          await type();
          await submit();
          await screen.findByText(/cannot be sent twice/);
          await leave();
          await reopen();
          await toForm();
          expect(screen.getByLabelText('Full Name *')).toHaveValue('Asha Kumar');
          await submit();
          await waitFor(() => expect(server.calls('/claim')).toHaveLength(2));
          await settled();
          await comeBack();
          await expectOnly(unknown);
        });
      });

      it('another gift chosen afterwards is not saved', async () => {
        await unsureOnce('LOST');
        fireEvent.click(await button('Change gift'));
        fireEvent.click(await button('Select prize Watch'));
        server.next('/gift', { status: 409, code: 'ALREADY_SUBMITTED' });
        fireEvent.click(await button('Claim Your Prize'));
        await expectOnly(later);
      });

      it('not saved, and Gifsy completed the claim before the next try', async () => {
        await unsureOnce({ status: 500 });
        completed();
        await submit();
        await expectOnly(notSaved);
      });

      it.each([
        ['Gifsy changed it since', { version: 5, detailsBy: 'GIFSY' as const }],
        ['an API that does not tell', { version: 4 }],
      ])('not known whose details these are (%s)', async (_, claim) => {
        await unsureOnce({ status: 500 });
        over(claim);
        await submit();
        await expectOnly(unknown);
      });

      it('another tab was first: received, without the address typed here', async () => {
        await unsureOnce({ status: 500 });
        byOtherTab();
        await submit();
        await expectSuccess();
        expect(screen.queryByText('Delivery Details')).toBeNull();
      });

      it('saved and already checked by Gifsy is a success', async () => {
        await unsureOnce('LOST');
        server.entries[0].claim!.version += 1;
        await comeBack();
        await expectSuccess();
      });

      it('unclear, and by now completed by Gifsy: no success', async () => {
        server.entries = [claiming(ready)];
        openLink();
        await type();
        server.next('/claim', { status: 409, code: 'MAYBE_SAVED' });
        completed();
        await submit();
        await expectOnly(notSaved);
      });

      it('saved, then sent back before the page could look: asks to check, and does not say that it was not saved', async () => {
        server.entries = [claiming(ready)];
        openLink();
        await type();
        server.next('/claim', { status: 409, code: 'MAYBE_SAVED' });
        server.entries = [claiming({ status: 'SENT_BACK', sentBackReason: 'Blurred', version: 5, ...ready })];
        await submit();
        expect(await screen.findByText(/details changed after you opened/)).toBeInTheDocument();
        expect(await screen.findByText('Blurred')).toBeInTheDocument();
        expect(screen.queryByText(/not saved/)).toBeNull();
      });

      it.each([
        [{ status: 429, code: 'TOO_MANY' }, /could not confirm that your details were saved. Please wait a few minutes/],
        [{ status: 409, code: 'BUSY' }, /cannot be sent twice/],
      ])('the look afterwards is refused (%#): not known, and a success once it is', async (refusal, words) => {
        server.entries = [claiming(ready)];
        openLink();
        await type();
        server.next('/claim', 'SAVED_BUT_UNSURE');
        server.next(`GET ${LINK}/outlets/e1`, refusal);
        await submit();
        expect(await screen.findByText(words)).toBeInTheDocument();
        expect(screen.queryByText(/nothing was saved|not saved/)).toBeNull();
        await comeBack();
        await expectSuccess();
      });

      it('BUSY on the second try does not say that nothing was saved', async () => {
        await unsureOnce('LOST');
        server.next('/claim', { status: 409, code: 'BUSY' });
        await submit();
        await settled();
        expect(screen.queryByText(/nothing was saved/)).toBeNull();
        expect(screen.getByText(/cannot be sent twice/)).toBeInTheDocument();
      });

      it.each(['LOST', 'SAVED_BUT_UNSURE'] as const)('a pause after it (%s): the thank-you page, not the wheel', async (reply) => {
        server.entries = [claiming(ready)];
        openLink();
        await type();
        server.next('/claim', reply);
        server.next(`GET ${LINK}/outlets/e1`, { status: 409, code: 'CAMPAIGN_PAUSED' });
        server.campaign = campaign({ state: 'PAUSED' });
        await submit();
        if (reply === 'LOST') {
          await screen.findByText(/cannot be sent twice/);
          await comeBack();
        }
        await screen.findByRole('heading', { name: 'Campaign Paused' });
        server.campaign = campaign();
        fireEvent.click(await button('Check Again'));
        await expectSuccess();
      });

      it('a new sign-in after it: the thank-you page, not the wheel', async () => {
        server.entries = [claiming(ready)];
        server.signedIn = false;
        openLink();
        await signIn();
        await enterOtp();
        await type();
        server.next('/claim', 'SAVED_BUT_UNSURE');
        server.next(`GET ${LINK}/outlets/e1`, { status: 401, code: 'SESSION_ENDED' });
        await submit();
        await signIn();
        await enterOtp();
        expect(await screen.findByText('SUCCESS!', {}, { timeout: 5000 })).toBeInTheDocument();
      });

      it.each([
        [{ version: 4 }, /^Your last changes were not saved: your prize claim is closed/],
        [{ version: 5 }, /^We could not confirm whether your last details were saved, but your prize claim is closed/],
      ])('cancelled since (%#)', async (claim, words) => {
        await unsureOnce({ status: 500 });
        over({ status: 'CANCELLED', ...claim });
        server.entries[0].step = 'CLOSED';
        await comeBack();
        await expectOnly(words);
      });
    });

    it.each([
      ['checked', () => over({ version: 5, detailsBy: 'GIFSY' })],
      ['cancelled', cancelled],
    ])('the page stays honest when the claim is %s later', async (_, move) => {
      correcting();
      openLink();
      await type();
      completed();
      await submit();
      await screen.findByText(notSaved);
      move();
      await comeBack();
      await settled();
      expectOneMessage();
    });

    it('noticed when coming back with nothing typed: nothing was lost', async () => {
      correcting();
      openLink();
      await toForm();
      completed();
      await comeBack();
      expect(await screen.findByText('SUCCESS!')).toBeInTheDocument();
      expect(screen.queryByText(/not saved/)).toBeNull();
    });

    it('noticed after a pause', async () => {
      correcting();
      openLink();
      await type();
      server.campaign = campaign({ state: 'PAUSED' });
      server.next('/claim', { status: 409, code: 'CAMPAIGN_PAUSED' });
      await submit();
      await screen.findByRole('heading', { name: 'Campaign Paused' });
      completed();
      server.campaign = campaign();
      fireEvent.click(await button('Check Again'));
      expect(await screen.findByText(notSaved)).toBeInTheDocument();
    });

    it('without a connection to see the present state, the form stays and says the same', async () => {
      correcting();
      openLink();
      await type();
      completed();
      server.next(`GET ${LINK}/outlets/e1`, 'LOST');
      await submit();
      expect(await screen.findByText(notSaved)).toBeInTheDocument();
      expect(screen.getByLabelText('Full Name *')).toHaveValue('New Name');
    });

    it('a gift chosen too late is not a success', async () => {
      choosing();
      openLink();
      fireEvent.click(await button('Select prize Kettle'));
      server.next('/gift', { status: 409, code: 'ALREADY_SUBMITTED' });
      completed();
      fireEvent.click(await button('Claim Your Prize'));
      expect(await screen.findByText(notSaved)).toBeInTheDocument();
      await settled();
      expect(screen.queryByText("Couldn't claim prize")).toBeNull();
      expect(screen.queryByText('SUCCESS!')).toBeNull();
    });
  });

  it.each(['SPINS_REMAIN', 'CHOOSE_GIFT_FIRST', 'CLAIM_CLOSED', 'NO_WIN'])('%s moves to the screen the server says', async (code) => {
    server.entries = [claiming({ panNumberNeeded: false, panPhotoNeeded: false })];
    server.next('/claim', { status: 409, code });
    openLink();
    await toForm();
    server.entries = [entryState({ ...used, step: 'CLOSED', hasWon: true })];
    await submit();
    expect(await screen.findByRole('heading', { name: 'Claim Closed' })).toBeInTheDocument();
  });
});

describe('terms', () => {
  const doors = [
    ['link', openLink],
    ['portal', openPortal],
  ] as const;
  const tick = async () => fireEvent.click(await screen.findByRole('checkbox'));
  const changeTerms = () => (server.campaign = campaign({ terms: 'Rule three.', termsHash: NEW }));

  it('link: the tick at sign-in counts for the version shown there, for the spin and the claim', async () => {
    server.signedIn = false;
    server.accepted.e1 = null;
    openLink();
    await signIn();
    await enterOtp();
    const spin = await spinButton();
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(spin);
    await screen.findByRole('dialog');
    expect(sentTerms('/spin')).toEqual([OLD]);
  });

  it('link: terms that changed between the sign-in page and the wheel need a new tick', async () => {
    server.signedIn = false;
    server.accepted.e1 = null;
    openLink();
    await signIn();
    changeTerms();
    await enterOtp();
    fireEvent.click(await spinButton());
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(screen.getByText('The Terms & Conditions have changed.')).toBeInTheDocument();
    expect(keysSent()).toHaveLength(0);
  });

  it.each(doors)('before the first spin: no spin without the tick, and why; gone once accepted (%s)', async (_, open) => {
    server.accepted.e1 = null;
    open();
    const spin = await spinButton();
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(spin).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(spin);
    expect(await screen.findByText(/tick the box above SPIN NOW/)).toBeInTheDocument();
    expect(keysSent()).toHaveLength(0);
    expect(screen.getByRole('checkbox')).toHaveAttribute('aria-invalid', 'true');
    expect(await readTerms()).toEqual(['Rule one.\nRule two.', 'I agree to the use of my details.']);
    expect(screen.getByRole('checkbox')).not.toBeChecked();

    await tick();
    expect(screen.getByRole('checkbox')).not.toHaveAttribute('aria-invalid');
    expect(keysSent()).toHaveLength(0);
    fireEvent.click(await spinButton());
    const popup = await screen.findByRole('dialog');
    expect(sentTerms('/spin')).toEqual([OLD]);
    fireEvent.click(within(popup).getByRole('button', { name: 'Try Again' }));
    await waitFor(() => expect(screen.queryByRole('checkbox')).toBeNull());
    refreshPage(open);
    await spinButton();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('portal: every outlet has its own tick', async () => {
    server.entries = [entryState(), entryState({ entryId: 'e2', outletName: 'Verma Mart' })];
    server.accepted = { e1: null, e2: null };
    openPortal();
    fireEvent.click(await button(/Kumar Stores/));
    await tick();
    fireEvent.click(await button('Change outlet'));
    fireEvent.click(await button(/Verma Mart/));
    await spinButton();
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });

  it('an outlet without spins is not asked for a tick', async () => {
    server.accepted.e1 = null;
    server.entries = [entryState({ ...used, step: 'FINISHED' })];
    openPortal();
    fireEvent.click(await spinButton());
    expect(await screen.findByRole('dialog', { name: 'No Spins Left' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it.each(doors)('TERMS_CHANGED at a spin: the new terms, a new tick and a new press (%s)', async (_, open) => {
    open();
    const spin = await spinButton();
    changeTerms();
    fireEvent.click(spin);
    expect(await screen.findByText(/Terms & Conditions have changed, and no spin was used/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(await readTerms()).toEqual(['Rule three.']);
    fireEvent.click(await spinButton());
    expect(keysSent()).toHaveLength(1);
    await tick();
    expect(keysSent()).toHaveLength(1);
    fireEvent.click(await spinButton());
    await screen.findByRole('dialog');
    expect(sentTerms('/spin')).toEqual([undefined, NEW]);
    expect(server.entries[0].spinsUsed).toBe(1);
  });

  it('TERMS_NOT_ACCEPTED at a spin does not say that they changed', async () => {
    openLink();
    const spin = await spinButton();
    server.accepted.e1 = null;
    fireEvent.click(spin);
    expect(await screen.findByText(/Please agree to the Terms & Conditions first/)).toBeInTheDocument();
    expect(screen.queryByText(/have changed/)).toBeNull();
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });

  it('a spin of unknown outcome keeps its key and gets its saved result, although the terms changed', async () => {
    server.accepted.e1 = null;
    server.next('/spin', 'LOST');
    server.results = ['WIN'];
    openPortal();
    await tick();
    fireEvent.click(await spinButton());
    await screen.findByText(/temporarily unavailable/);
    changeTerms();
    fireEvent.click(await spinButton());
    expect(await screen.findByRole('dialog', { name: '🎉 Congratulations!' })).toBeInTheDocument();
    expect(keysSent()[1]).toBe(keysSent()[0]);
    expect(server.entries[0].spinsUsed).toBe(1);
  });

  it.each(doors)('TERMS_CHANGED at the claim keeps everything typed, and the photo (%s)', async (_, open) => {
    server.entries = [claiming()];
    open();
    fireEvent.change(await screen.findByLabelText('PAN Number *'), { target: { value: 'ABCDE1234F' } });
    fireEvent.change(screen.getByLabelText('Full Name *'), { target: { value: 'New Name' } });
    await userEvent.upload(screen.getByLabelText('Upload PAN Card *'), photo());
    expect(screen.queryByRole('checkbox')).toBeNull();
    changeTerms();
    await submit();
    expect(await screen.findByText(/Terms & Conditions have changed, and nothing was sent/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(await readTerms()).toEqual(['Rule three.']);
    await submit();
    expect(await screen.findByText(/tick the box above Submit Details/)).toBeInTheDocument();
    expect(server.calls('/claim')).toHaveLength(1);
    expect(screen.getByLabelText('PAN Number *')).toHaveValue('ABCDE1234F');
    expect(screen.getByLabelText('Full Name *')).toHaveValue('New Name');
    expect(screen.getByText('Photo chosen: pan.png')).toBeInTheDocument();
    await tick();
    expect(server.calls('/claim')).toHaveLength(1);
    await submit();
    await screen.findByText('Thank You, New Name!');
    expect(sentTerms('/claim')).toEqual([undefined, NEW]);
    expect(((server.calls('/claim')[1].body as FormData).get('panPhoto') as File).name).toBe('pan.png');
  });

  it('a claim whose outlet never ticked asks for it at once', async () => {
    server.accepted.e1 = null;
    server.entries = [claiming({ panNumberNeeded: false, panPhotoNeeded: false })];
    openPortal();
    await submit();
    expect(await screen.findByText(/tick the box above Submit Details/)).toBeInTheDocument();
    await tick();
    await submit();
    await screen.findByText('Thank You, Asha Kumar!');
    expect(sentTerms('/claim')).toEqual([OLD]);
  });
});

describe('the end of a spin', () => {
  it('coming back to the tab while the wheel turns never replaces it, also when more spins are left', async () => {
    let stop!: () => void;
    h.turn = () => new Promise<void>((resolve) => (stop = resolve));
    server.entries = [entryState({ spinsTotal: 4, spinsRemaining: 4 })];
    openPortal();
    fireEvent.click(await spinButton());
    await waitFor(() => expect(server.entries[0].spinsUsed).toBe(1));
    await act(async () => {});
    // Another tab spins too, and this one comes back to the front.
    Object.assign(server.entries[0], { spinsUsed: 2, spinsRemaining: 2 });
    await comeBack();
    await act(async () => stop());
    expect(await screen.findByRole('dialog')).toHaveTextContent('Better Luck Next Time!');
  });

  it('coming back while the last result is being looked up still ends on the thank-you page', async () => {
    Object.assign(server.entries[0], { spinsUsed: 1, spinsRemaining: 1 });
    openLink();
    fireEvent.click(await spinButton());
    const read = `GET ${LINK}/outlets/e1`;
    const before = server.calls(read).length;
    let answer!: () => void;
    server.hold = { call: read, until: new Promise<void>((resolve) => (answer = resolve)) };
    await waitFor(() => expect(server.calls(read).length).toBeGreaterThan(before), { timeout: 5000 });
    await comeBack();
    await act(async () => answer());
    expect(await screen.findByText('Thank You for Playing!')).toBeInTheDocument();
  });
});

describe('several outlets', () => {
  beforeEach(() => {
    server.entries = [entryState(), entryState({ entryId: 'e2', outletName: 'Verma Mart', outletCode: 'V1' })];
  });

  it('chooses first; refresh stays on the outlet; the back button returns to the list', async () => {
    openLink();
    fireEvent.click(await button(/Verma Mart/));
    expect(await screen.findByText('Welcome, Verma Mart!')).toBeInTheDocument();
    expect(window.location.search).toBe('?outlet=e2');
    refreshPage(openLink);
    expect(await screen.findByText('Welcome, Verma Mart!')).toBeInTheDocument();
    act(() => window.history.back());
    expect(await screen.findByText('Choose Your Outlet')).toBeInTheDocument();
  });

  it('"Exit" goes back to the other outlets, and an outlet that is not in the list is ignored', async () => {
    Object.assign(server.entries[0], { ...used, step: 'FINISHED' });
    window.history.replaceState(null, '', '/spin/DIWALI?outlet=nobody');
    openLink();
    fireEvent.click(await button(/Kumar Stores/));
    fireEvent.click(await spinButton());
    fireEvent.click(await button('Exit'));
    expect(await screen.findByText('Choose Your Outlet')).toBeInTheDocument();
    fireEvent.click(await button('Sign Out'));
    expect(await screen.findByLabelText('Phone Number')).toBeInTheDocument();
    expect(server.calls('/logout')).toHaveLength(1);
  });
});

describe('a gift that waits, in the outlet list', () => {
  const shop = (n: number, over: Partial<EntryState> = {}) => entryState({ entryId: `e${n}`, outletName: `Shop ${n}`, ...over });
  const rows = async () => {
    await screen.findByRole('heading', { name: 'Choose Your Outlet' });
    return screen.getAllByRole('button', { name: /^Shop/ }).map((b) => b.textContent!);
  };
  const doors = [
    ['link', openLink],
    ['portal', openPortal],
  ] as const;

  it.each(doors)('says so and comes first, and gives no hint for any other shop (%s)', async (_, open) => {
    server.entries = [
      shop(1, { hasWon: true, spinsUsed: 1, spinsRemaining: 1 }), // won, but its own page does not say what comes next yet
      shop(2, { ...used, step: 'FINISHED' }),
      shop(3, { ...used, hasWon: true, step: 'CLAIM', claim: claimOf() }),
      shop(4, { ...used, hasWon: true, step: 'THANK_YOU' }),
      shop(5, { ...used, hasWon: true, step: 'CLOSED' }),
      shop(6, { ...used, hasWon: true, step: 'CHOOSE_GIFT', gifts: GIFTS }),
    ];
    open();
    const list = await rows();
    expect(list.map((t) => t.slice(0, 6))).toEqual(['Shop 3', 'Shop 6', 'Shop 1', 'Shop 2', 'Shop 4', 'Shop 5']);
    expect(list[0]).toContain('Gift waiting: send your details');
    expect(list[1]).toContain('Gift waiting: choose your gift');
    for (const t of list.slice(0, 2)) expect(t).toMatch(/Closes on/);
    for (const t of list.slice(0, 2)) expect(t).not.toMatch(/All spins used/);
    for (const t of list.slice(2)) expect(t).not.toMatch(/gift|won|prize/i);
    expect(list[2]).toContain('1 spin left');
    for (const t of list.slice(3)) expect(t).toContain('All spins used');
    fireEvent.click(await button(/Shop 6/));
    expect(await screen.findByText('You Won !')).toBeInTheDocument();
  });

  it.each(doors)('an API that does not tell the step: the list is as before (%s)', async (_, open) => {
    server.listsSteps = false;
    server.entries = [shop(1), shop(2, { ...used, step: 'CHOOSE_GIFT', gifts: GIFTS })];
    open();
    const list = await rows();
    expect(list[0]).toContain('2 spins left');
    expect(list[1]).toContain('All spins used');
    expect(list.join()).not.toMatch(/gift/i);
  });

  it('portal: a paused campaign says that it can be finished later, a stopped or unopened one says nothing', async () => {
    const waiting = { ...used, hasWon: true, step: 'CHOOSE_GIFT', gifts: GIFTS } as const;
    server.entries = [shop(1, waiting), shop(2, waiting), shop(3, waiting), shop(4, waiting)];
    server.campaigns.e1 = campaign({ state: 'STOPPED' });
    server.campaigns.e2 = campaign({ state: 'NOT_STARTED' });
    server.campaigns.e3 = campaign({ state: 'PAUSED' });
    openPortal();
    const list = await rows();
    expect(list.map((t) => t.slice(0, 6))).toEqual(['Shop 4', 'Shop 3', 'Shop 1', 'Shop 2']);
    expect(list[1]).toContain('Gift waiting. The campaign is paused; you can finish when it resumes.');
    expect(list[1]).not.toMatch(/choose your gift/);
    expect(list[2]).toContain('Campaign Closed');
    expect(list[2] + list[3]).not.toMatch(/gift/i);
  });
});

describe('a gift that waits at another outlet of the login', () => {
  const sibling = (n: number, own = false) => ({
    partnerId: `p${n}`, outletId: `o${n}`, outletCode: `C${n}`, outletName: `Shop ${n}`, businessName: `Firm ${n}`, ownerName: 'x', isOwnLogin: own,
  });
  const row = (step: EntryState['step'], over: Partial<CampaignView> = {}) => ({
    entryId: `x-${Math.random()}`, outletName: 'Any', outletCode: null, tierName: 'Gold', spinsRemaining: 0, termsAccepted: true, step, campaign: campaign(over),
  });
  const list = async () => {
    await screen.findByText('Your other outlets');
    return screen.getAllByRole('button', { name: /^Shop/ }).map((b) => b.textContent!);
  };
  beforeEach(() => {
    h.identity.operableOutlets = [sibling(1, true), sibling(2), sibling(3), sibling(4), sibling(5), sibling(6)];
  });

  it('is said in the same words, waiting ones first, and nothing for the others', async () => {
    server.others = [
      { partnerId: 'p3', entries: [row('CLAIM', { state: 'PAUSED' })] },
      { partnerId: 'p4', entries: [row('CHOOSE_GIFT', { state: 'STOPPED' }), row('CLAIM', { state: 'NOT_STARTED' })] },
      { partnerId: 'p5', entries: [row('SPIN'), row('CLAIM')] },
      { partnerId: 'p6', entries: [row('CHOOSE_GIFT')] },
      { partnerId: 'nobody', entries: [row('CLAIM')] },
    ];
    openPortal();
    const texts = await list();
    expect(texts.map((t) => t.slice(0, 6))).toEqual(['Shop 5', 'Shop 6', 'Shop 3', 'Shop 2', 'Shop 4']);
    expect(texts[0]).toContain('Gift waiting: send your details');
    expect(texts[0]).toMatch(/Closes on/);
    expect(texts[1]).toContain('Gift waiting: choose your gift');
    expect(texts[2]).toContain('Gift waiting. The campaign is paused; you can finish when it resumes.');
    expect(texts[3] + texts[4]).not.toMatch(/gift/i);
    fireEvent.click(await button(/Shop 5/));
    await waitFor(() => expect(h.switchActivePartner).toHaveBeenCalledWith('p5'));
  });

  it('an API that does not list them: as before', async () => {
    openPortal();
    expect((await list()).join()).not.toMatch(/gift/i);
  });

  it('is said on the wheel page too, on the button that leads to the list', async () => {
    server.others = [{ partnerId: 'p5', entries: [row('CLAIM')] }];
    openPortal();
    fireEvent.click(await button(/Kumar Stores/));
    await spinButton();
    expect(screen.queryByRole('button', { name: 'Change outlet' })).toBeNull();
    fireEvent.click(await button('Gift waiting at another outlet'));
    expect((await list())[0]).toContain('Shop 5');
  });

  it('a stopped campaign elsewhere leaves the button as it is', async () => {
    server.others = [{ partnerId: 'p5', entries: [row('CLAIM', { state: 'STOPPED' })] }];
    openPortal();
    fireEvent.click(await button(/Kumar Stores/));
    expect(await button('Change outlet')).toBeInTheDocument();
  });
});

describe('partner portal', () => {
  const sibling = (n: number, own = false) => ({
    partnerId: `p${n}`, outletId: `o${n}`, outletCode: `C${n}`, outletName: `Shop ${n}`, businessName: `Firm ${n}`, ownerName: 'x', isOwnLogin: own,
  });

  it('opens the only outlet without a second sign-in, and spins', async () => {
    openPortal();
    fireEvent.click(await spinButton());
    expect(await screen.findByRole('dialog')).toHaveTextContent('Better Luck Next Time!');
    for (const s of server.sent) expect(s.url.startsWith(PORTAL)).toBe(true);
    expect(screen.queryByText('Powered by Gifsy')).toBeNull();
  });

  it('lists several campaigns, and one that has not started is a page with a way back', async () => {
    server.entries = [entryState(), entryState({ entryId: 'e2' })];
    server.campaigns.e2 = campaign({ code: 'holi', name: 'Holi Draw', state: 'NOT_STARTED', startAt: new Date(Date.now() + HOUR).toISOString() });
    openPortal();
    expect(await screen.findByText('Diwali Draw')).toBeInTheDocument();
    fireEvent.click(await button(/Holi Draw/));
    expect(await screen.findByRole('heading', { name: 'Not Started Yet' })).toBeInTheDocument();
    fireEvent.click(await button('Choose Another Outlet'));
    fireEvent.click(await button(/Diwali Draw/));
    await spinButton();
  });

  it('a login with several outlets sees the list first and can switch to another one', async () => {
    h.identity.operableOutlets = [sibling(1, true), sibling(2)];
    openPortal();
    await button(/Kumar Stores/);
    h.switchActivePartner.mockImplementation(async () => {
      server.entries = [entryState({ entryId: 'e9', outletName: 'Shop 2 Wheel' })];
    });
    fireEvent.click(await button(/Shop 2/));
    expect(await screen.findByText('Welcome, Shop 2 Wheel!')).toBeInTheDocument();
    expect(h.switchActivePartner).toHaveBeenCalledWith('p2');
    expect(h.announce).toHaveBeenCalled();
    expect(window.location.search).toBe('?outlet=e9');
  });

  it('says so when there is no campaign, and leads home', async () => {
    server.entries = [];
    openPortal();
    expect(await screen.findByText('This outlet is not in a wheel campaign right now.')).toBeInTheDocument();
    fireEvent.click(await button('Back to Home'));
    expect(h.push).toHaveBeenCalledWith('/partner/dashboard');
  });

  it('an outlet choice that is no longer allowed falls back to the own outlet once', async () => {
    server.next('/outlets', { status: 403, code: 'OUTLET_FORBIDDEN' });
    openPortal();
    await spinButton();
    expect(h.switchActivePartner).toHaveBeenCalledWith(null);
  });

  it.each([
    ['MOBILE_CHANGED', 403, 'Mobile Number Changed', 'Sign In Again'],
    [undefined, 401, 'Please Sign In Again', 'Sign In Again'],
    ['PARTNER_ONLY', 403, 'Partners Only', 'Back to Home'],
    ['LINK_ONLY', 403, 'Open the Campaign Link', 'Back to Home'],
    [undefined, 404, 'Wheel Not Available', 'Back to Home'],
    ['OUTLET_NOT_FOUND', 404, 'Outlet Not Available', 'Try Again'],
  ])('%s (%i) is explained with a next step', async (code, status, title, next) => {
    server.next('/outlets', { status, code });
    openPortal();
    expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
    fireEvent.click(await button(next));
    if (next === 'Sign In Again') expect(h.logout).toHaveBeenCalled();
    else if (next === 'Back to Home') expect(h.push).toHaveBeenCalledWith('/partner/dashboard');
    else await spinButton();
  });

  it('popups are drawn in the layer between the portal bars, not over the whole window', async () => {
    openPortal();
    fireEvent.click(await spinButton());
    const popup = await screen.findByRole('dialog');
    expect(popup.closest('[class*="layer"]')).not.toBeNull();
    expect(popup.closest('[class*="embedded"]')).not.toBeNull();
  });
});
