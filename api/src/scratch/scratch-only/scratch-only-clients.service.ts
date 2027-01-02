import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { scratchFlagsOf, spinFlagsOf } from '../campaign-live';

/** First statement of the load's transaction: Postgres cancels the id query after 2 s (scoped to this tx only). */
export const SCRATCH_ONLY_STATEMENT_TIMEOUT_SQL = Prisma.sql`SET LOCAL statement_timeout = '2s'`;
/** Longest wait for a pool connection before the load gives up (a failure → back-off). */
export const SCRATCH_ONLY_TX_MAX_WAIT_MS = 2_000;
/** Prisma-side cap on the whole load transaction. */
export const SCRATCH_ONLY_TX_TIMEOUT_MS = 4_000;

/** A loaded set is fresh for this long; after that the next request starts a BACKGROUND reload. */
export const SCRATCH_ONLY_SET_TTL_MS = 60_000;
/** After a FAILED load, the next attempt waits this long (bounds DB load during an outage to one query / 5 s). */
export const SCRATCH_ONLY_RETRY_AFTER_FAILURE_MS = 5_000;
/** With NO usable set yet (first load), a request waits for the load at most this long, then fails open. */
export const SCRATCH_ONLY_FIRST_LOAD_WAIT_MS = 3_000;
/** A load still running after this long is abandoned (a fresh attempt may start; its late result can still apply). */
export const SCRATCH_ONLY_STUCK_LOAD_MS = 10_000;
/** Failures / time-outs are logged at ERROR at most once per this window (never silently, never a log flood). */
export const SCRATCH_ONLY_ERROR_LOG_EVERY_MS = 60_000;
/** Test seam only (no provider registers it → Nest injects undefined → Date.now). */
export const SCRATCH_ONLY_CLOCK = 'SCRATCH_ONLY_CLOCK';

/** What an "only" client is limited to. All false = an ordinary client (or not known yet: fail-open). */
export interface OnlyClientMode {
  scratchOnly: boolean;
  /** Wheel-only client (SPIN-WHEEL-MODULE-PLAN.md §14.6). Never true together with `scratchOnly`. */
  spinOnly: boolean;
  /** The wheel module is on. Known for "only" clients; always false for an ordinary client (SpinFeatureGuard decides there). */
  spinWheel: boolean;
}

const ORDINARY: OnlyClientMode = Object.freeze({ scratchOnly: false, spinOnly: false, spinWheel: false });

/**
 * One switch combination → its mode. The console refuses scratchOnly + spinOnly together; if a direct database edit ever
 * stores both, the client stays scratch-only, exactly as before the wheel existed.
 */
function modeOf(f: { scratchOnly: boolean; spinOnly: boolean; spinWheel: boolean }): OnlyClientMode {
  if (f.scratchOnly) return { scratchOnly: true, spinOnly: false, spinWheel: f.spinWheel };
  if (f.spinOnly) return { scratchOnly: false, spinOnly: true, spinWheel: f.spinWheel };
  return ORDINARY;
}

/**
 * The set of **scratch-only** and **wheel-only** clients (`clients.features.scratchOnly` / `.spinOnly` === true, strict
 * JSON boolean) — read by ScratchOnlyGuard. ⚠️ PLATFORM-WIDE (owner-approved 2026-12-09; wheel-only added per
 * SPIN-WHEEL-MODULE-PLAN.md §14.6).
 *
 * Availability first (audit 2026-12-09: a hung reload must never stall other tenants' requests):
 * - ONE query per load, for both switches (`select id, features where scratchOnly = true or spinOnly = true`).
 * - STALE-WHILE-REVALIDATE: once any set has loaded, `isScratchOnly` answers from memory and NEVER awaits the DB; a
 *   stale set (older than 60 s) starts ONE background reload (coalesced — concurrent stale requests share it).
 * - FIRST LOAD (no set yet): a request waits for the load at most 3 s; on time-out or failure it FAILS OPEN (false)
 *   and an ERROR is logged. The load keeps running in the background.
 * - A failed load keeps the last good set and retries after 5 s. A load still running after 10 s is ABANDONED (a
 *   fresh attempt may start, respecting the 5 s back-off). Failures / time-outs / abandons log ERROR, at most once
 *   a minute.
 * - `peek` NEVER waits, not even before the first load (then: all false).
 * - `invalidate(clientId, scratchOnly, spin?)` (Gifsy client create / features save) sets that client's answer at once on
 *   THIS instance and starts a background reload; other instances pick the change up within ~60 s.
 */
@Injectable()
export class ScratchOnlyClientsService {
  private readonly logger = new Logger('ScratchOnlyClients');
  /** Every "only" client → its mode (null = never loaded). */
  private ids: Map<string, OnlyClientMode> | null = null;
  private loadedAt: number | null = null;
  /** Fresh until this time (0 = stale). */
  private nextRefreshAt = 0;
  /** No new attempt before this time (5 s back-off after a failure / abandon). */
  private retryNotBefore = 0;
  private seq = 0;
  /** Sequence number of the load whose result is in `ids` (an older load finishing late never overwrites it). */
  private appliedSeq = 0;
  private inflight: { seq: number; startedAt: number; promise: Promise<void> } | null = null;
  /** Per-client answers set by invalidate(); each holds until a load STARTED after it applies. */
  private readonly overrides = new Map<string, { value: OnlyClientMode; seq: number }>();
  private lastErrorLogAt = Number.NEGATIVE_INFINITY;
  /** A first-load wait on this load already timed out → later requests answer at once instead of waiting again. */
  private timedOutSeq = -1;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(SCRATCH_ONLY_CLOCK) private readonly now: () => number = Date.now,
  ) {}

  /**
   * Whether `clientId` is a scratch-only brand. Never waits on the DB once a set has loaded; before that, waits at most
   * SCRATCH_ONLY_FIRST_LOAD_WAIT_MS and then fails open.
   */
  async isScratchOnly(clientId: string): Promise<boolean> {
    if (this.now() >= this.nextRefreshAt) this.kick();
    if (this.ids !== null || this.overrides.has(clientId)) return this.answer(clientId).scratchOnly;
    const pending = this.inflight;
    // Only the FIRST wait on a given load can cost up to 3 s; once it has timed out, later requests don't wait on it.
    if (pending && pending.seq !== this.timedOutSeq) {
      const settled = await this.within(pending.promise, SCRATCH_ONLY_FIRST_LOAD_WAIT_MS);
      if (!settled) {
        this.timedOutSeq = pending.seq;
        this.logError(
          `The scratch-only brand list did not load within ${SCRATCH_ONLY_FIRST_LOAD_WAIT_MS / 1000}s — NO list has ever loaded, so the scratch-only API block is OFF (fail-open) for this request; the load continues in the background.`,
        );
      }
    }
    return this.answer(clientId).scratchOnly;
  }

  /**
   * The client's mode from memory, never waiting on the DB (a stale or missing set starts the usual background load).
   * Before the first load everything is false, so a caller that must not fail open has a second check behind it (each
   * module's own feature guard) or awaits `isScratchOnly` first, which waits for the same load.
   */
  peek(clientId: string): OnlyClientMode {
    if (this.now() >= this.nextRefreshAt) this.kick();
    return this.answer(clientId);
  }

  /**
   * A Gifsy save changed `clientId`'s features: answer for it at once on this instance, then reload the whole set in the
   * background (a load already in flight was read before the save, so a NEW one is started). `spin` omitted = both wheel
   * switches off.
   */
  invalidate(clientId: string, scratchOnly: boolean, spin?: { spinWheel: boolean; spinOnly: boolean }): void {
    this.nextRefreshAt = 0;
    const seq = this.startLoad(); // its result supersedes the override
    const value = modeOf({ scratchOnly, spinOnly: spin?.spinOnly === true, spinWheel: spin?.spinWheel === true });
    this.overrides.set(clientId, { value, seq });
  }

  /** Diagnostics / tests: the current scratch-only ids + wheel-only ids (null = never loaded). */
  snapshot(): { ids: string[] | null; spinOnlyIds: string[] | null; loadedAt: number | null; overrides: Record<string, OnlyClientMode> } {
    const idsWith = (k: 'scratchOnly' | 'spinOnly') =>
      this.ids ? [...this.ids].filter(([, m]) => m[k]).map(([id]) => id).sort() : null;
    return {
      ids: idsWith('scratchOnly'),
      spinOnlyIds: idsWith('spinOnly'),
      loadedAt: this.loadedAt,
      overrides: Object.fromEntries([...this.overrides].map(([k, v]) => [k, v.value])),
    };
  }

  private answer(clientId: string): OnlyClientMode {
    return this.overrides.get(clientId)?.value ?? this.ids?.get(clientId) ?? ORDINARY;
  }

  /** Start a background load unless one is running (coalesce), it's within the back-off, or abandon a stuck one. */
  private kick(): void {
    const t = this.now();
    if (this.inflight) {
      if (t - this.inflight.startedAt < SCRATCH_ONLY_STUCK_LOAD_MS) return;
      this.logError(
        `A scratch-only brand list load has been running for over ${SCRATCH_ONLY_STUCK_LOAD_MS / 1000}s — abandoned; ${this.ids ? `still using the last good list of ${this.ids.size} brand(s)` : 'NO list has ever loaded, so the block is OFF (fail-open)'}.`,
      );
      this.inflight = null;
      this.retryNotBefore = Math.max(this.retryNotBefore, t + SCRATCH_ONLY_RETRY_AFTER_FAILURE_MS);
      return;
    }
    if (t < this.retryNotBefore) return;
    this.startLoad();
  }

  private startLoad(): number {
    const seq = ++this.seq;
    const promise = this.load(seq);
    this.inflight = { seq, startedAt: this.now(), promise };
    // load() never rejects; settle bookkeeping happens inside it.
    return seq;
  }

  private async load(seq: number): Promise<void> {
    try {
      // Bounded SERVER-SIDE too (re-audit M-a): the query runs in its own short transaction whose first statement caps
      // it at 2 s, so even an abandoned load can never hold a pool connection for long. A statement time-out (or a
      // pool wait over 2 s) rejects like any other failure → last good set kept / fail-open + ERROR, 5 s back-off.
      const rows = await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw(SCRATCH_ONLY_STATEMENT_TIMEOUT_SQL);
          return tx.client.findMany({
            where: {
              OR: [
                { features: { path: ['scratchOnly'], equals: true } },
                { features: { path: ['spinOnly'], equals: true } },
              ],
            },
            select: { id: true, features: true },
          });
        },
        { maxWait: SCRATCH_ONLY_TX_MAX_WAIT_MS, timeout: SCRATCH_ONLY_TX_TIMEOUT_MS },
      );
      if (seq > this.appliedSeq) {
        // Every row matched one of the two switches, so a row that is not wheel-only is scratch-only.
        this.ids = new Map(
          rows.map((r) => {
            const spin = spinFlagsOf(r.features);
            const scratchOnly = !spin.spinOnly || scratchFlagsOf(r.features).scratchOnly;
            return [r.id, modeOf({ ...spin, scratchOnly })];
          }),
        );
        this.appliedSeq = seq;
        this.loadedAt = this.now();
        for (const [k, o] of this.overrides) if (o.seq <= seq) this.overrides.delete(k);
        if (seq === this.seq) this.nextRefreshAt = this.now() + SCRATCH_ONLY_SET_TTL_MS;
      }
    } catch (e) {
      if (seq === this.seq) this.retryNotBefore = this.now() + SCRATCH_ONLY_RETRY_AFTER_FAILURE_MS;
      const why = e instanceof Error ? e.message : String(e);
      this.logError(
        this.ids
          ? `Could not reload the scratch-only brand list (${why}) — still using the last good list of ${this.ids.size} brand(s) loaded ${this.loadedAt === null ? '?' : Math.round((this.now() - this.loadedAt) / 1000)}s ago; retrying in ${SCRATCH_ONLY_RETRY_AFTER_FAILURE_MS / 1000}s.`
          : `Could not load the scratch-only brand list (${why}) — NO list has ever loaded, so the scratch-only API block is OFF (fail-open) until a load succeeds; retrying in ${SCRATCH_ONLY_RETRY_AFTER_FAILURE_MS / 1000}s.`,
      );
    } finally {
      if (this.inflight?.seq === seq) this.inflight = null;
    }
  }

  /** Resolves true if `p` settles within `ms`, false on time-out (the timer is always cleared). */
  private within(p: Promise<void>, ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    });
    return Promise.race([p.then(() => true), timeout]).finally(() => clearTimeout(timer));
  }

  private logError(message: string): void {
    const t = this.now();
    if (t - this.lastErrorLogAt < SCRATCH_ONLY_ERROR_LOG_EVERY_MS) return;
    this.lastErrorLogAt = t;
    this.logger.error(message);
  }
}
