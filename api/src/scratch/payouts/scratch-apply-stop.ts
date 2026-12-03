/**
 * Process-level "the worker is shutting down" flag for the scratch payout BACKGROUND apply (audit 2026-12-03, F).
 *
 * The Downloads worker (exports/worker.main.ts) handles SIGTERM / SIGINT itself (no new claims, release the current
 * request, exit within ~8 s) but exposes no public stop flag to a kind's run. The apply runs many part transactions, so it
 * listens for the signal ITSELF and stops BETWEEN parts (state STOPPED, the rest listed) instead of being killed mid-part.
 * Scratch-only: it never changes how the process exits — if this listener is the only one for the signal (no worker /
 * Nest shutdown handler), it removes itself and re-raises the signal so the default exit still happens.
 *
 * Re-check 2026-12-03 (item 6):
 *  - ONE listener per signal per PROCESS: the listener carries a process-global marker (Symbol.for), so a second copy of
 *    this module (jest test files, hot reload) finds it and shares its state instead of adding another listener.
 *  - Scoped per run: the flag is the TIME of the last signal. A run is stopped by a signal that came after it started, or
 *    within STOP_GRACE_MS before it started (the worker is still on its way out). In a process where another listener
 *    handled the signal WITHOUT exiting, runs that start later are not stopped forever by an old signal.
 */
const SIGNALS = ['SIGTERM', 'SIGINT'] as const;
const MARK = Symbol.for('gifsy.scratch.applyStop');
/** The exports worker exits within ~8 s of a signal; a run starting later than this after it is not "shutting down". */
export const STOP_GRACE_MS = 30_000;

interface StopState {
  requestedAt: number | null;
}
type Marked = ((...a: unknown[]) => void) & { [MARK]?: StopState };

/** This copy's state until a listener (this or another copy's) is found — then that one's state is shared. */
let local: StopState = { requestedAt: null };

function installedState(): StopState | null {
  for (const sig of SIGNALS) {
    for (const l of process.listeners(sig)) {
      const s = (l as Marked)[MARK];
      if (s) return s;
    }
  }
  return null;
}

/** The process's shared state (adopted from an installed listener when there is one). */
function current(): StopState {
  const s = installedState();
  if (s) local = s;
  return local;
}

export function installScratchApplyStopListener(): void {
  const state = current();
  for (const sig of SIGNALS) {
    if (process.listeners(sig).some((l) => (l as Marked)[MARK])) continue;
    const on: Marked = () => {
      state.requestedAt = Date.now();
      if (process.listenerCount(sig) <= 1) {
        // We were alone: keep the default exit.
        process.removeListener(sig, on);
        process.kill(process.pid, sig);
      }
    };
    on[MARK] = state;
    process.on(sig, on);
  }
}

/**
 * True when the process was asked to stop (SIGTERM / SIGINT) after `runStartedAt - STOP_GRACE_MS` — checked by the apply
 * before every part. Without `runStartedAt`: any signal seen so far.
 */
export function scratchApplyStopRequested(runStartedAt?: number): boolean {
  const at = current().requestedAt;
  if (at == null) return false;
  return runStartedAt == null || at >= runStartedAt - STOP_GRACE_MS;
}

/** Tests only: simulate (now) / clear a shutdown request without sending a signal. */
export function setScratchApplyStopForTests(v: boolean): void {
  current().requestedAt = v ? Date.now() : null;
}
