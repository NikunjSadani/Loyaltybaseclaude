/**
 * geo-acquire.ts — timed high-accuracy GPS acquisition for the capture FEs, with PRE-WARMING.
 *
 * `startPreciseWatch()` begins a high-accuracy `watchPosition` EARLY (e.g. when the rep reaches
 * the board-photo step / when the capture sheet opens) and keeps the BEST (lowest-`accuracy`)
 * fix updating in the background. At capture time the caller awaits `handle.acquire()`:
 *   • if a fix at or under `GEO_ACQUIRE_TARGET_ACCURACY_M` is ALREADY in hand → use it at once;
 *   • otherwise wait up to `GEO_ACQUIRE_MAX_MS` MORE (or the caller's `acquire({ maxMs })` — the visibility
 *     photo uses `GEO_ACQUIRE_PHOTO_MAX_MS`) for a good one, then the best-so-far (null if none).
 * `lockMs` on the returned fix is measured from the WATCH START (the pre-warm start), so it
 * reflects true time-to-lock including the head start (it uses the reading's own timestamp).
 * No path ever returns a reading older than `GEO_ACQUIRE_FRESHNESS_MS` — null instead. Only
 * PERMISSION_DENIED ends a wait early; TIMEOUT / POSITION_UNAVAILABLE are transient (the cap decides). `handle.stop()` clears the watch (call on
 * unmount / after use) — idempotent, no leaks, no hanging.
 *
 * `acquirePreciseFix()` is the one-shot convenience for call sites that do NOT pre-warm: it
 * starts a watch, acquires, and stops — identical timing semantics, no head start.
 *
 * GATING: used ONLY on geo-fence tenants (`features.outletMasterGeo`). Non-gated tenants
 * (Deoleo) keep their exact existing single `getCurrentPosition` call → byte-identical capture.
 *
 * `GEO_ACQUIRE_MAX_MS` and `GEO_ACQUIRE_TARGET_ACCURACY_M` mirror the backend
 * `api/src/visibility/geo-fence.helper.ts` constants of the same name (documentation only — the
 * backend never reads them; the FE cannot import from the api package). Keep them in sync if tuned.
 * `GEO_ACQUIRE_FRESHNESS_MS` and `GEO_ACQUIRE_PHOTO_MAX_MS` are FE-ONLY: the backend's own fix-age
 * rule is the much wider ≤ 60 min / ≤ 10 min-future `capturedAt` window
 * (`api/src/visibility/visibility-location.helper.ts`), so a 20 s FE window never conflicts with it.
 */

/** Hard cap (ms) on how long an `acquire()` waits for a fix before resolving with the best seen. */
export const GEO_ACQUIRE_MAX_MS = 5000;
/**
 * Longer per-call cap (ms) for the VISIBILITY PHOTO's shutter-time fix (owner 2026-12-05): indoors a
 * cold GPS often needs >5 s, and on a `requireLocation` tenant a photo with no fix is not kept — so
 * the photo waits up to 15 s. Early-accept (≤ target accuracy) still ends the wait at once, so a rep
 * with good signal is unaffected. Passed per call (`acquire({ maxMs })`); every other caller keeps
 * GEO_ACQUIRE_MAX_MS. FE-only (the backend has no photo-wait concept).
 */
export const GEO_ACQUIRE_PHOTO_MAX_MS = 15000;
/** Early-accept accuracy (metres): the first fix at or under this ends the wait immediately. */
export const GEO_ACQUIRE_TARGET_ACCURACY_M = 50;
/**
 * Freshness window (ms) for a pre-warmed best fix. A "best" (lowest-accuracy) fix older than this
 * is AGED OUT, so a rep who moved after pre-warm started (e.g. got a precise fix 400 m away at an
 * earlier step, then walked to the outlet) is scored on a RECENT fix — not the stale precise one,
 * which would wrongly compute a large distance and FALSE-BLOCK a rep standing at the outlet.
 * 20 s (owner 2026-12-10, was 10 s): indoors reps' phones deliver readings only intermittently, so a
 * 10 s window discarded too many valid at-the-outlet readings. 20 s matches the live Kwality app;
 * walking pace (~1.4 m/s) moves a rep ≤ ~28 m in 20 s — well inside the 200 m fence. Gated tenants only.
 */
export const GEO_ACQUIRE_FRESHNESS_MS = 20000;

export interface PreciseFix {
  lat: number;
  lng: number;
  /** Reported accuracy of this fix, in metres (rounded). */
  accuracy: number;
  /** Milliseconds from the WATCH START to when this fix arrived (lock time). */
  lockMs: number;
}

export interface AcquirePreciseFixOptions {
  /** Override the per-acquire hard cap (ms). Defaults to GEO_ACQUIRE_MAX_MS. */
  maxMs?: number;
  /** Override the early-accept accuracy (metres). Defaults to GEO_ACQUIRE_TARGET_ACCURACY_M. */
  targetAccuracyM?: number;
  /** Override the best-fix freshness window (ms). Defaults to GEO_ACQUIRE_FRESHNESS_MS. */
  freshnessMs?: number;
}

/** A live background GPS watch that keeps the best fix and can be awaited + stopped. */
export interface PreciseWatchHandle {
  /** The best (lowest-accuracy) fix within the freshness window, or null (never a stale reading). */
  getBest(): PreciseFix | null;
  /**
   * Resolve a fix to USE now (never rejects):
   *   • a fix ≤ targetAccuracyM already in hand → that fix immediately;
   *   • else wait up to maxMs MORE for a good fix, then the best-so-far (or null).
   * Concurrent calls with the SAME cap SHARE the one in-flight acquisition (same promise → same
   * fix); a call after it settles starts a fresh one. A call with a DIFFERENT cap (`maxMs` override,
   * e.g. a 15 s photo while a 5 s submit fix is pending) gets its own deadline on the SAME watch —
   * an early-accept / permission-denied / stop() still settles every caller together.
   */
  acquire(opts?: { maxMs?: number }): Promise<PreciseFix | null>;
  /** Stop + clear the watch (idempotent). Resolves any pending acquire with the best seen. */
  stop(): void;
}

/**
 * Begin a high-accuracy background watch. Keeps the best fix; `acquire()` consumes it with the
 * early-accept / timed-wait semantics above. Never throws.
 */
export function startPreciseWatch(opts: AcquirePreciseFixOptions = {}): PreciseWatchHandle {
  const maxMs = opts.maxMs ?? GEO_ACQUIRE_MAX_MS;
  const targetAccuracyM = opts.targetAccuracyM ?? GEO_ACQUIRE_TARGET_ACCURACY_M;
  const freshnessMs = opts.freshnessMs ?? GEO_ACQUIRE_FRESHNESS_MS;

  const start = Date.now();
  let best: PreciseFix | null = null;
  let bestAt = 0; // wall-clock (ms) when the `best` reading was TAKEN — drives the freshness window.
  let watchId: number | null = null;
  let stopped = false;
  // Only PERMISSION_DENIED (code 1) — or a watch that could not start at all — latches. TIMEOUT (3)
  // and POSITION_UNAVAILABLE (2) are TRANSIENT on a cold/indoor start while the watch keeps running:
  // they never settle a waiter and never latch; our own maxMs timer decides. A later position clears
  // the latch (permission was granted after all).
  let denied = false;
  let watchFailed = false;
  // At most ONE in-flight acquisition, SHARED by every concurrent caller. Two photos seconds apart,
  // a photo + the submit-time fix, or a photo + a manual "Capture location" all JOIN the same
  // pending promise and receive the same best fix (same outlet, same few seconds → one fix is
  // valid for all). No caller ever settles/cancels another early, and a joiner never waits longer
  // than the in-flight acquisition's remaining time (≤ its cap from when it started).
  // Keyed by CAP: callers asking for the same cap share one entry; a caller with a different cap
  // (the 15 s photo vs the 5 s submit fix) gets its own deadline so neither cap is bent by the other.
  type Waiter = {
    promise: Promise<PreciseFix | null>;
    resolve: (f: PreciseFix | null) => void;
    timer: ReturnType<typeof setTimeout> | null;
    /** Wall-clock (ms) when this acquisition started. */
    startedAt: number;
    /** Most accurate reading TAKEN DURING this wait (takenAt ≥ startedAt), with its time. */
    waitBest: { fix: PreciseFix; at: number } | null;
    /** Most recent reading TAKEN DURING this wait. */
    waitLatest: { fix: PreciseFix; at: number } | null;
  };
  const waiters = new Map<number, Waiter>();

  const noGeo = typeof navigator === 'undefined' || !navigator.geolocation;

  /** Settle ONE cap's waiter (its own timer fired). */
  const settleOne = (cap: number, fix: PreciseFix | null) => {
    const w = waiters.get(cap);
    if (!w) return;
    waiters.delete(cap);
    if (w.timer != null) clearTimeout(w.timer);
    w.resolve(fix);
  };
  /** Settle EVERY pending waiter (early-accept, permission denied, stop). */
  const settleWaiter = (fix: PreciseFix | null) => {
    for (const cap of [...waiters.keys()]) settleOne(cap, fix);
  };

  /**
   * The best fix ONLY if its reading is within the freshness window; else null. Every return path
   * (early-accept, stop, short-circuit, getBest) goes through this, so a reading older than
   * `freshnessMs` (e.g. the previous shop's, before the rep walked here) is never handed out — the
   * caller gets null and shows its clear retake / location message instead. The CAP path uses
   * `capResult`, which additionally allows a reading taken during that waiter's OWN wait.
   */
  const freshBest = (): PreciseFix | null =>
    best !== null && Date.now() - bestAt <= freshnessMs ? best : null;

  /**
   * What a waiter gets when ITS cap fires. A longer wait must never return LESS than a shorter one
   * would have: the freshness window exists to stop a reading taken BEFORE this wait (pre-warm, the
   * previous shop) from being used — a reading taken DURING this waiter's own wait (the rep is standing
   * at the outlet taking the photo) is legitimate for it even when the cap (15 s) is longer than the
   * window. Order:
   *   1. the fresh best (≤ freshnessMs) — unchanged, incl. the recency-aware replacement in onPos;
   *   2. else the most RECENT reading taken during this wait, if still fresh (a newer, less accurate
   *      reading beats an aged-out precise one — same rule as onPos);
   *   3. else the most accurate reading taken during this wait (however old within the wait).
   * Never a reading taken before the waiter started that is outside the freshness window. For a cap
   * ≤ freshnessMs (the default 5 s) steps 2–3 can never add anything → byte-identical to before.
   */
  const capResult = (w: Waiter): PreciseFix | null => {
    const fresh = freshBest();
    if (fresh) return fresh;
    const now = Date.now();
    if (w.waitLatest && now - w.waitLatest.at <= freshnessMs) return w.waitLatest.fix;
    return w.waitBest ? w.waitBest.fix : null;
  };

  /** True when a fresh best fix exists AND is good enough to early-accept. */
  const freshGood = () => {
    const f = freshBest();
    return f !== null && f.accuracy <= targetAccuracyM;
  };

  const onPos = (pos: GeolocationPosition) => {
    const now = Date.now();
    // The reading's OWN time (honest age): the position timestamp, clamped to `now` so a skewed
    // device clock can never make a reading look newer than it is (or from the future).
    const ts = typeof pos.timestamp === 'number' && Number.isFinite(pos.timestamp) ? pos.timestamp : now;
    const takenAt = Math.min(ts, now);
    if (now - takenAt > freshnessMs) return; // a cached/old reading is useless — ignore it outright.
    denied = false; // a position arrived → permission is (now) granted; clear any latch.
    const candidate: PreciseFix = {
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      accuracy: Math.round(pos.coords.accuracy),
      lockMs: Math.max(0, takenAt - start),
    };
    // Keep the best (lowest-accuracy) fix — but RECENCY-AWARE: if the current best has aged out of
    // the freshness window (the rep may have moved since), replace it with this fresh fix even if
    // less accurate; otherwise keep the most accurate fix WITHIN the window. This prevents a stale
    // precise fix from an earlier spot from wrongly scoring the rep as far from the outlet.
    if (freshBest() === null || candidate.accuracy < best!.accuracy) {
      best = candidate;
      bestAt = takenAt;
    }
    // Record the reading for every waiter whose wait it was taken in (the cap fallback — capResult).
    for (const w of waiters.values()) {
      if (takenAt < w.startedAt) continue;
      if (!w.waitLatest || takenAt >= w.waitLatest.at) w.waitLatest = { fix: candidate, at: takenAt };
      if (!w.waitBest || candidate.accuracy < w.waitBest.fix.accuracy) w.waitBest = { fix: candidate, at: takenAt };
    }
    // Early-accept: a good-enough, still-fresh fix ends a pending acquire immediately.
    if (waiters.size > 0 && freshGood()) settleWaiter(freshBest());
  };

  const onError = (err?: GeolocationPositionError) => {
    // TIMEOUT (3) / POSITION_UNAVAILABLE (2): transient — the watch keeps running; the cap decides.
    if (!err || err.code !== 1) return;
    // PERMISSION_DENIED (1): no fix is coming — settle every sharing caller now and latch.
    denied = true;
    settleWaiter(freshBest());
  };

  if (!noGeo) {
    try {
      // NO `timeout`: the browser would fire TIMEOUT errors on a cold start while still searching.
      // The per-acquire cap is enforced by our own maxMs timer instead.
      watchId = navigator.geolocation.watchPosition(onPos, onError, {
        enableHighAccuracy: true,
        maximumAge: 0,
      });
    } catch {
      watchId = null;
      watchFailed = true;
    }
  }

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (watchId != null && typeof navigator !== 'undefined' && navigator.geolocation) {
      try {
        navigator.geolocation.clearWatch(watchId);
      } catch {
        /* best-effort cleanup */
      }
    }
    settleWaiter(freshBest());
  };

  const acquire = (callOpts?: { maxMs?: number }): Promise<PreciseFix | null> => {
    const cap = callOpts?.maxMs ?? maxMs;
    // A good, still-fresh fix is already in hand → use it immediately (no wait).
    if (freshGood()) return Promise.resolve(freshBest());
    // Stopped, unsupported, watch failed to start, or permission denied → no better fix is coming:
    // resolve the fresh best (possibly null) now.
    if (stopped || noGeo || watchFailed || denied) return Promise.resolve(freshBest());
    // An acquisition with the SAME cap is already in flight → JOIN it (same promise, same fix; no
    // extra wait, and the earlier caller is NOT settled early).
    const inFlight = waiters.get(cap);
    if (inFlight) return inFlight.promise;
    // Otherwise start ONE acquisition for this cap: wait up to `cap` MORE for a good fix; else at the
    // cap `capResult` (the fresh best, or a reading taken during this wait — never a stale pre-wait
    // one). Settled by early-accept (onPos), denied, stop(), or the cap.
    let resolveFn!: (f: PreciseFix | null) => void;
    const promise = new Promise<PreciseFix | null>((resolve) => {
      resolveFn = resolve;
    });
    const w: Waiter = { promise, resolve: resolveFn, timer: null, startedAt: Date.now(), waitBest: null, waitLatest: null };
    w.timer = setTimeout(() => {
      if (waiters.get(cap) === w) settleOne(cap, capResult(w));
    }, cap);
    waiters.set(cap, w);
    return promise;
  };

  return { getBest: freshBest, acquire, stop };
}

/**
 * One-shot acquire for call sites that do not pre-warm: start a watch, acquire, stop.
 * Resolves with the best fix (or null). Never rejects, never hangs.
 */
export function acquirePreciseFix(
  opts: AcquirePreciseFixOptions = {},
): Promise<PreciseFix | null> {
  const handle = startPreciseWatch(opts);
  return handle.acquire().then((fix) => {
    handle.stop();
    return fix;
  });
}
