/**
 * Per-photo attempts history (owner 2026-12-22) — the pure assembly: per-photo reject, reject-all mapped to each photo,
 * a partial re-take carrying the approved photo forward (one attempt, not two), multiple rejections in a row, the
 * events-vs-snapshot precedence, the admin / sales reviewer wording, and the "photo beside the reason" list builder.
 *
 * Run: npx jest src/visibility/visibility-photo-history.spec.ts
 */
import {
  buildPhotoAttemptHistory,
  buildRejectionPhotos,
  cameraFieldsOf,
  previousAttemptCounts,
  salesPhotoReviews,
  SALES_REVIEWER_ROLE_LABEL,
  HistoryEventRow,
  HistorySubmissionRow,
} from './visibility-photo-history';
import { IMPORTED_REVIEW_ACTOR_LABEL } from './visibility-review-events';
import { VisibilityFormSchema } from './visibility-types';

const schema = {
  fields: [
    { id: 'w1', type: 'CAMERA', label: 'Window', required: true, order: 1 },
    { id: 'w2', type: 'CAMERA', label: 'Counter', required: true, order: 2 },
    { id: 'note', type: 'TEXT', label: 'Note', required: false, order: 3 },
  ],
} as unknown as VisibilityFormSchema;
const FIELDS = cameraFieldsOf([schema]);

const t = (min: number) => new Date(Date.UTC(2026, 11, 3, 5, min));
const sub = (version: number, formValues: Record<string, unknown>, extra: Partial<HistorySubmissionRow> = {}): HistorySubmissionRow => ({
  version,
  formValues: formValues as never,
  photoReviews: null,
  createdAt: t(version * 10),
  submittedBy: { user: { name: `Rep v${version}` } },
  ...extra,
});
let seq = 0;
const ev = (version: number, action: string, extra: Partial<HistoryEventRow> = {}): HistoryEventRow => ({
  id: `e${++seq}`,
  version,
  action,
  fieldId: null,
  reasonCode: null,
  reason: null,
  actorUserId: 'g1',
  actorName: 'Gita Reviewer',
  createdAt: t(version * 10 + 5),
  ...extra,
});
const cap = (currentVersion: number, formValues: Record<string, unknown>, photoReviews: unknown = null) => ({
  id: 'cap1',
  currentVersion,
  formValues: formValues as never,
  photoReviews: photoReviews as never,
});

describe('buildPhotoAttemptHistory', () => {
  it('per-photo reject then partial re-take: the approved photo is ONE attempt carried forward; the rejected one has 2', () => {
    const subs = [
      sub(1, { w1: { key: 'k-w1' }, w2: 'k-w2a', note: 'x' }),
      sub(2, { w1: { key: 'k-w1' }, w2: 'k-w2b', note: 'x' }),
    ];
    const events = [
      ev(1, 'PHOTO_APPROVED', { fieldId: 'w1' }),
      ev(1, 'PHOTO_REJECTED', { fieldId: 'w2', reasonCode: 'BLURRY', reason: 'Too dark' }),
    ];
    const live = cap(2, { w1: { key: 'k-w1' }, w2: 'k-w2b' }, { w1: { status: 'APPROVED', reviewedAt: 'x', reviewedByUserId: 'g1' } });
    const out = buildPhotoAttemptHistory(live, FIELDS, subs, events, { audience: 'admin' });
    expect(out.map((p) => p.fieldId)).toEqual(['w1', 'w2']);
    expect(out[0].attempts).toEqual([
      expect.objectContaining({ attempt: 1, version: 1, mediaKey: 'k-w1', decision: 'APPROVED', current: true, reviewer: 'Gita Reviewer' }),
    ]);
    expect(out[1].attempts).toEqual([
      expect.objectContaining({
        attempt: 1, version: 1, mediaKey: 'k-w2a', decision: 'REJECTED', reasonCode: 'BLURRY',
        reasonLabel: 'Photo is blurry / unclear', reason: 'Too dark', reasonText: 'Photo is blurry / unclear — Too dark',
        wholeCapture: false, current: false, submittedBy: 'Rep v1', submittedAt: t(10).toISOString(), reviewedAt: t(15).toISOString(),
      }),
      expect.objectContaining({ attempt: 2, version: 2, mediaKey: 'k-w2b', decision: 'PENDING', reasonText: null, reviewer: null, current: true }),
    ]);
    expect(out[1].attempts[0].viewPath).toBe('/v1/visibility/captures/media?key=k-w2a&c=cap1');
  });

  it('reject-all maps the ONE capture reason onto every photo the version held (wholeCapture)', () => {
    const subs = [sub(1, { w1: 'a1', w2: 'b1' }), sub(2, { w1: 'a2', w2: 'b2' })];
    const events = [ev(1, 'CAPTURE_REJECTED_ALL', { reasonCode: 'WRONG_OUTLET', reason: null })];
    const out = buildPhotoAttemptHistory(cap(2, { w1: 'a2', w2: 'b2' }), FIELDS, subs, events, { audience: 'admin' });
    for (const p of out) {
      expect(p.attempts[0]).toEqual(expect.objectContaining({ decision: 'REJECTED', reasonText: 'Wrong outlet', wholeCapture: true }));
      expect(p.attempts[1]).toEqual(expect.objectContaining({ decision: 'PENDING', current: true }));
    }
  });

  it('multiple rejections in a row → oldest → newest, each with its own reason; current rejected one included', () => {
    const subs = [sub(1, { w2: 'b1' }), sub(2, { w2: 'b2' }), sub(3, { w2: 'b3' })];
    const events = [
      ev(1, 'PHOTO_REJECTED', { fieldId: 'w2', reasonCode: 'BLURRY' }),
      ev(2, 'PHOTO_REJECTED', { fieldId: 'w2', reasonCode: 'POSM_NOT_VISIBLE' }),
      ev(3, 'PHOTO_REJECTED', { fieldId: 'w2', reasonCode: 'OTHER', reason: 'Shelf empty' }),
    ];
    const out = buildPhotoAttemptHistory(cap(3, { w2: 'b3' }), FIELDS, subs, events, { audience: 'sales' });
    expect(out).toHaveLength(1);
    expect(out[0].attempts.map((a) => [a.attempt, a.mediaKey, a.decision, a.reasonText, a.current])).toEqual([
      [1, 'b1', 'REJECTED', 'Photo is blurry / unclear', false],
      [2, 'b2', 'REJECTED', 'POSM not visible', false],
      [3, 'b3', 'REJECTED', 'Other — Shelf empty', true],
    ]);
  });

  it('sales audience: reviewer is the role word, never a name', () => {
    const out = buildPhotoAttemptHistory(
      cap(1, { w1: 'a1' }),
      FIELDS,
      [sub(1, { w1: 'a1' })],
      [ev(1, 'PHOTO_APPROVED', { fieldId: 'w1' })],
      { audience: 'sales' },
    );
    expect(out[0].attempts[0].reviewer).toBe(SALES_REVIEWER_ROLE_LABEL);
    expect(JSON.stringify(out)).not.toContain('Gita');
  });

  it('events are authoritative over the snapshot; the newest decision of a version wins (re-reviewed photo)', () => {
    const subs = [
      sub(1, { w1: 'a1' }, { photoReviews: { w1: { status: 'APPROVED', reviewedAt: 'x', reviewedByUserId: 'g1' } } as never }),
    ];
    const events = [
      ev(1, 'PHOTO_APPROVED', { fieldId: 'w1', createdAt: t(11) }),
      ev(1, 'PHOTO_REJECTED', { fieldId: 'w1', reasonCode: 'DUPLICATE_PHOTO', createdAt: t(12) }),
    ];
    const out = buildPhotoAttemptHistory(cap(1, { w1: 'a1' }), FIELDS, subs, events, { audience: 'admin' });
    expect(out[0].attempts[0]).toEqual(expect.objectContaining({ decision: 'REJECTED', reasonText: 'Duplicate photo' }));
  });

  it('no event → the version snapshot photoReviews; admin reviewer name from the user map', () => {
    const subs = [
      sub(1, { w1: 'a1' }, {
        photoReviews: { w1: { status: 'REJECTED', reasonCode: 'GEO_MISMATCH', reviewedAt: '2026-12-03T06:00:00.000Z', reviewedByUserId: 'g7' } } as never,
      }),
      sub(2, { w1: 'a2' }),
    ];
    const out = buildPhotoAttemptHistory(cap(2, { w1: 'a2' }), FIELDS, subs, [], {
      audience: 'admin',
      userNames: new Map([['g7', 'Old Reviewer']]),
    });
    expect(out[0].attempts[0]).toEqual(
      expect.objectContaining({ decision: 'REJECTED', reasonText: 'Location mismatch', reviewer: 'Old Reviewer', reviewedAt: '2026-12-03T06:00:00.000Z' }),
    );
  });

  it('an older photo with no decision at all → REPLACED; the live photo without one → PENDING', () => {
    const out = buildPhotoAttemptHistory(cap(2, { w1: 'a2' }), FIELDS, [sub(1, { w1: 'a1' }), sub(2, { w1: 'a2' })], [], { audience: 'admin' });
    expect(out[0].attempts.map((a) => a.decision)).toEqual(['REPLACED', 'PENDING']);
  });

  it('an approved photo carried into a version that was then rejected-all → its latest decision is REJECTED', () => {
    const subs = [sub(1, { w1: 'a1', w2: 'b1' }), sub(2, { w1: 'a1', w2: 'b2' })];
    const events = [
      ev(1, 'PHOTO_APPROVED', { fieldId: 'w1' }),
      ev(1, 'PHOTO_REJECTED', { fieldId: 'w2', reasonCode: 'BLURRY' }),
      ev(2, 'CAPTURE_REJECTED_ALL', { reasonCode: 'INCORRECT_POSM' }),
    ];
    const out = buildPhotoAttemptHistory(cap(2, { w1: 'a1', w2: 'b2' }), FIELDS, subs, events, { audience: 'admin' });
    expect(out[0].attempts).toEqual([
      expect.objectContaining({ version: 1, mediaKey: 'a1', decision: 'REJECTED', reasonText: 'Incorrect POSM', wholeCapture: true, current: true }),
    ]);
  });

  it('imported capture (admin) → reviewer is the old-app label', () => {
    const out = buildPhotoAttemptHistory(cap(1, { w1: 'a1' }), FIELDS, [sub(1, { w1: 'a1' })], [ev(1, 'CAPTURE_APPROVED_ALL')], {
      audience: 'admin',
      imported: true,
    });
    expect(out[0].attempts[0].reviewer).toBe(IMPORTED_REVIEW_ACTOR_LABEL);
  });

  it('a photo field no longer in the form is kept as "Photo" (object values only — a text answer is never a photo)', () => {
    const out = buildPhotoAttemptHistory(
      cap(2, { w1: 'a2' }),
      FIELDS,
      [sub(1, { w1: 'a1', old: { key: 'z1' }, txt: 'hello' }), sub(2, { w1: 'a2' })],
      [],
      { audience: 'admin' },
    );
    expect(out.map((p) => [p.fieldId, p.label])).toEqual([['w1', 'Window'], ['old', 'Photo']]);
  });

  it('a REJECTED photo re-sent unchanged into the next version is NOT shown as rejected there (only approvals carry)', () => {
    const subs = [sub(1, { w2: 'b1' }), sub(2, { w2: 'b1' })];
    const events = [ev(1, 'PHOTO_REJECTED', { fieldId: 'w2', reasonCode: 'BLURRY' })];
    const out = buildPhotoAttemptHistory(cap(2, { w2: 'b1' }), FIELDS, subs, events, { audience: 'sales' });
    expect(out[0].attempts).toEqual([expect.objectContaining({ mediaKey: 'b1', decision: 'PENDING', current: true })]);
  });

  it('legacy version (no event, no snapshot) whose own status is REJECTED → rejected with its own reason columns', () => {
    const subs = [sub(1, { w1: 'a1' }, { status: 'REJECTED', rejectionReasonCode: 'WRONG_OUTLET' }), sub(2, { w1: 'a2' })];
    const out = buildPhotoAttemptHistory(cap(2, { w1: 'a2' }), FIELDS, subs, [], { audience: 'sales' });
    expect(out[0].attempts[0]).toEqual(expect.objectContaining({ decision: 'REJECTED', reasonText: 'Wrong outlet', wholeCapture: true }));
  });

  it('sales audience never gets a photo field unknown to every form (the media check could not serve it)', () => {
    const out = buildPhotoAttemptHistory(cap(1, { w1: 'a1' }), FIELDS, [sub(1, { w1: 'a1', old: { key: 'z1' } })], [], { audience: 'sales' });
    expect(out.map((p) => p.fieldId)).toEqual(['w1']);
  });

  it('no stored versions → the live row is used as the current version', () => {
    const out = buildPhotoAttemptHistory(cap(1, { w1: 'a1' }), FIELDS, [], [], { audience: 'sales' });
    expect(out[0].attempts).toEqual([expect.objectContaining({ version: 1, decision: 'PENDING', current: true })]);
  });
});

describe('buildRejectionPhotos + previousAttemptCounts', () => {
  const reviews = {
    w1: { status: 'APPROVED', reviewedAt: 'x', reviewedByUserId: 'g' },
    w2: { status: 'REJECTED', reasonCode: 'BLURRY', reviewedAt: 'x', reviewedByUserId: 'g' },
  };
  it('CHANGES_REQUESTED → only the rejected photo, with its reason + previous attempt count', () => {
    const out = buildRejectionPhotos(
      { id: 'cap1', status: 'CHANGES_REQUESTED', formValues: { w1: 'a1', w2: 'b3' }, photoReviews: reviews, rejectionReason: null },
      schema,
      [{ formValues: { w1: 'a1', w2: 'b1' } }, { formValues: { w1: 'a1', w2: 'b2' } }, { formValues: { w1: 'a1', w2: 'b3' } }],
    );
    expect(out).toEqual([
      { fieldId: 'w2', label: 'Counter', reason: 'Photo is blurry / unclear', viewPath: '/v1/visibility/captures/media?key=b3&c=cap1', previousAttempts: 2 },
    ]);
  });

  it('REJECTED (whole) → every photo, reason null (shown once) unless a photo has a different one', () => {
    const stamp = { status: 'REJECTED', reasonCode: 'WRONG_OUTLET', reviewedAt: 'x', reviewedByUserId: 'g' };
    const out = buildRejectionPhotos(
      {
        id: 'cap1', status: 'REJECTED', formValues: { w1: 'a1', w2: 'b1' },
        photoReviews: { w1: stamp, w2: { ...stamp, reasonCode: 'BLURRY' } }, rejectionReason: null, rejectionReasonCode: 'WRONG_OUTLET',
      },
      schema,
      [],
    );
    expect(out.map((p) => [p.fieldId, p.reason, p.previousAttempts])).toEqual([
      ['w1', null, 0],
      ['w2', 'Photo is blurry / unclear', 0],
    ]);
  });

  it('SUBMITTED / APPROVED → []; a flagged field without a stored photo is skipped', () => {
    expect(buildRejectionPhotos({ id: 'c', status: 'SUBMITTED', formValues: { w2: 'b' }, photoReviews: reviews, rejectionReason: null }, schema, [])).toEqual([]);
    expect(buildRejectionPhotos({ id: 'c', status: 'CHANGES_REQUESTED', formValues: {}, photoReviews: reviews, rejectionReason: null }, schema, [])).toEqual([]);
  });

  it('previousAttemptCounts counts distinct earlier keys only', () => {
    const m = previousAttemptCounts({ w1: 'a' }, ['w1', 'w2'], [{ formValues: { w1: 'x' } }, { formValues: { w1: 'x' } }, { formValues: { w1: 'a' } }]);
    expect(m.get('w1')).toBe(1);
    expect(m.get('w2')).toBe(0);
  });
});

describe('salesPhotoReviews (sales responses never carry the reviewer id)', () => {
  it('keeps status / reasonCode / reason / reviewedAt only; null stays null; {} stays {}', () => {
    expect(
      salesPhotoReviews({
        w1: { status: 'APPROVED', reviewedAt: 't1', reviewedByUserId: 'g1' },
        w2: { status: 'REJECTED', reasonCode: 'BLURRY', reason: 'dark', reviewedAt: 't2', reviewedByUserId: 'g2' },
        bad: { status: 'NOPE' },
      } as never),
    ).toEqual({
      w1: { status: 'APPROVED', reviewedAt: 't1' },
      w2: { status: 'REJECTED', reasonCode: 'BLURRY', reason: 'dark', reviewedAt: 't2' },
    });
    expect(salesPhotoReviews(null)).toBeNull();
    expect(salesPhotoReviews({} as never)).toEqual({});
  });
});
