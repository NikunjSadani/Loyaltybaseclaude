/**
 * The scratch apply stop flag (F, re-check 2026-12-03 item 6): installed once per PROCESS (a process-global marker on the
 * listener, so repeated module loads — jest test files, hot reload — never pile up listeners), scoped per run start (a
 * signal another listener handled without exiting does not stop runs that start well after it), and it never changes
 * how the process exits (alone ⇒ removes itself and re-raises; with another listener ⇒ only sets the flag).
 */
import * as stop from './scratch-apply-stop';

const ours = (sig: NodeJS.Signals) => process.listeners(sig).filter((l) => (l as unknown as Record<symbol, unknown>)[Symbol.for('gifsy.scratch.applyStop')]);

describe('scratch apply stop flag (F)', () => {
  afterEach(() => stop.setScratchApplyStopForTests(false));

  it('installs ONE listener per signal per process — also across a fresh module load', () => {
    stop.installScratchApplyStopListener();
    stop.installScratchApplyStopListener();
    expect(ours('SIGTERM')).toHaveLength(1);
    expect(ours('SIGINT')).toHaveLength(1);
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const again = require('./scratch-apply-stop') as typeof stop;
      again.installScratchApplyStopListener();
      // …and the second copy shares the flag with the first (one process, one shutdown).
      again.setScratchApplyStopForTests(true);
    });
    expect(ours('SIGTERM')).toHaveLength(1);
    expect(ours('SIGINT')).toHaveLength(1);
    expect(stop.scratchApplyStopRequested(Date.now())).toBe(true);
  });

  it('is scoped per run start: a run started within the grace period stops; one started long after a handled signal does not', () => {
    stop.installScratchApplyStopListener();
    expect(stop.scratchApplyStopRequested(Date.now())).toBe(false);
    stop.setScratchApplyStopForTests(true);
    expect(stop.scratchApplyStopRequested(Date.now())).toBe(true); // a run that is running / just started
    expect(stop.scratchApplyStopRequested(Date.now() - 60 * 60_000)).toBe(true); // a run that started before the signal
    expect(stop.scratchApplyStopRequested(Date.now() + 5 * 60_000)).toBe(false); // the process lived on: a later run is not stopped
    stop.setScratchApplyStopForTests(false);
    expect(stop.scratchApplyStopRequested(Date.now())).toBe(false);
  });

  it('with another listener (exports worker / Nest) a signal only sets the flag — never kills, never removes itself', () => {
    stop.installScratchApplyStopListener();
    const kill = jest.spyOn(process, 'kill').mockImplementation(() => true);
    const other = () => undefined;
    process.on('SIGINT', other);
    try {
      process.emit('SIGINT', 'SIGINT');
      expect(stop.scratchApplyStopRequested(Date.now())).toBe(true);
      expect(kill).not.toHaveBeenCalled();
      expect(ours('SIGINT')).toHaveLength(1);
    } finally {
      process.removeListener('SIGINT', other);
      kill.mockRestore();
    }
  });

  it('alone (no other handler) it removes itself and re-raises the signal so the default exit still happens', () => {
    stop.installScratchApplyStopListener();
    const others = process.listeners('SIGTERM').filter((l) => !ours('SIGTERM').includes(l));
    for (const l of others) process.removeListener('SIGTERM', l as (...a: unknown[]) => void);
    const kill = jest.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      process.emit('SIGTERM', 'SIGTERM');
      expect(kill).toHaveBeenCalledWith(process.pid, 'SIGTERM');
      expect(ours('SIGTERM')).toHaveLength(0);
      expect(stop.scratchApplyStopRequested(Date.now())).toBe(true);
    } finally {
      kill.mockRestore();
      for (const l of others) process.on('SIGTERM', l as (...a: unknown[]) => void);
    }
    // A later install (same process still alive, e.g. a test) puts it back — once.
    stop.installScratchApplyStopListener();
    expect(ours('SIGTERM')).toHaveLength(1);
  });
});
