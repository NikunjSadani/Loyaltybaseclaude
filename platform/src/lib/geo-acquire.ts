/**
 * geo-acquire.ts — timed high-accuracy GPS acquisition for the capture FEs, with PRE-WARMING.
 *
 * `startPreciseWatch()` begins a high-accuracy `watchPosition` EARLY (e.g. when the rep reaches
 * the board-photo step / when the capture sheet opens) and keeps the recent readings in the
 * background, choosing the fix to use RECENCY-AWARE: the most accurate reading ≤
 * `GEO_ACQUIRE_ACCURACY_WINDOW_MS` (10 s) old that agrees with the newest one (a single newest reading
 * that disagrees with all the others while they form a CONFIRMED cluster — ≥ 2 agreeing readings — is
 * an uncorroborated jump: the cluster's pick is kept and nothing early-accepts until a 2nd reading
 * corroborates it; one-vs-one sparse scatter is not a jump — the newest wins); else (sparse indoor
 * readings) the newest reading up to `GEO_ACQUIRE_FRESHNESS_MS` (20 s) old. At capture time the caller
 * awaits `handle.acquire()`:
 *   • if the chosen fix is at or under `GEO_ACQUIRE_TARGET_ACCURACY_M` ALREADY → use it at once;
 *   • otherwise wait up to `GEO_ACQUIRE_MAX_MS` MORE (or the caller's `acquire({ maxMs })` — on geo-fence
 *     tenants the visibility photo, the manual location capture and the submit-time location fill all
 *     use `GEO_ACQUIRE_PHOTO_MAX_MS`) for a good one, then the chosen fix at the cap (null if none).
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
 * the photo waits up to 15 s. Since 2026-12-10 the visibility form's manual Capture/Re-capture location
 * and its submit-time location fill use it too (geo-fence tenants only). Early-accept (≤ target
 * accuracy) still ends the wait at once, so a rep with good signal is unaffected. Passed per call
 * (`acquire({ maxMs })`); every other caller keeps GEO_ACQUIRE_MAX_MS. FE-only (the backend has no
 * photo-wait concept).
 */
export const GEO_ACQUIRE_PHOTO_MAX_MS = 15000;
/** Early-accept accuracy (metres): the first fix at or under this ends the wait immediately. */
export const GEO_ACQUIRE_TARGET_ACCURACY_M = 50;
/**
 * Freshness window (ms): the OLDEST a reading may be and still be handed out. A reading older than
 * this is AGED OUT, so a rep who moved after pre-warm started (e.g. got a precise fix 400 m away at an
 * earlier step, then walked to the outlet) is never scored on that stale fix — which would wrongly
 * compute a large distance and FALSE-BLOCK a rep standing at the outlet.
 * 20 s (owner 2026-12-10, was 10 s): indoors reps' phones deliver readings only intermittently, so a
 * 10 s window discarded too many valid at-the-outlet readings. 20 s matches the live Kwality app.
 * A rep can cover a lot of ground in 20 s (walking or on a bike), so a 10–20 s old reading is only a
 * LAST RESORT: it is used solely when no newer reading exists — see GEO_ACQUIRE_ACCURACY_WINDOW_MS for
 * how readings are chosen. Gated tenants only.
 */
export const GEO_ACQUIRE_FRESHNESS_MS = 20000;
/**
 * Accuracy-wins window (ms). Among readings at most this old, the most ACCURATE one is used (a
 * precise reading beats a slightly newer, vaguer one at the same spot). A reading older than this is
 * never preferred over a newer one, whatever its accuracy, and neither is a reading that disagrees
 * with the newest by more than their combined accuracy radii (the rep has moved) — unless the newest is
 * an uncorroborated jump (it disagrees with every other reading ≤ this old; see `select`). Capped at the
 * freshness window when a caller narrows that. FE-only.
 */
export const GEO_ACQUIRE_ACCURACY_WINDOW_MS = 10000;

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

/** Great-circle (haversine) distance in metres between two fixes. */
function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Max accuracy radius (metres) a single reading contributes to the AGREEMENT check. Without it a vague
 * cell/Wi-Fi fix (e.g. 1,500 m) would "agree" with every reading in town and let a stale precise fix win.
 * Used only for agreement — never changes a reading's reported accuracy. FE-only.
 */
export const GEO_AGREEMENT_RADIUS_CAP_M = 100;

/** Two readings AGREE (same spot) when their distance ≤ the sum of their accuracy radii (each capped). */
function agrees(a: PreciseFix, b: PreciseFix): boolean {
  const ra = Math.min(a.accuracy, GEO_AGREEMENT_RADIUS_CAP_M);
  const rb = Math.min(b.accuracy, GEO_AGREEMENT_RADIUS_CAP_M);
  return distanceM(a, b) <= ra + rb;
}

/** A live background GPS watch that keeps recent readings (recency-aware choice) and can be awaited + stopped. */
export interface PreciseWatchHandle {
  /**
   * The fix to use now (recency-aware: most accurate ≤ 10 s old reading agreeing with the newest, else
   * the newest ≤ 20 s old), or null — never a reading older than the freshness window.
   */
  getBest(): PreciseFix | null;
  /**
   * Resolve a fix to USE now (never rejects):
   *   • a fix ≤ targetAccuracyM already in hand → that fix immediately;
   *   • else wait up to maxMs MORE for a good fix, then the best-so-far (or null).
   * Concurrent calls with the SAME cap SHARE the one in-flight acquisition (same promise → same
   * fix); a call after it settles starts a fresh one. A call with a DIFFERENT cap (`maxMs` override,
   * e.g. a 15 s photo while a default 5 s acquire is pending) gets its own deadline on the SAME watch —
   * an early-accept / permission-denied / stop() still settles every caller together.
   */
  acquire(opts?: { maxMs?: number }): Promise<PreciseFix | null>;
  /** Stop + clear the watch (idempotent). Resolves any pending acquire with the best seen. */
  stop(): void;
}

/**
 * Begin a high-accuracy background watch. Keeps recent readings; `acquire()` consumes the chosen fix with the
 * early-accept / timed-wait semantics above. Never throws.
 */
export function startPreciseWatch(opts: AcquirePreciseFixOptions = {}): PreciseWatchHandle {
  const maxMs = opts.maxMs ?? GEO_ACQUIRE_MAX_MS;
  const targetAccuracyM = opts.targetAccuracyM ?? GEO_ACQUIRE_TARGET_ACCURACY_M;
  const freshnessMs = opts.freshnessMs ?? GEO_ACQUIRE_FRESHNESS_MS;

  const accuracyWindowMs = Math.min(GEO_ACQUIRE_ACCURACY_WINDOW_MS, freshnessMs);

  const start = Date.now();
  // Every reading still inside the freshness window, with the wall-clock (ms) it was TAKEN. Pruned on
  // each new reading, so it holds at most ~freshnessMs worth of watch callbacks (≈ 20 at 1 Hz).
  let readings: { fix: PreciseFix; at: number }[] = [];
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
  // (e.g. a 15 s photo vs a 5 s default-cap caller) gets its own deadline so neither cap is bent by the
  // other. On geo-fence tenants the visibility photo, manual location and submit fill all ask for 15 s,
  // so they share one acquisition.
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
   * The fix to use NOW, or null. Every return path (early-accept, stop, short-circuit, getBest) goes
   * through this. Selection (recomputed on each call, so readings age correctly between callbacks):
   *   • only readings ≤ `freshnessMs` old count — an older one (the previous shop's) is never handed
   *     out; with none, null (the caller shows its clear retake / location message);
   *   • if any reading is ≤ `accuracyWindowMs` old: the most ACCURATE of those that agree with the
   *     NEWEST reading (distance ≤ the sum of both accuracy radii, each capped at
   *     GEO_AGREEMENT_RADIUS_CAP_M) — the newest always qualifies, so a precise reading from before the
   *     rep moved never beats a newer one from here;
   *   • EXCEPT an uncorroborated jump: when the newest disagrees with EVERY other reading ≤ 10 s old AND
   *     the most recent of those is itself CONFIRMED (≥ 1 other reading ≤ 10 s old agrees with it — a
   *     real cluster), the newest is a possible single outlier — the cluster's most accurate pick is kept
   *     and the result is NOT settled (no early-accept) until a 2nd reading agrees with the newest (it
   *     then wins) or the cluster ages past 10 s (the newest then wins — a real move still resolves
   *     within 10 s). An UNCONFIRMED anchor (sparse one-vs-one scatter) never out-votes the newest;
   *   • else (sparse indoor readings): the NEWEST reading, even if 10–20 s old — nothing newer exists.
   * The CAP path uses `capResult`, which additionally allows a reading taken during that waiter's OWN wait.
   */
  const select = (): { fix: PreciseFix; settled: boolean; jump: boolean } | null => {
    const now = Date.now();
    let newest: { fix: PreciseFix; at: number } | null = null;
    for (const r of readings) {
      if (now - r.at > freshnessMs) continue;
      if (!newest || r.at >= newest.at) newest = r;
    }
    if (!newest) return null;
    // sparse: only 10–20 s old readings → the newest.
    if (now - newest.at > accuracyWindowMs) return { fix: newest.fix, settled: true, jump: false };
    const others = readings.filter((r) => r !== newest && now - r.at <= accuracyWindowMs);
    /** Most accurate of `anchor` and the `others` that agree with it. */
    const mostAccurateAgreeing = (anchor: { fix: PreciseFix; at: number }) => {
      let pick = anchor;
      for (const r of others) {
        if (r === anchor || r.fix.accuracy >= pick.fix.accuracy) continue;
        if (!agrees(r.fix, anchor.fix)) continue; // rep moved
        pick = r;
      }
      return pick;
    };
    // The newest is CORROBORATED when no other recent reading exists, or ≥ 1 agrees with it.
    if (others.length === 0 || others.some((r) => agrees(r.fix, newest!.fix))) {
      return { fix: mostAccurateAgreeing(newest).fix, settled: true, jump: false };
    }
    // The newest disagrees with every other reading ≤ 10 s old. Anchor = the most recent older reading.
    let anchor = others[0];
    for (const r of others) if (r.at >= anchor.at) anchor = r;
    // Only a CONFIRMED anchor (≥ 1 other reading ≤ 10 s old agrees with it) forms a cluster that can
    // out-vote the newest. With sparse readings (one reading vs one reading) nothing confirms either
    // side, so the old rule applies: the NEWEST wins and may early-accept — otherwise every scattered
    // indoor reading would be an "unconfirmed jump", early-accept would never fire, and the cap would
    // hand back the OLDER reading.
    const anchorConfirmed = others.some((r) => r !== anchor && agrees(r.fix, anchor.fix));
    if (!anchorConfirmed) return { fix: newest.fix, settled: true, jump: false };
    // UNCORROBORATED JUMP against a CONFIRMED cluster: a single outlier must not win (nor early-accept) —
    // keep the cluster's pick, unsettled, until a second reading corroborates the jump or the cluster
    // ages past 10 s.
    return { fix: mostAccurateAgreeing(anchor).fix, settled: false, jump: true };
  };
  const freshBest = (): PreciseFix | null => select()?.fix ?? null;

  /**
   * What a waiter gets when ITS cap fires. A longer wait must never return LESS than a shorter one
   * would have: the freshness window exists to stop a reading taken BEFORE this wait (pre-warm, the
   * previous shop) from being used — a reading taken DURING this waiter's own wait (the rep is standing
   * at the outlet taking the photo) is legitimate for it even when the cap (15 s) is longer than the
   * window. Order:
   *   1. the fresh best (`select` — ≤ freshnessMs, recency-aware selection); when that is the cluster's
   *      pick against an uncorroborated jump, the newest reading taken during this wait instead if its
   *      accuracy is no worse than the cluster pick;
   *   2. else the most RECENT reading taken during this wait, if still fresh (a newer, less accurate
   *      reading beats an aged-out precise one — same rule as onPos);
   *   3. else the most accurate reading taken during this wait (however old within the wait).
   * Never a reading taken before the waiter started that is outside the freshness window. For a cap
   * ≤ freshnessMs (the default 5 s) steps 2–3 can never add anything → byte-identical to before.
   */
  const capResult = (w: Waiter): PreciseFix | null => {
    const now = Date.now();
    const s = select();
    if (s) {
      // At the cap on an unconfirmed-jump pick (the cluster's), prefer the newest reading taken during
      // THIS wait when it is at least as accurate — the rep is at the outlet taking the photo now.
      if (s.jump && w.waitLatest && now - w.waitLatest.at <= freshnessMs && w.waitLatest.fix.accuracy <= s.fix.accuracy) {
        return w.waitLatest.fix;
      }
      return s.fix;
    }
    if (w.waitLatest && now - w.waitLatest.at <= freshnessMs) return w.waitLatest.fix;
    return w.waitBest ? w.waitBest.fix : null;
  };

  /** True when a fresh best fix exists, is SETTLED (not an uncorroborated jump) AND is good enough to early-accept. */
  const freshGood = () => {
    const s = select();
    return s !== null && s.settled && s.fix.accuracy <= targetAccuracyM; // never on an uncorroborated jump
  };

  const onPos = (pos: GeolocationPosition) => {
    const now = Date.now();
    // The reading's OWN time (honest age): the position timestamp, clamped to `now` so a skewed
    // device clock can never make a reading look newer than it is (or from the future).
    const ts = typeof pos.timestamp === 'number' && Number.isFinite(pos.timestamp) ? pos.timestamp : now;
    const takenAt = Math.min(ts, now);
    if (now - takenAt > freshnessMs) return; // a cached/old reading is useless — ignore it outright.
    const { latitude, longitude, accuracy } = pos.coords;
    // A malformed reading (NaN / Infinity / non-number) would poison every distance + accuracy comparison.
    if (![latitude, longitude, accuracy].every((v) => typeof v === 'number' && Number.isFinite(v))) return;
    denied = false; // a position arrived → permission is (now) granted; clear any latch.
    const candidate: PreciseFix = {
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      accuracy: Math.round(pos.coords.accuracy),
      lockMs: Math.max(0, takenAt - start),
    };
    // Keep every in-window reading; `freshBest` picks among them RECENCY-AWARE (accuracy wins only
    // among readings ≤ 10 s old that agree with the newest; else the newest). This prevents a precise
    // fix from an earlier spot from wrongly scoring the rep as far from the outlet.
    readings = readings.filter((r) => now - r.at <= freshnessMs);
    readings.push({ fix: candidate, at: takenAt });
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
