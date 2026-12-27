/** Wheel setup — what an upload would do, or did, in plain words. */
import { count, plural } from '../../results/_lib/results-text';
import { percentText } from './convert';
import type { Done } from '../_components/setup-ui';
import type { Candidate, Choice, Outcome, Tier, Upload, UploadRow } from './setup-api';

export const OUTCOMES: Outcome[] = ['NEW', 'UPDATED', 'UNCHANGED', 'HELD', 'REJECTED', 'SKIPPED'];
const PREVIEW: Record<Outcome, string> = { NEW: 'New', UPDATED: 'Will be updated', UNCHANGED: 'No change', HELD: 'Needs your choice', REJECTED: 'Rejected', SKIPPED: 'Left out' };
const SAVED: Record<Outcome, string> = { ...PREVIEW, NEW: 'Added', UPDATED: 'Updated', REJECTED: 'Not saved' };
export const outcomeText = (o: Outcome, status: Upload['status']): string => (status === 'CONFIRMED' ? SAVED : PREVIEW)[o] ?? o;

/** Rows that change the list. */
export const writes = (u: Upload): number => u.outcomes.NEW + u.outcomes.UPDATED;
export const writesText = (u: Upload): string => `${plural(u.outcomes.NEW, 'new outlet')} and ${plural(u.outcomes.UPDATED, 'updated outlet')}`;

/** Every row of the file must be in one of the outcomes or blank. Null = they add up. */
export function missingRows(u: Upload): string | null {
  const listed = OUTCOMES.reduce((sum, o) => sum + u.outcomes[o], 0);
  if (listed + u.blankRows === u.rowsInFile) return null;
  return `The file has ${plural(u.rowsInFile, 'row')}, but only ${count(listed + u.blankRows)} are accounted for here. Do not save this upload; tell the technical team.`;
}

const FIELD: Record<string, string> = {
  outletCode: 'Outlet ID',
  outletId: 'Registered outlet',
  name: 'Name',
  mobile: 'Mobile',
  tierId: 'Tier',
  zoneName: 'Zone',
  state: 'State',
  email: 'Email',
  cases: 'Cases purchased',
  spinsTotal: 'Spins in all',
  winChanceBp: 'Win chance',
  employeeCode: 'Employee code',
};
/** Technical copies of the fields above. If only one of these changes, that is still said. */
const HIDDEN = new Set(['outletKey', 'zoneKey', 'partnerId', 'salesUserId']);

function valueText(field: string, value: unknown, tiers: readonly Tier[]): string {
  if (field === 'outletId') return value ? 'linked' : 'not linked';
  if (field === 'winChanceBp') return value === null ? 'the tier and zone’s chance' : value === 0 ? '0% (never wins)' : percentText(Number(value));
  if (value === null || value === undefined || value === '') return '(empty)';
  if (field === 'tierId') return tiers.find((t) => t.id === value)?.name ?? 'a tier that no longer exists';
  return typeof value === 'number' ? count(value) : String(value);
}

export function changeLines(row: Pick<UploadRow, 'before' | 'after'>, tiers: readonly Tier[]): string[] {
  const { before, after } = row;
  if (!after) return [];
  const fields = Object.keys(after).filter((f) => !HIDDEN.has(f));
  // Name, ID and mobile of a new outlet are already in the row itself.
  if (!before) return fields.filter((f) => !['name', 'mobile', 'outletCode', 'outletId'].includes(f) && after[f] !== null).map((f) => `${FIELD[f] ?? f}: ${valueText(f, after[f], tiers)}`);
  if (fields.length === 0) return ['The sales person or owner behind this outlet is refreshed.'];
  return fields.map((f) => `${FIELD[f] ?? f}: ${valueText(f, before[f], tiers)} → ${valueText(f, after[f], tiers)}`);
}

export function choiceText(c: Choice): string {
  if (c.action === 'SKIP') return 'Your choice: left out.';
  if (c.action === 'NEW_ID') return `Your choice: a different outlet, with ID ${c.outletCode}.`;
  if (c.action === 'DIFFERENT_OUTLET') return 'Your choice: really a different outlet, with its own spins.';
  return 'Your choice: the same as a known outlet.';
}

/** A new outlet can be saved with another number than the file's: the registered one. */
export function savedMobileText(row: Pick<UploadRow, 'mobile' | 'before' | 'after'>): string | null {
  const saved = row.before ? null : row.after?.mobile;
  return typeof saved === 'string' && saved !== row.mobile ? `Mobile that will be used: ${saved}, not ${row.mobile} from the file.` : null;
}

/** What a set of choices, or an undo, really did. Green only when every decided row can be saved. */
export function decidedText(before: Upload['outcomes'], after: Upload['outcomes'], undo = false): Done {
  const decided = before.HELD - after.HELD;
  const rejected = after.REJECTED - before.REJECTED;
  const left = after.HELD > 0 ? `${plural(after.HELD, 'row')} still need${after.HELD === 1 ? 's' : ''} your choice.` : 'No row needs a choice any more.';
  const did = undo ? 'The choice is undone.' : decided > 0 ? `${plural(decided, 'row')} decided.` : 'No row was decided. The reason is in each row.';
  if (rejected > 0) return { text: null, notes: [`${plural(rejected, 'more row')} would now be REJECTED and not saved. The reason is in each row below; you can undo the choice there.`, `${did} ${left}`] };
  if (!undo && decided <= 0) return { text: null, notes: [`${did} ${left}`] };
  return { text: `${did} ${left} The outlet list itself is not changed yet.` };
}

export const TWO_SETS = 'This gives the shop its own spins. If it is really the same shop, it would get two sets of spins.';

/** "Asha Stores (ID OUT-1, 9000000001), already in this list, had this mobile earlier" */
export function candidateText(c: Candidate): string {
  const parts = [`${c.name} (${[c.outletCode ? `ID ${c.outletCode}` : 'no ID', c.mobile].filter(Boolean).join(', ')})`, c.type === 'ENTRY' ? 'already in this list' : 'registered in Loyaltybase'];
  if (c.usedEarlier) parts.push('had this mobile only earlier');
  return parts.join(', ');
}
