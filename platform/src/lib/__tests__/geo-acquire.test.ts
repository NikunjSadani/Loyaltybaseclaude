// @vitest-environment node
/**
 * geo-acquire.test.ts — the timed high-accuracy GPS acquire used by the capture FEs on
 * geo-fence tenants (Bajaj).
 *
 * GA1: early-accept — the first fix at/under the target accuracy resolves immediately + clears the watch
 * GA2: keeps the BEST fix, then resolves it when the cap elapses (no early-accept fix arrived)
 * GA3: no geolocation support → resolves null (never hangs)
 * GA4: a geolocation error with NO prior fix → resolves null
 * GA5: a geolocation error AFTER a fix → resolves the best fix seen
 * GA6: measures lockMs and always clears the watch exactly once
 * SH1–SH5: concurrent acquires SHARE one in-flight acquisition (same fix, no early settle of the
 *          first caller, joiner waits ≤ remaining time, fresh acquisition after settle, 5 s cap)
 * PH1–PH4: the visibility photo's per-call 15 s cap (fix at ~12 s kept, null after the cap,
 *          mixed caps keep their own deadlines on one watch)
 * FR1–FR4: the 20 s freshness window (owner 2026-12-10): a reading 15 s old is accepted, 25 s old is
 *          rejected — explicit timestamps + fake timers, no wall-clock sleeps
 * RC1–RC5: recency-aware choice — accuracy wins only among readings ≤ 10 s old that agree with the
 *          newest; an older (10–20 s) reading is used only when nothing newer exists
 * OC1–OC4: outlier resistance — a single uncorroborated jump never wins/early-accepts while an older
 *          CONFIRMED (≥ 2 agreeing) cluster is ≤ 10 s old; a corroborated move wins; older-precise +
 *          newer-vague agree · SP1: sparse one-vs-one scatter is not a jump — the newest wins/early-accepts
 * L1/L1b: at the cap on a jump pick, an in-wait reading no less accurate than the cluster pick wins
 * NF1: non-finite readings ignored · VG1–VG2: agreement radius capped at 100 m per reading
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  acquirePreciseFix,
  startPreciseWatch,
  GEO_ACQUIRE_MAX_MS,
  GEO_ACQUIRE_PHOTO_MAX_MS,
  GEO_ACQUIRE_TARGET_ACCURACY_M,
  GEO_ACQUIRE_FRESHNESS_MS,
  GEO_AGREEMENT_RADIUS_CAP_M,
} from '../geo-acquire';

type SuccessCb = (p: GeolocationPosition) => void;
type ErrorCb = (e: GeolocationPositionError) => void;

function makePos(accuracy: number, lat = 12.9, lng = 77.5): GeolocationPosition {
  return {
    coords: {
      latitude: lat, longitude: lng, accuracy,
      altitude: null, altitudeAccuracy: null, heading: null, speed: null,
    },
    timestamp: Date.now(),
  } as GeolocationPosition;
}

const realGeo = navigator.geolocation;
/** A window shorter than the 15 s photo cap (the pre-2026-12-10 default) — pinned where a test needs cap > window. */
const SHORT_WINDOW = 10_000;

describe('acquirePreciseFix', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(navigator, 'geolocation', { value: realGeo, configurable: true });
  });

  function installWatch(impl: (success: SuccessCb, error: ErrorCb) => number) {
    const clearWatch = vi.fn();
    const watchPosition = vi.fn((success: SuccessCb, error: ErrorCb) => impl(success, error));
    Object.defineProperty(navigator, 'geolocation', {
      value: { watchPosition, clearWatch, getCurrentPosition: vi.fn() },
      configurable: true,
    });
    return { watchPosition, clearWatch };
  }

  it('GA1: early-accepts the first fix at/under the target accuracy and clears the watch', async () => {
    const { clearWatch } = installWatch((success) => {
      // A good fix arrives immediately.
      success(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M - 10));
      return 42;
    });
    const fix = await acquirePreciseFix();
    expect(fix).not.toBeNull();
    expect(fix!.accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M - 10);
    expect(clearWatch).toHaveBeenCalledWith(42);
    expect(clearWatch).toHaveBeenCalledTimes(1);
  });

  it('GA2: keeps the best fix and resolves it at the time cap (no early-accept)', async () => {
    let cb: SuccessCb = () => {};
    const { clearWatch } = installWatch((success) => { cb = success; return 7; });
    const p = acquirePreciseFix();
    // Two imprecise fixes (both worse than the target) — the lower accuracy wins.
    cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M + 70)); // 120
    cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M + 30)); // 80 (best)
    // Nothing resolved yet (no early-accept). Advance to the cap.
    vi.advanceTimersByTime(GEO_ACQUIRE_MAX_MS);
    const fix = await p;
    expect(fix).not.toBeNull();
    expect(fix!.accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M + 30);
    expect(clearWatch).toHaveBeenCalledWith(7);
  });

  it('GA3: resolves null when geolocation is unsupported (never hangs)', async () => {
    Object.defineProperty(navigator, 'geolocation', { value: undefined, configurable: true });
    await expect(acquirePreciseFix()).resolves.toBeNull();
  });

  it('GA4: a geolocation error with no prior fix → null', async () => {
    installWatch((_success, error) => {
      error({ code: 1, message: 'denied' } as GeolocationPositionError);
      return 1;
    });
    await expect(acquirePreciseFix()).resolves.toBeNull();
  });

  it('GA5: PERMISSION_DENIED AFTER a fix → resolves the best fix seen at once', async () => {
    let success: SuccessCb = () => {};
    let error: ErrorCb = () => {};
    installWatch((s, e) => { success = s; error = e; return 9; });
    const p = acquirePreciseFix();
    success(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M + 40)); // imprecise, kept as best
    error({ code: 1, message: 'denied' } as GeolocationPositionError);
    const fix = await p;
    expect(fix).not.toBeNull();
    expect(fix!.accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M + 40);
  });

  it('GA5b: POSITION_UNAVAILABLE is transient — the wait continues to the cap', async () => {
    let success: SuccessCb = () => {};
    let error: ErrorCb = () => {};
    installWatch((s, e) => { success = s; error = e; return 10; });
    let res: unknown = 'pending';
    acquirePreciseFix().then((f) => { res = f; });
    success(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M + 40));
    error({ code: 2, message: 'position unavailable' } as GeolocationPositionError);
    await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_MAX_MS - 1);
    expect(res).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect((res as { accuracy: number }).accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M + 40);
  });

  it('GA7: the watch is started WITHOUT a browser timeout (our own cap enforces maxMs)', () => {
    const { watchPosition } = installWatch(() => 1);
    startPreciseWatch().stop();
    const opts = (watchPosition.mock.calls[0] as unknown[])[2] as PositionOptions;
    expect(opts.enableHighAccuracy).toBe(true);
    expect(opts.maximumAge).toBe(0);
    expect(opts).not.toHaveProperty('timeout');
  });

  it('GA6: reports a numeric lockMs on the resolved fix', async () => {
    let cb: SuccessCb = () => {};
    installWatch((success) => { cb = success; return 3; });
    const p = acquirePreciseFix();
    vi.advanceTimersByTime(1200);
    cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M - 5)); // good → early accept
    const fix = await p;
    expect(fix).not.toBeNull();
    expect(typeof fix!.lockMs).toBe('number');
    expect(fix!.lockMs).toBeGreaterThanOrEqual(0);
  });

  // ── Pre-warm (startPreciseWatch) ────────────────────────────────────────────────────
  describe('startPreciseWatch (pre-warm)', () => {
    it('PW1: a good fix already in hand → acquire() resolves immediately, lockMs from watch start', async () => {
      let cb: SuccessCb = () => {};
      const { clearWatch } = installWatch((success) => { cb = success; return 11; });
      const handle = startPreciseWatch();
      // Pre-warm phase: time passes, then a good fix lands BEFORE the rep captures.
      vi.advanceTimersByTime(900);
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M - 20));
      // Capture: a good fix is already in hand → immediate, no timer advance needed.
      const fix = await handle.acquire();
      expect(fix).not.toBeNull();
      expect(fix!.accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M - 20);
      expect(fix!.lockMs).toBe(900); // measured from WATCH start (the head start)
      handle.stop();
      expect(clearWatch).toHaveBeenCalledWith(11);
    });

    it('PW2: only imprecise fixes so far → acquire() waits for a later good fix (early-accept)', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 12; });
      const handle = startPreciseWatch();
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M + 60)); // imprecise during pre-warm
      const p = handle.acquire(); // no good fix yet → waits
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M - 5)); // good fix arrives → early-accept
      const fix = await p;
      expect(fix!.accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M - 5);
      handle.stop();
    });

    it('PW3: stop() clears the watch and resolves a pending acquire with the best seen', async () => {
      let cb: SuccessCb = () => {};
      const { clearWatch } = installWatch((success) => { cb = success; return 13; });
      const handle = startPreciseWatch();
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M + 30)); // imprecise best
      const p = handle.acquire(); // waits (no good fix)
      handle.stop(); // unmount → settle with best, clear watch
      const fix = await p;
      expect(fix!.accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M + 30);
      expect(clearWatch).toHaveBeenCalledWith(13);
    });

    it('PW4: a STALE precise fix is aged out — acquire() uses the RECENT fix after the rep moved', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 14; });
      const handle = startPreciseWatch();
      // A very precise fix at the pre-warm spot (e.g. 400 m away, before walking to the outlet).
      cb(makePos(10, 12.9, 77.5));
      // The rep lingers / moves past the freshness window, then a fresh (less precise) at-outlet fix lands.
      vi.advanceTimersByTime(GEO_ACQUIRE_FRESHNESS_MS + 1000);
      cb(makePos(40, 13.0, 77.6));
      const fix = await handle.acquire();
      // The stale precise fix (acc 10 @ the old spot) is NOT reused; the recent fix (acc 40 @ outlet) wins.
      expect(fix!.accuracy).toBe(40);
      expect(fix!.lat).toBe(13.0);
      expect(fix!.lng).toBe(77.6);
      handle.stop();
    });

    // ── Concurrent acquires SHARE one in-flight acquisition ─────────────────────────────
    it('SH1: two overlapping acquires (two photos seconds apart) both get the SAME good fix', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 21; });
      const handle = startPreciseWatch();
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M + 60)); // imprecise only
      const settled: string[] = [];
      const p1 = handle.acquire().then((f) => { settled.push('p1'); return f; });
      vi.advanceTimersByTime(1500);
      const p2 = handle.acquire().then((f) => { settled.push('p2'); return f; });
      await Promise.resolve();
      await Promise.resolve();
      // The second call did NOT settle the first early.
      expect(settled).toEqual([]);
      vi.advanceTimersByTime(1000);
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M - 15)); // good fix (same spot — agrees) → early-accept
      const [f1, f2] = await Promise.all([p1, p2]);
      expect(f1).not.toBeNull();
      expect(f1!.accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M - 15);
      expect(f2).toBe(f1); // the very same fix object
      expect(settled.sort()).toEqual(['p1', 'p2']);
      handle.stop();
    });

    it('SH2: photo + submit-time fix — the submit acquire joins and waits ≤ the photo\'s remaining time', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 22; });
      const handle = startPreciseWatch();
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M + 30)); // imprecise best (80 m)
      let photo: unknown = 'pending';
      let submit: unknown = 'pending';
      handle.acquire().then((f) => { photo = f; });
      vi.advanceTimersByTime(3000);
      handle.acquire().then((f) => { submit = f; }); // submit tapped 3 s into the photo's wait
      // At the photo's cap (2 s more, NOT 5 s more) both resolve with the same best fix.
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_MAX_MS - 3000 - 1);
      expect(photo).toBe('pending');
      expect(submit).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      expect(photo).not.toBe('pending');
      expect((photo as { accuracy: number }).accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M + 30);
      expect(submit).toBe(photo);
      handle.stop();
    });

    it('SH3: an acquire AFTER the shared one settled starts a FRESH acquisition with a full cap', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 23; });
      const handle = startPreciseWatch();
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M + 30));
      const p1 = handle.acquire();
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_MAX_MS); // first settles at its cap
      expect((await p1)!.accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M + 30);
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M + 20)); // fresher, better, still imprecise
      let third: unknown = 'pending';
      const p3 = handle.acquire();
      expect(p3).not.toBe(p1);
      p3.then((f) => { third = f; });
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_MAX_MS - 1);
      expect(third).toBe('pending'); // a full fresh 5 s window, not the old one
      await vi.advanceTimersByTimeAsync(1);
      expect((third as { accuracy: number }).accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M + 20);
      handle.stop();
    });

    it('SH4: the cap is still GEO_ACQUIRE_MAX_MS (5 s) per acquisition', async () => {
      expect(GEO_ACQUIRE_MAX_MS).toBe(5000);
      installWatch(() => 24); // no fixes at all
      const handle = startPreciseWatch();
      let res: unknown = 'pending';
      handle.acquire().then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(4999);
      expect(res).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      expect(res).toBeNull();
      handle.stop();
    });

    it('SH5: stop() while two callers share an acquisition resolves BOTH with the best seen', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 25; });
      const handle = startPreciseWatch();
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M + 10));
      const p1 = handle.acquire();
      const p2 = handle.acquire();
      handle.stop();
      const [f1, f2] = await Promise.all([p1, p2]);
      expect(f1!.accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M + 10);
      expect(f2).toBe(f1);
    });

    // ── Per-call cap: the visibility PHOTO waits GEO_ACQUIRE_PHOTO_MAX_MS (15 s) ─────────
    it('PH1: photo cap — an imprecise fix arriving at ~12 s is NOT discarded (own timestamp) and is returned at the 15 s cap', async () => {
      expect(GEO_ACQUIRE_PHOTO_MAX_MS).toBe(15000);
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 51; });
      const handle = startPreciseWatch();
      let res: unknown = 'pending';
      handle.acquire({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS }).then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_MAX_MS); // past the old 5 s cap → still waiting
      expect(res).toBe('pending');
      await vi.advanceTimersByTimeAsync(12000 - GEO_ACQUIRE_MAX_MS);
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M + 40, 13.3, 77.9)); // first (imprecise) lock at t=12 s
      await vi.advanceTimersByTimeAsync(2999);
      expect(res).toBe('pending');
      await vi.advanceTimersByTimeAsync(1); // t=15 s → cap
      expect((res as { accuracy: number; lat: number; lockMs: number }).accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M + 40);
      expect((res as { lat: number }).lat).toBe(13.3);
      expect((res as { lockMs: number }).lockMs).toBe(12000);
      handle.stop();
    });

    it('PH2: photo cap — a GOOD fix at ~12 s early-accepts at once', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 52; });
      const handle = startPreciseWatch();
      let res: unknown = 'pending';
      handle.acquire({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS }).then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(12000);
      expect(res).toBe('pending');
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M - 10));
      await vi.advanceTimersByTimeAsync(0);
      expect((res as { accuracy: number }).accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M - 10);
      handle.stop();
    });

    it('PH3: photo cap — no fix at all → null exactly at 15 s (never hangs)', async () => {
      installWatch(() => 53);
      let res: unknown = 'pending';
      acquirePreciseFix({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS }).then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_PHOTO_MAX_MS - 1);
      expect(res).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      expect(res).toBeNull();
    });

    it('PH4: mixed caps share the watch — a 5 s submit fix keeps its own cap while a 15 s photo is waiting; a good fix settles both', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 54; });
      const handle = startPreciseWatch();
      let photo: unknown = 'pending';
      let submit: unknown = 'pending';
      let photo2: unknown = 'pending';
      const pPhoto = handle.acquire({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS });
      pPhoto.then((f) => { photo = f; });
      await vi.advanceTimersByTimeAsync(1000);
      const pPhoto2 = handle.acquire({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS }); // a 2nd photo JOINS (same promise)
      expect(pPhoto2).toBe(pPhoto);
      pPhoto2.then((f) => { photo2 = f; });
      handle.acquire().then((f) => { submit = f; }); // default 5 s cap, own deadline
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_MAX_MS);
      expect(submit).toBeNull(); // its own 5 s cap, not bent to 15 s
      expect(photo).toBe('pending'); // the photo keeps waiting
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M - 5)); // t=6 s good fix
      await vi.advanceTimersByTimeAsync(0);
      expect((photo as { accuracy: number }).accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M - 5);
      expect(photo2).toBe(photo);
      handle.stop();
    });

    // ── A longer wait never returns LESS than a shorter one (audit 2026-12-05) ──────────
    it('LW1: single weak (90 m) reading at 2 s, nothing after, 15 s cap → returns it (not aged out to null)', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 61; });
      const handle = startPreciseWatch();
      let res: unknown = 'pending';
      handle.acquire({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS }).then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(2000);
      cb(makePos(90));
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_PHOTO_MAX_MS - 2000 - 1);
      expect(res).toBe('pending');
      await vi.advanceTimersByTimeAsync(1); // t=15 s: the reading is 13 s old, but taken DURING this wait
      expect(res).not.toBeNull();
      expect((res as { accuracy: number }).accuracy).toBe(90);
      expect((res as { lockMs: number }).lockMs).toBe(2000);
      handle.stop();
    });

    it('LW2: the same reading with the default 5 s cap → still returned (unchanged)', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 62; });
      const handle = startPreciseWatch();
      let res: unknown = 'pending';
      handle.acquire().then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(2000);
      cb(makePos(90));
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_MAX_MS - 2000);
      expect((res as { accuracy: number }).accuracy).toBe(90);
      expect((res as { lockMs: number }).lockMs).toBe(2000);
      handle.stop();
    });

    // LW3–LW5 pin a 10 s window (SHORT_WINDOW) — shorter than the 15 s photo cap — so the cap fallback
    // (capResult steps 2–3) stays exercised; with the 20 s default the photo cap fits inside the window.
    it('LW3: a pre-warm reading taken BEFORE the waiter started and older than the window at the cap → still null (stale protection kept)', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 63; });
      const handle = startPreciseWatch({ freshnessMs: SHORT_WINDOW });
      cb(makePos(90, 12.9, 77.5)); // t=0: pre-warm reading (e.g. before walking to the outlet)
      await vi.advanceTimersByTimeAsync(1000);
      let res: unknown = 'pending';
      handle.acquire({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS }).then((f) => { res = f; }); // waiter starts t=1 s
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_PHOTO_MAX_MS); // t=16 s: reading 16 s old, pre-wait
      expect(res).toBeNull();
      handle.stop();
    });

    it('LW4: best reading never replaced (later ones slightly worse) then ages out before the cap → still returned', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 64; });
      const handle = startPreciseWatch({ freshnessMs: SHORT_WINDOW });
      let res: unknown = 'pending';
      handle.acquire({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS }).then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(1000);
      cb(makePos(80, 13.1, 77.1)); // t=1 s best
      await vi.advanceTimersByTimeAsync(2000);
      cb(makePos(90, 13.2, 77.2)); // t=3 s slightly worse → best not replaced
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_PHOTO_MAX_MS - 3000); // t=15 s: both >10 s old
      expect((res as { accuracy: number }).accuracy).toBe(80);
      expect((res as { lat: number }).lat).toBe(13.1);
      handle.stop();
    });

    it('LW5: best ages out but a NEWER, less accurate reading is still fresh at the cap → the newer one wins (recency kept)', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 65; });
      const handle = startPreciseWatch({ freshnessMs: SHORT_WINDOW });
      let res: unknown = 'pending';
      handle.acquire({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS }).then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(1000);
      cb(makePos(80, 13.1, 77.1)); // t=1 s best
      await vi.advanceTimersByTimeAsync(7000);
      cb(makePos(90, 13.3, 77.3)); // t=8 s, not replacing best (80 still fresh)
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_PHOTO_MAX_MS - 8000); // t=15 s: 80 m is 14 s old, 90 m is 7 s old
      expect((res as { accuracy: number }).accuracy).toBe(90);
      expect((res as { lat: number }).lat).toBe(13.3);
      handle.stop();
    });

    // ── Transient errors (cold indoor start) vs PERMISSION_DENIED ───────────────────────
    it('TO1: TIMEOUT mid-acquire does not settle joiners; the later position reaches BOTH; a later call gets a fix', async () => {
      let cb: SuccessCb = () => {};
      let err: ErrorCb = () => {};
      installWatch((s, e) => { cb = s; err = e; return 31; });
      const handle = startPreciseWatch();
      let r1: unknown = 'pending';
      let r2: unknown = 'pending';
      handle.acquire().then((f) => { r1 = f; }); // photo 1 at t=0, no fix yet (cold indoor)
      await vi.advanceTimersByTimeAsync(1000);
      handle.acquire().then((f) => { r2 = f; }); // photo 2 at t=1 s joins
      await vi.advanceTimersByTimeAsync(1500);
      err({ code: 3, message: 'Timeout expired' } as GeolocationPositionError); // t=2.5 s
      await vi.advanceTimersByTimeAsync(0);
      expect(r1).toBe('pending');
      expect(r2).toBe('pending');
      await vi.advanceTimersByTimeAsync(1300);
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M - 20, 13.2, 77.8)); // GPS locks at t=3.8 s
      await vi.advanceTimersByTimeAsync(0);
      expect((r1 as { accuracy: number }).accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M - 20);
      expect(r2).toBe(r1);
      expect((r1 as { lockMs: number }).lockMs).toBe(3800);
      // A later call (submit at t=6 s) is NOT latched to null by the earlier TIMEOUT.
      await vi.advanceTimersByTimeAsync(2200);
      const later = await handle.acquire();
      expect(later).not.toBeNull();
      expect(later!.lat).toBe(13.2);
      handle.stop();
    });

    it('TO2: a TIMEOUT before any acquire does not make the next acquire return null instantly', async () => {
      let cb: SuccessCb = () => {};
      let err: ErrorCb = () => {};
      installWatch((s, e) => { cb = s; err = e; return 32; });
      const handle = startPreciseWatch();
      await vi.advanceTimersByTimeAsync(5000);
      err({ code: 3, message: 'Timeout expired' } as GeolocationPositionError); // cold start
      let res: unknown = 'pending';
      handle.acquire().then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(2000);
      expect(res).toBe('pending'); // still waiting, not latched
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M - 10));
      await vi.advanceTimersByTimeAsync(0);
      expect((res as { accuracy: number }).accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M - 10);
      handle.stop();
    });

    it('DN1: PERMISSION_DENIED settles every sharing caller at once and latches until a position arrives', async () => {
      let cb: SuccessCb = () => {};
      let err: ErrorCb = () => {};
      installWatch((s, e) => { cb = s; err = e; return 33; });
      const handle = startPreciseWatch();
      const p1 = handle.acquire();
      const p2 = handle.acquire();
      await vi.advanceTimersByTimeAsync(500);
      err({ code: 1, message: 'denied' } as GeolocationPositionError);
      expect(await p1).toBeNull();
      expect(await p2).toBeNull();
      await expect(handle.acquire()).resolves.toBeNull(); // latched → instant null, no 5 s wait
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M - 5)); // permission granted later → latch cleared
      expect((await handle.acquire())!.accuracy).toBe(GEO_ACQUIRE_TARGET_ACCURACY_M - 5);
      handle.stop();
    });

    // ── Never hand out a stale reading ──────────────────────────────────────────────────
    it('ST1: rep moved (no reading for longer than the freshness window) → a new acquire does NOT return the old shop\'s fix', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 41; });
      const handle = startPreciseWatch();
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M + 30, 12.9, 77.5)); // old shop, imprecise
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_FRESHNESS_MS + 1000); // walks; no new readings
      let res: unknown = 'pending';
      handle.acquire().then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_MAX_MS);
      expect(res).toBeNull(); // cap path → null, not the old shop
      expect(handle.getBest()).toBeNull();
      handle.stop();
    });

    it('ST2: a reading that ages out DURING the wait is not returned by the cap or stop()', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 42; });
      const handle = startPreciseWatch();
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M + 30));
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_FRESHNESS_MS - 1000); // 1 s inside the window
      const p = handle.acquire();
      await vi.advanceTimersByTimeAsync(2000); // now 1 s past the window
      handle.stop();
      expect(await p).toBeNull();
      await expect(handle.acquire()).resolves.toBeNull(); // stopped path also fresh-checked
    });

    it('ST3: a cached reading whose own timestamp is older than the window is ignored', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 43; });
      const handle = startPreciseWatch();
      const old = makePos(5);
      (old as { timestamp: number }).timestamp = Date.now() - GEO_ACQUIRE_FRESHNESS_MS - 5000;
      cb(old);
      expect(handle.getBest()).toBeNull();
      handle.stop();
    });

    // ── The 20 s freshness window (owner 2026-12-10; was 10 s) ──────────────────────────
    it('FR1: the default window is 20 s', () => {
      expect(GEO_ACQUIRE_FRESHNESS_MS).toBe(20_000);
    });

    it('FR2: a reading whose own timestamp is 15 s old is ACCEPTED (getBest + instant early-accept)', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 71; });
      const handle = startPreciseWatch();
      const pos = makePos(GEO_ACQUIRE_TARGET_ACCURACY_M - 10, 13.4, 77.4);
      (pos as { timestamp: number }).timestamp = Date.now() - 15_000;
      cb(pos);
      expect(handle.getBest()).not.toBeNull();
      expect(handle.getBest()!.lat).toBe(13.4);
      await expect(handle.acquire()).resolves.toMatchObject({ lat: 13.4 });
      handle.stop();
    });

    it('FR3: a reading whose own timestamp is 25 s old is REJECTED (ignored outright → null at the cap)', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 72; });
      const handle = startPreciseWatch();
      const pos = makePos(GEO_ACQUIRE_TARGET_ACCURACY_M - 10);
      (pos as { timestamp: number }).timestamp = Date.now() - 25_000;
      cb(pos);
      expect(handle.getBest()).toBeNull();
      let res: unknown = 'pending';
      handle.acquire().then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_MAX_MS);
      expect(res).toBeNull();
      handle.stop();
    });

    it('FR4: a fresh reading ages — still served 15 s later, gone 25 s later', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 73; });
      const handle = startPreciseWatch();
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M + 30, 13.5, 77.5)); // imprecise, taken now
      await vi.advanceTimersByTimeAsync(15_000);
      expect(handle.getBest()!.lat).toBe(13.5); // 15 s old → still fresh
      // A 5 s acquire started now: the reading is ≤ 20 s old at its cap → returned.
      let res: unknown = 'pending';
      handle.acquire().then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_MAX_MS);
      expect((res as { lat: number }).lat).toBe(13.5);
      await vi.advanceTimersByTimeAsync(5_000); // now 25 s old
      expect(handle.getBest()).toBeNull();
      handle.stop();
    });

    // ── Recency-aware choice inside the 20 s window (audit 2026-12-10) ──────────────────
    // ~150 m apart at lat 12.9: 0.00135° of latitude ≈ 150 m.
    const A = { lat: 12.9, lng: 77.5 };
    const B = { lat: 12.90135, lng: 77.5 };

    it('RC1: precise 8 m at shop A, then 15 s later a 60 m reading 150 m away at B → acquire returns B (A never wins)', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 81; });
      const handle = startPreciseWatch();
      cb(makePos(8, A.lat, A.lng)); // t=0 at shop A
      await vi.advanceTimersByTimeAsync(15_000);
      cb(makePos(60, B.lat, B.lng)); // t=15 s at shop B; A is 15 s old (inside 20 s, outside 10 s)
      expect(handle.getBest()!.lat).toBe(B.lat);
      let res: unknown = 'pending';
      handle.acquire({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS }).then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(0);
      expect(res).toBe('pending'); // the 8 m A reading does NOT early-accept — a newer reading exists
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_PHOTO_MAX_MS);
      expect((res as { lat: number; accuracy: number }).lat).toBe(B.lat);
      expect((res as { accuracy: number }).accuracy).toBe(60);
      handle.stop();
    });

    it('RC2: same-spot readings — after the precise one passes 10 s old, a newer vaguer one is used', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 82; });
      const handle = startPreciseWatch();
      cb(makePos(8, A.lat, A.lng)); // t=0
      await vi.advanceTimersByTimeAsync(3_000);
      cb(makePos(30, A.lat, A.lng + 0.00005)); // t=3 s, ~5 m away (same spot), less accurate
      expect(handle.getBest()!.accuracy).toBe(8); // both ≤ 10 s old → accuracy wins
      await vi.advanceTimersByTimeAsync(8_000); // t=11 s: 8 m reading is 11 s old, 30 m is 8 s old
      expect(handle.getBest()!.accuracy).toBe(30); // the newer reading wins
      handle.stop();
    });

    it('RC3: rep moved within 10 s — one reading at A, one at B (no cluster on either side) → B wins and early-accepts; the precise A reading is NOT preferred', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 83; });
      const handle = startPreciseWatch();
      cb(makePos(8, A.lat, A.lng)); // t=0 at A (a single, unconfirmed reading)
      await vi.advanceTimersByTimeAsync(5_000);
      cb(makePos(40, B.lat, B.lng)); // t=5 s at B: 150 m > 8 + 40 → disagrees; A is not a confirmed cluster
      expect(handle.getBest()!.lat).toBe(B.lat); // the newest wins
      expect(handle.getBest()!.accuracy).toBe(40);
      const fix = await handle.acquire({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS }); // early-accept: no timer advance
      expect(fix!.lat).toBe(B.lat);
      expect(fix!.accuracy).toBe(40);
      handle.stop();
    });

    it('SP1: sparse alternating scatter (a reading every 6 s, 40 m apart, 15 m accuracy) → the NEWEST wins and early-accepts every time', async () => {
      // 0.00036° of latitude ≈ 40 m > 15 + 15 → consecutive readings disagree; each is the only other
      // reading ≤ 10 s old, so no cluster is ever confirmed.
      const A2 = { lat: A.lat + 0.00036, lng: A.lng };
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 86; });
      const handle = startPreciseWatch();
      const spots = [A, A2, A, A2];
      for (let i = 0; i < spots.length; i++) {
        if (i > 0) await vi.advanceTimersByTimeAsync(6_000);
        cb(makePos(15, spots[i].lat, spots[i].lng));
        expect(handle.getBest()!.lat).toBe(spots[i].lat);
        expect(handle.getBest()!.accuracy).toBe(15);
        // The acquire early-accepts the NEWEST at once (never waits the 15 s cap, never the older one).
        let res: unknown = 'pending';
        handle.acquire({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS }).then((f) => { res = f; });
        await vi.advanceTimersByTimeAsync(0);
        expect((res as { lat: number }).lat).toBe(spots[i].lat);
      }
      handle.stop();
    });

    it('RC4: sparse indoors — a single 15 s old reading with nothing newer is still used (early-accept)', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 84; });
      const handle = startPreciseWatch();
      cb(makePos(GEO_ACQUIRE_TARGET_ACCURACY_M - 20, A.lat, A.lng)); // t=0
      await vi.advanceTimersByTimeAsync(15_000); // nothing newer arrives
      expect(handle.getBest()!.lat).toBe(A.lat);
      await expect(handle.acquire({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS })).resolves.toMatchObject({ lat: A.lat });
      handle.stop();
    });

    it('RC5: an out-of-order cached reading older than the current newest never displaces it once > 10 s old', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 85; });
      const handle = startPreciseWatch();
      cb(makePos(60, B.lat, B.lng)); // t=0 newest at B
      const cached = makePos(5, A.lat, A.lng);
      (cached as { timestamp: number }).timestamp = Date.now() - 12_000; // precise, 12 s old, at A
      cb(cached);
      expect(handle.getBest()!.lat).toBe(B.lat);
      handle.stop();
    });

    // ── Outlier resistance + agreement-radius cap + malformed readings (re-audit 2026-12-10) ─────
    // ~250 m apart at lat 12.9: 0.00225° of latitude ≈ 250 m.
    const C = { lat: 12.90225, lng: 77.5 };

    it('OC1: 15 m cluster at A, then ONE 20 m reading 250 m away → cluster pick, no early-accept; the jump wins only once the cluster ages past 10 s', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 91; });
      const handle = startPreciseWatch();
      cb(makePos(15, A.lat, A.lng)); // t=0
      await vi.advanceTimersByTimeAsync(2_000);
      cb(makePos(15, A.lat, A.lng + 0.00003)); // t=2 s, ~3 m away → cluster
      await vi.advanceTimersByTimeAsync(2_000);
      cb(makePos(20, C.lat, C.lng)); // t=4 s: 250 m > 15 + 20 → disagrees with the whole cluster
      expect(handle.getBest()!.lat).toBe(A.lat);
      let res: unknown = 'pending';
      handle.acquire().then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(0);
      expect(res).toBe('pending'); // neither the 15 m cluster nor the 20 m jump early-accepts
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_MAX_MS - 1);
      expect(res).toBe('pending');
      await vi.advanceTimersByTimeAsync(1); // t=9 s cap: cluster still ≤ 10 s old
      expect((res as { lat: number; accuracy: number }).lat).toBe(A.lat);
      expect((res as { accuracy: number }).accuracy).toBe(15);
      await vi.advanceTimersByTimeAsync(3_500); // t=12.5 s: cluster 12.5 s / 10.5 s old → newest wins
      expect(handle.getBest()!.lat).toBe(C.lat);
      handle.stop();
    });

    it('L1: at the cap on an unconfirmed-jump pick, a reading taken DURING this wait with accuracy no worse than the cluster pick wins', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 98; });
      const handle = startPreciseWatch();
      cb(makePos(60, A.lat, A.lng)); // t=0 (too vague to early-accept)
      await vi.advanceTimersByTimeAsync(2_000);
      cb(makePos(60, A.lat, A.lng + 0.00003)); // t=2 s → confirmed 60 m cluster at A
      await vi.advanceTimersByTimeAsync(1_000);
      let res: unknown = 'pending';
      handle.acquire().then((f) => { res = f; }); // t=3 s: 5 s acquire starts
      await vi.advanceTimersByTimeAsync(1_000);
      cb(makePos(60, C.lat, C.lng)); // t=4 s DURING the wait: 250 m away → unconfirmed jump
      expect(handle.getBest()!.lat).toBe(A.lat); // getBest still keeps the cluster pick
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_MAX_MS - 1_000); // t=8 s cap: cluster still ≤ 10 s old
      expect((res as { lat: number }).lat).toBe(C.lat);
      expect((res as { accuracy: number }).accuracy).toBe(60);
      handle.stop();
    });

    it('L1b: same, but the in-wait jump is LESS accurate than the cluster pick → the cluster pick is kept at the cap', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 99; });
      const handle = startPreciseWatch();
      cb(makePos(60, A.lat, A.lng)); // t=0
      await vi.advanceTimersByTimeAsync(2_000);
      cb(makePos(60, A.lat, A.lng + 0.00003)); // t=2 s → confirmed cluster
      await vi.advanceTimersByTimeAsync(1_000);
      let res: unknown = 'pending';
      handle.acquire().then((f) => { res = f; }); // t=3 s
      await vi.advanceTimersByTimeAsync(1_000);
      cb(makePos(80, C.lat, C.lng)); // t=4 s jump, worse accuracy
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_MAX_MS - 1_000); // t=8 s cap
      expect((res as { lat: number }).lat).toBe(A.lat);
      expect((res as { accuracy: number }).accuracy).toBe(60);
      handle.stop();
    });

    it('OC2: corroborated move — two agreeing readings at the new spot → the new spot wins (and early-accepts)', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 92; });
      const handle = startPreciseWatch();
      cb(makePos(15, A.lat, A.lng)); // t=0
      await vi.advanceTimersByTimeAsync(2_000);
      cb(makePos(15, A.lat, A.lng)); // t=2 s
      await vi.advanceTimersByTimeAsync(2_000);
      cb(makePos(20, C.lat, C.lng)); // t=4 s jump (uncorroborated)
      let res: unknown = 'pending';
      handle.acquire().then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(res).toBe('pending');
      cb(makePos(20, C.lat, C.lng + 0.00003)); // t=5 s, ~3 m from the jump → corroborated
      await vi.advanceTimersByTimeAsync(0);
      expect((res as { lat: number }).lat).toBe(C.lat);
      expect((res as { accuracy: number }).accuracy).toBe(20);
      expect(handle.getBest()!.lat).toBe(C.lat);
      handle.stop();
    });

    it('OC3: an OLDER precise reading that agrees with a NEWER vague one → the precise one early-accepts at once', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 93; });
      const handle = startPreciseWatch();
      cb(makePos(10, A.lat, A.lng)); // t=0 precise
      await vi.advanceTimersByTimeAsync(3_000);
      cb(makePos(120, A.lat + 0.00027, A.lng)); // t=3 s, ~30 m away, vague (30 ≤ 10 + 100) → agrees
      const fix = await handle.acquire({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS }); // no timer advance needed
      expect(fix!.accuracy).toBe(10);
      expect(fix!.lat).toBe(A.lat);
      handle.stop();
    });

    it('OC4: a cached out-of-order reading < 10 s old that agrees with the newest wins (and early-accepts)', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 94; });
      const handle = startPreciseWatch();
      let res: unknown = 'pending';
      handle.acquire().then((f) => { res = f; });
      cb(makePos(60, B.lat, B.lng)); // t=0 newest, too vague to accept
      await vi.advanceTimersByTimeAsync(0);
      expect(res).toBe('pending');
      const cached = makePos(5, B.lat + 0.00009, B.lng); // ~10 m from the newest, precise
      (cached as { timestamp: number }).timestamp = Date.now() - 5_000; // delivered late, taken 5 s ago
      cb(cached);
      await vi.advanceTimersByTimeAsync(0);
      expect((res as { accuracy: number }).accuracy).toBe(5);
      expect(handle.getBest()!.accuracy).toBe(5);
      handle.stop();
    });

    it('NF1: readings with NaN / Infinity accuracy or coordinates are ignored outright', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 95; });
      const handle = startPreciseWatch();
      cb(makePos(NaN, A.lat, A.lng));
      cb(makePos(10, NaN, A.lng));
      cb(makePos(10, A.lat, Infinity));
      cb(makePos(Infinity, A.lat, A.lng));
      expect(handle.getBest()).toBeNull();
      cb(makePos(30, A.lat, A.lng)); // a valid reading
      cb(makePos(NaN, C.lat, C.lng)); // a later malformed one does not displace / poison it
      expect(handle.getBest()!.accuracy).toBe(30);
      let res: unknown = 'pending';
      handle.acquire().then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_MAX_MS);
      expect((res as { accuracy: number }).accuracy).toBe(30);
      handle.stop();
    });

    it('VG1: a 1,500 m cell fix 250 m away does NOT "agree" with a stale precise fix (radius capped at 100 m) — no early-accept, and the precise fix is dropped once > 10 s old', async () => {
      expect(GEO_AGREEMENT_RADIUS_CAP_M).toBe(100);
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 96; });
      const handle = startPreciseWatch();
      cb(makePos(8, A.lat, A.lng)); // t=0 precise at A
      await vi.advanceTimersByTimeAsync(5_000);
      cb(makePos(1500, C.lat, C.lng)); // t=5 s: uncapped 250 ≤ 8 + 1500 would "agree" → A would early-accept
      let res: unknown = 'pending';
      handle.acquire({ maxMs: GEO_ACQUIRE_PHOTO_MAX_MS }).then((f) => { res = f; });
      await vi.advanceTimersByTimeAsync(0);
      expect(res).toBe('pending'); // capped: 250 > 8 + 100 → disagrees; the newest (1,500 m) is too vague to early-accept
      await vi.advanceTimersByTimeAsync(6_000); // t=11 s: the precise A fix is 11 s old
      expect(handle.getBest()!.accuracy).toBe(1500); // newest wins, A never wins beyond the 10 s window
      await vi.advanceTimersByTimeAsync(GEO_ACQUIRE_PHOTO_MAX_MS);
      expect((res as { accuracy: number }).accuracy).toBe(1500);
      expect((res as { lat: number }).lat).toBe(C.lat);
      handle.stop();
    });

    it('VG2: a 1,500 m fix NEAR the precise one (50 m) still agrees → the precise fix early-accepts', async () => {
      let cb: SuccessCb = () => {};
      installWatch((success) => { cb = success; return 97; });
      const handle = startPreciseWatch();
      cb(makePos(8, A.lat, A.lng)); // t=0
      await vi.advanceTimersByTimeAsync(2_000);
      cb(makePos(1500, A.lat + 0.00045, A.lng)); // t=2 s, ~50 m away (≤ 8 + 100)
      const fix = await handle.acquire();
      expect(fix!.accuracy).toBe(8);
      handle.stop();
    });
  });
});
