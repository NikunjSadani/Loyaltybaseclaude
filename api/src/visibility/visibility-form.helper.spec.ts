/**
 * Unit tests for visibility-form.helper.ts (Visibility POSM capture-form engine).
 *
 * Covers: structural validation (field shapes, camera+instruction+sample-image,
 * at-least-one-camera, GPS-required-when-captureGpsOnSubmit, clause refs), and
 * submit-time validation + projection (hidden-field drop, unknown-key drop,
 * required, type coercion).
 *
 * Run: npx jest src/visibility/visibility-form.helper.spec.ts
 */

import {
  validateFormSchema,
  validateSubmittedValues,
  evaluateVisibleWhen,
  evaluateClause,
  isFieldRequired,
  outletContextValues,
  MEDIA_FIELD_TYPES,
  OUTLET_CONTEXT_FIELD_IDS,
  VisibilityFormSchema,
  FormField,
  requiredCameraFieldIds,
  presentCameraFieldIds,
  gatingCameraFieldIds,
  deriveCaptureStatus,
  PhotoReviews,
  recaptureMissingFields,
  isUnanswered,
} from './visibility-form.helper';

describe('recaptureMissingFields (partial re-capture — fields the earlier capture has no answer for)', () => {
  const f = (id: string, over: Partial<FormField> = {}): FormField =>
    ({ id, type: 'TEXT', label: id, required: false, order: 1, ...over }) as FormField;
  const captureSchema: VisibilityFormSchema = {
    captureGpsOnSubmit: false,
    fields: [
      f('front', { type: 'CAMERA', required: true, order: 1 }),
      f('shelf', { type: 'CAMERA', required: true, order: 2 }),
      f('hasDisplay', { type: 'DROPDOWN', options: ['Yes', 'No'], order: 3 }),
      f('blankOptional', { order: 4 }),
      f('agreed', { type: 'TOGGLE', required: true, order: 5 }),
    ],
  };
  const reviews: PhotoReviews = {
    front: { status: 'APPROVED', reviewedAt: 'x' } as PhotoReviews[string],
    shelf: { status: 'REJECTED', reviewedAt: 'x' } as PhotoReviews[string],
  };
  const prior = { front: 'k/front.jpg', shelf: 'k/shelf.jpg', hasDisplay: 'Yes', agreed: false };

  const withNew = (...extra: FormField[]): VisibilityFormSchema => ({
    captureGpsOnSubmit: false,
    fields: [...captureSchema.fields, ...extra],
  });

  it('lists VISIBLE added fields (incl. optional), in form order; never flagged/approved photos or answered fields', () => {
    const schema = withNew(
      f('newOptional', { order: 7 }),
      f('newCount', { type: 'NUMBER', required: true, order: 6, visibleWhen: { fieldId: 'hasDisplay', op: 'eq', value: 'Yes' } }),
      f('window', { type: 'CAMERA', required: true, order: 8, visibleWhen: { fieldId: '__subProgram__', op: 'eq', value: 'Elite' } }),
      f('detail', { order: 9, requiredWhen: { fieldId: 'newCount', op: 'gt', value: '2' } }),
      f('hiddenNew', { required: true, order: 10, visibleWhen: { fieldId: 'hasDisplay', op: 'eq', value: 'No' } }),
    );
    const res = recaptureMissingFields(schema, prior, reviews, captureSchema, { __subProgram__: 'Elite' });
    expect(res.fields).toEqual([
      { fieldId: 'newCount', reason: 'ADDED' },
      { fieldId: 'newOptional', reason: 'ADDED' },
      { fieldId: 'window', reason: 'ADDED' },
      { fieldId: 'detail', reason: 'ADDED' },
    ]);
    // Only the FIXED earlier answer a clause keys on — never the outlet context or another listed field.
    expect(res.clauseValues).toEqual({ hasDisplay: 'Yes' });
    // The outlet context decides visibility exactly as validation will (an Elite-only photo at another outlet: hidden).
    const other = recaptureMissingFields(schema, prior, reviews, captureSchema, { __subProgram__: 'Privilege' });
    expect(other.fields.map((x) => x.fieldId)).not.toContain('window');
  });

  it('nothing added + every visible required field answered → empty (the no-change case); TOGGLE false is an answer', () => {
    expect(recaptureMissingFields(captureSchema, prior, reviews, captureSchema)).toEqual({ fields: [], clauseValues: {} });
    expect(isUnanswered({ type: 'TOGGLE' }, false)).toBe(false);
    expect(isUnanswered({ type: 'CAMERA' }, { key: '' })).toBe(true);
  });

  it('not-added blank fields: listed only when visible AND effectively required (else the row stays unchanged)', () => {
    const reqWhen = (value: string) => ({
      captureGpsOnSubmit: false,
      fields: [
        ...captureSchema.fields.filter((x) => x.id !== 'blankOptional'),
        f('blankOptional', { order: 4, requiredWhen: { fieldId: 'hasDisplay', op: 'eq', value } }),
      ],
    });
    // requiredWhen TRUE on the earlier answer → required + blank → listed.
    expect(recaptureMissingFields(reqWhen('Yes'), prior, reviews, captureSchema).fields).toEqual([
      { fieldId: 'blankOptional', reason: 'UNANSWERED' },
    ]);
    // requiredWhen FALSE → a correctly-blank optional field → nothing (no recaptureMissing on the row).
    expect(recaptureMissingFields(reqWhen('No'), prior, reviews, captureSchema).fields).toEqual([]);
    // Required but HIDDEN on the earlier answers → nothing.
    const hidden: VisibilityFormSchema = {
      captureGpsOnSubmit: false,
      fields: [
        ...captureSchema.fields.filter((x) => x.id !== 'blankOptional'),
        f('blankOptional', { order: 4, required: true, visibleWhen: { fieldId: 'hasDisplay', op: 'eq', value: 'No' } }),
      ],
    };
    expect(recaptureMissingFields(hidden, prior, reviews, captureSchema).fields).toEqual([]);
  });

  it('a photo clause value is never sent (placeholder); a required blank keyed on a photo is listed', () => {
    const schema: VisibilityFormSchema = {
      captureGpsOnSubmit: false,
      fields: [
        ...captureSchema.fields.filter((x) => x.id !== 'blankOptional'),
        f('blankOptional', { order: 4, required: true, visibleWhen: { fieldId: 'front', op: 'neq', value: '' } }),
      ],
    };
    const res = recaptureMissingFields(schema, prior, reviews, captureSchema);
    expect(res.fields).toEqual([{ fieldId: 'blankOptional', reason: 'UNANSWERED' }]);
    expect(res.clauseValues).toEqual({ front: '[present]' });
  });

  it('a multi-select clause value is sent EXACTLY as the server compares it (String(array)), so `contains` agrees', () => {
    const cs: VisibilityFormSchema = {
      captureGpsOnSubmit: false,
      fields: [...captureSchema.fields, f('brands', { type: 'MULTI_SELECT', options: ['Almond', 'Rose'], order: 6 })],
    };
    const schema: VisibilityFormSchema = {
      captureGpsOnSubmit: false,
      fields: [
        ...cs.fields,
        f('roseCount', { type: 'NUMBER', required: true, order: 7, visibleWhen: { fieldId: 'brands', op: 'contains', value: 'Rose' } }),
      ],
    };
    const p = { ...prior, brands: ['Almond', 'Rose'] };
    const res = recaptureMissingFields(schema, p, reviews, cs);
    expect(res.fields).toEqual([{ fieldId: 'roseCount', reason: 'ADDED' }]);
    // Sent as an ARRAY (2026-12-15, so `in` keeps any-element semantics); String(it) === 'Almond,Rose' as before.
    expect(res.clauseValues).toEqual({ brands: ['Almond', 'Rose'] });
    expect(String(res.clauseValues.brands)).toBe('Almond,Rose');
    // The phone's evaluation on the sent value === the server's on the stored array.
    expect(evaluateClause({ fieldId: 'brands', op: 'contains', value: 'Rose' }, res.clauseValues)).toBe(
      evaluateClause({ fieldId: 'brands', op: 'contains', value: 'Rose' }, p),
    );
  });

  it('kept photos: an unreviewed photo breaking a tightened rule, or a non-photo value in a re-typed CAMERA field, is INVALID; an APPROVED one never', () => {
    const geo = { lat: 12.9, lng: 77.5, accuracy: 45 };
    const schema: VisibilityFormSchema = {
      captureGpsOnSubmit: false,
      fields: [
        f('front', { type: 'CAMERA', required: true, order: 1, gpsMaxAccuracy: 20 }),
        f('shelf', { type: 'CAMERA', required: true, order: 2 }),
        f('kept', { type: 'CAMERA', required: false, order: 3, gpsMaxAccuracy: 20 }),
        f('retyped', { type: 'CAMERA', required: false, order: 4 }),
        f('fine', { type: 'CAMERA', required: false, order: 5, gpsMaxAccuracy: 50 }),
      ],
    };
    const p = {
      front: { key: 'visibility-media/t1/front.jpg', geo }, // APPROVED — never re-judged
      shelf: 'visibility-media/t1/shelf.jpg', // REJECTED — a flagged re-take, not listed
      kept: { key: 'visibility-media/t1/kept.jpg', geo }, // unreviewed, now too imprecise
      retyped: 'a typed answer', // was TEXT
      fine: { key: 'visibility-media/t1/fine.jpg', geo },
    };
    expect(recaptureMissingFields(schema, p, reviews, schema).fields).toEqual([
      { fieldId: 'kept', reason: 'INVALID' },
      { fieldId: 'retyped', reason: 'INVALID' },
    ]);
  });

  it('an earlier answer that no longer fits the field (option removed) is offered as INVALID', () => {
    const schema: VisibilityFormSchema = {
      captureGpsOnSubmit: false,
      fields: captureSchema.fields.map((x) => (x.id === 'hasDisplay' ? { ...x, options: ['Y', 'N'] } : x)),
    };
    expect(recaptureMissingFields(schema, prior, reviews, captureSchema).fields).toEqual([
      { fieldId: 'hasDisplay', reason: 'INVALID' },
    ]);
  });
});

const cameraField = (over: Partial<FormField> = {}): FormField => ({
  id: 'photo',
  type: 'CAMERA',
  label: 'Shelf photo',
  required: true,
  order: 1,
  ...over,
});

const gpsField = (over: Partial<FormField> = {}): FormField => ({
  id: 'geo',
  type: 'GPS_POINT',
  label: 'Location',
  required: false,
  order: 2,
  ...over,
});

describe('validateFormSchema', () => {
  it('accepts a minimal valid form (one camera field, no gps-on-submit)', () => {
    const schema = { captureGpsOnSubmit: false, fields: [cameraField()] };
    expect(validateFormSchema(schema)).toEqual([]);
  });

  it('accepts a camera field with instruction + sampleImageKey', () => {
    const schema = {
      captureGpsOnSubmit: false,
      fields: [
        cameraField({
          instruction: 'Shoot the full shelf head-on',
          sampleImageKey: 'visibility-media/deoleo/2026-07/sample.jpg',
        }),
      ],
    };
    expect(validateFormSchema(schema)).toEqual([]);
  });

  it('rejects a non-string instruction / sampleImageKey', () => {
    const schema = {
      captureGpsOnSubmit: false,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fields: [cameraField({ instruction: 42 as any, sampleImageKey: {} as any })],
    };
    const errs = validateFormSchema(schema);
    expect(errs.some((e) => e.includes('instruction must be a string'))).toBe(true);
    expect(errs.some((e) => e.includes('sampleImageKey must be a string'))).toBe(true);
  });

  it('requires at least one CAMERA field', () => {
    const schema = {
      captureGpsOnSubmit: false,
      fields: [{ id: 't', type: 'TEXT', label: 'Notes', required: false, order: 1 }],
    };
    expect(validateFormSchema(schema)).toContain(
      'The visibility form must have at least one CAMERA (photo) field.',
    );
  });

  it('requires a GPS_POINT field when captureGpsOnSubmit is true', () => {
    const schema = { captureGpsOnSubmit: true, fields: [cameraField()] };
    const errs = validateFormSchema(schema);
    expect(errs.some((e) => e.includes('no GPS_POINT field'))).toBe(true);
  });

  it('accepts a form with NO GPS_POINT field whose photos carry their own location (geotag + geoFenceRequired)', () => {
    const schema = {
      captureGpsOnSubmit: false,
      fields: [
        cameraField({ id: 'w1', geotag: true, geoFenceRequired: true }),
        cameraField({ id: 'w2', order: 2, required: false, geotag: true, geoFenceRequired: true }),
      ],
    };
    expect(validateFormSchema(schema)).toEqual([]);
  });

  it('accepts captureGpsOnSubmit:true when a GPS_POINT field is present', () => {
    const schema = { captureGpsOnSubmit: true, fields: [cameraField(), gpsField()] };
    expect(validateFormSchema(schema)).toEqual([]);
  });

  it('rejects an empty fields array', () => {
    expect(validateFormSchema({ captureGpsOnSubmit: false, fields: [] })).toContain(
      'The visibility form must have at least one field.',
    );
  });

  it('rejects a non-boolean captureGpsOnSubmit', () => {
    const schema = { captureGpsOnSubmit: 'yes', fields: [cameraField()] };
    expect(validateFormSchema(schema)).toContain('formSchema.captureGpsOnSubmit must be a boolean.');
  });

  it('rejects duplicate field ids', () => {
    const schema = {
      captureGpsOnSubmit: false,
      fields: [cameraField({ id: 'dup' }), cameraField({ id: 'dup', order: 2 })],
    };
    expect(validateFormSchema(schema).some((e) => e.includes('duplicate field id'))).toBe(true);
  });

  it('requires options on a DROPDOWN', () => {
    const schema = {
      captureGpsOnSubmit: false,
      fields: [
        cameraField(),
        { id: 'cond', type: 'DROPDOWN', label: 'Condition', required: true, order: 2 },
      ],
    };
    expect(validateFormSchema(schema).some((e) => e.includes('must have at least one option'))).toBe(
      true,
    );
  });

  it('rejects a visibleWhen clause that references an unknown / self field', () => {
    const selfRef = {
      captureGpsOnSubmit: false,
      fields: [cameraField({ visibleWhen: { fieldId: 'photo', op: 'eq', value: 'x' } })],
    };
    expect(validateFormSchema(selfRef).some((e) => e.includes('cannot depend on itself'))).toBe(true);

    const unknownRef = {
      captureGpsOnSubmit: false,
      fields: [cameraField({ visibleWhen: { fieldId: 'nope', op: 'eq', value: 'x' } })],
    };
    expect(validateFormSchema(unknownRef).some((e) => e.includes('unknown field id'))).toBe(true);
  });

  it('exposes CAMERA in MEDIA_FIELD_TYPES', () => {
    expect(MEDIA_FIELD_TYPES.has('CAMERA')).toBe(true);
    expect(MEDIA_FIELD_TYPES.has('GPS_POINT')).toBe(false);
  });

  // ── Design B: outlet-attribute condition sources (`__subProgram__`) ──────────
  it('ACCEPTS a requiredWhen clause whose fieldId is the reserved __subProgram__', () => {
    const schema = {
      captureGpsOnSubmit: false,
      fields: [
        cameraField({ id: 'photo1' }),
        cameraField({
          id: 'photo2',
          order: 2,
          required: false,
          requiredWhen: { fieldId: '__subProgram__', op: 'eq', value: 'GOLD' },
          visibleWhen: { fieldId: '__subProgram__', op: 'eq', value: 'GOLD' },
        }),
      ],
    };
    expect(validateFormSchema(schema)).toEqual([]);
  });

  it('still REJECTS an unknown NON-reserved clause fieldId', () => {
    const schema = {
      captureGpsOnSubmit: false,
      fields: [
        cameraField(),
        cameraField({
          id: 'photo2',
          order: 2,
          requiredWhen: { fieldId: '__notReserved__', op: 'eq', value: 'x' },
        }),
      ],
    };
    expect(validateFormSchema(schema).some((e) => e.includes('unknown field id'))).toBe(true);
  });

  it('REJECTS a real field that declares a reserved outlet-attribute id', () => {
    const schema = {
      captureGpsOnSubmit: false,
      fields: [cameraField(), cameraField({ id: '__subProgram__', order: 2 })],
    };
    expect(validateFormSchema(schema).some((e) => e.includes('reserved'))).toBe(true);
  });

  it('REJECTS any double-underscore-wrapped field id (reserved namespace), not just the known set', () => {
    const schema = {
      captureGpsOnSubmit: false,
      fields: [cameraField(), cameraField({ id: '__foo__', order: 2 })],
    };
    expect(validateFormSchema(schema).some((e) => e.includes('reserved'))).toBe(true);
  });

  it('exposes __subProgram__ as a reserved outlet-context id', () => {
    expect((OUTLET_CONTEXT_FIELD_IDS as readonly string[]).includes('__subProgram__')).toBe(true);
  });
});

describe('outletContextValues + injected clause evaluation (Design B)', () => {
  it('outletContextValues trims programCategory → __subProgram__ and programName → __program__ (blank when null)', () => {
    expect(outletContextValues({ programCategory: '  GOLD  ', programName: ' TOT ' })).toEqual({ __subProgram__: 'GOLD', __program__: 'TOT' });
    expect(outletContextValues({ programCategory: null, programName: null })).toEqual({ __subProgram__: '', __program__: '' });
    expect(outletContextValues({})).toEqual({ __subProgram__: '', __program__: '' });
  });

  it('exposes __program__ as a reserved outlet-context id', () => {
    expect([...OUTLET_CONTEXT_FIELD_IDS]).toEqual(['__subProgram__', '__program__']);
  });

  it('evaluateClause toggles on an injected __subProgram__ value', () => {
    const clause = { fieldId: '__subProgram__', op: 'eq', value: 'GOLD' } as const;
    expect(evaluateClause(clause, { __subProgram__: 'GOLD' })).toBe(true);
    expect(evaluateClause(clause, { __subProgram__: 'SILVER' })).toBe(false);
    expect(evaluateClause(clause, {})).toBe(false); // blank/missing → false
  });

  it('isFieldRequired honours a requiredWhen keyed on the injected __subProgram__', () => {
    const photo2: FormField = {
      id: 'photo2',
      type: 'CAMERA',
      label: '2nd photo',
      required: false,
      order: 2,
      requiredWhen: { fieldId: '__subProgram__', op: 'eq', value: 'GOLD' },
    };
    expect(isFieldRequired(photo2, { __subProgram__: 'GOLD' })).toBe(true);
    expect(isFieldRequired(photo2, { __subProgram__: 'SILVER' })).toBe(false);
    expect(isFieldRequired(photo2, {})).toBe(false);
  });

  it('evaluateVisibleWhen hides a visibleWhen-__subProgram__ field for a non-matching outlet', () => {
    const photo2: FormField = {
      id: 'photo2',
      type: 'CAMERA',
      label: '2nd photo',
      required: false,
      order: 2,
      visibleWhen: { fieldId: '__subProgram__', op: 'eq', value: 'GOLD' },
    };
    expect(evaluateVisibleWhen(photo2, { __subProgram__: 'GOLD' })).toBe(true);
    expect(evaluateVisibleWhen(photo2, { __subProgram__: 'SILVER' })).toBe(false);
  });
});

describe('"is one of" (op in) — evaluation, validation, Bajaj Photo-2 form', () => {
  const inClause = (fieldId: string, values: string[]) => ({ fieldId, op: 'in' as const, value: '', values });

  it('matches any listed value, normalised (trim / collapsed spaces / case-insensitive)', () => {
    const c = inClause('__subProgram__', ['Privilege', 'TOT']);
    expect(evaluateClause(c, { __subProgram__: 'Privilege' })).toBe(true);
    expect(evaluateClause(c, { __subProgram__: 'TOT' })).toBe(true);
    expect(evaluateClause(c, { __subProgram__: '  tot ' })).toBe(true);
    expect(evaluateClause(inClause('x', ['Super  Star']), { x: 'super star' })).toBe(true);
    expect(evaluateClause(c, { __subProgram__: 'Elite' })).toBe(false);
    expect(evaluateClause(c, { __subProgram__: '' })).toBe(false); // blank never matches
    expect(evaluateClause(c, {})).toBe(false);
    // Malformed at runtime (no list) → false, never a throw.
    expect(evaluateClause({ fieldId: 'x', op: 'in', value: 'a' }, { x: 'a' })).toBe(false);
  });

  it('leaves the existing ops exact (eq is NOT normalised — saved forms keep their meaning)', () => {
    expect(evaluateClause({ fieldId: 'x', op: 'eq', value: 'TOT' }, { x: 'tot' })).toBe(false);
    expect(evaluateClause({ fieldId: '__subProgram__', op: 'eq', value: 'TOT' }, { __subProgram__: 'tot' })).toBe(false);
  });

  it('`is` / `is not` on the NEW __program__ source compare normalised', () => {
    expect(evaluateClause({ fieldId: '__program__', op: 'eq', value: 'TOT' }, { __program__: ' tot ' })).toBe(true);
    expect(evaluateClause({ fieldId: '__program__', op: 'neq', value: 'TOT' }, { __program__: 'Tot' })).toBe(false);
    expect(evaluateClause({ fieldId: '__program__', op: 'neq', value: 'TOT' }, { __program__: 'Unnati' })).toBe(true);
  });

  it('MULTI_SELECT source: `in` matches when ANY selected element is listed (2+ ticked included)', () => {
    const c = inClause('brands', ['Rose', 'Lily']);
    expect(evaluateClause(c, { brands: ['Tulip', 'rose'] })).toBe(true);
    expect(evaluateClause(c, { brands: ['Rose', 'Lily'] })).toBe(true);
    expect(evaluateClause(c, { brands: ['Tulip', 'Daisy'] })).toBe(false);
    expect(evaluateClause(c, { brands: [] })).toBe(false);
    expect(evaluateClause(c, { brands: [null, ''] })).toBe(false);
  });

  it('partial re-take: a multi-select clause value is carried as an ARRAY so the phone keeps any-element `in`', () => {
    const captureSchema: VisibilityFormSchema = {
      captureGpsOnSubmit: false,
      fields: [
        { id: 'brands', type: 'MULTI_SELECT', label: 'Brands', required: true, order: 1, options: ['Rose', 'Lily', 'Tulip'] },
        cameraField({ id: 'p1', order: 2 }),
      ],
    };
    const form: VisibilityFormSchema = {
      captureGpsOnSubmit: false,
      fields: [...captureSchema.fields, cameraField({ id: 'p2', order: 3, visibleWhen: inClause('brands', ['Lily']) })],
    };
    const prior = { brands: ['Rose', 'Lily'], p1: 'visibility-media/t/a.jpg' };
    const reviews = { p1: { status: 'REJECTED', reviewedAt: 'x' } as PhotoReviews[string] } as PhotoReviews;
    const res = recaptureMissingFields(form, prior, reviews, captureSchema);
    expect(res.fields).toEqual([{ fieldId: 'p2', reason: 'ADDED' }]);
    expect(res.clauseValues).toEqual({ brands: ['Rose', 'Lily'] });
    // The phone evaluates against clauseValues exactly as the server did against the stored answer…
    expect(evaluateClause(inClause('brands', ['Lily']), res.clauseValues)).toBe(true);
    // …and String(array) is unchanged for the string ops.
    expect(evaluateClause({ fieldId: 'brands', op: 'contains', value: 'Lily' }, res.clauseValues)).toBe(
      evaluateClause({ fieldId: 'brands', op: 'contains', value: 'Lily' }, prior),
    );
  });

  // The Bajaj case: Photo 2 visible for sub-programme Privilege OR TOT; a second form keys on the PROGRAMME.
  const bajajForm = (clause: FormField['visibleWhen']): VisibilityFormSchema => ({
    captureGpsOnSubmit: false,
    fields: [
      cameraField({ id: 'p1', label: 'Photo 1', order: 1 }),
      cameraField({ id: 'p2', label: 'Photo 2', order: 2, visibleWhen: clause }),
    ],
  });

  it('a Bajaj-like form (Photo 2 visibleWhen __subProgram__ in [Privilege, TOT]) validates and requires Photo 2 only there', () => {
    const form = bajajForm(inClause('__subProgram__', ['Privilege', 'TOT']));
    expect(validateFormSchema(form)).toEqual([]);
    const at = (programCategory: string, programName = 'Unnati') => ({
      p1: 'visibility-media/t/a.jpg',
      ...outletContextValues({ programCategory, programName }),
    });
    expect(requiredCameraFieldIds(form, at('Privilege')).sort()).toEqual(['p1', 'p2']);
    expect(requiredCameraFieldIds(form, at('TOT')).sort()).toEqual(['p1', 'p2']);
    expect(requiredCameraFieldIds(form, at('Elite'))).toEqual(['p1']);
    // Submit-time: missing Photo 2 at a TOT outlet is refused; at Elite it is not asked (and dropped if sent).
    expect(validateSubmittedValues(form, at('TOT')).errorFieldIds).toContain('p2');
    expect(validateSubmittedValues(form, at('Elite')).errors).toEqual([]);
  });

  it('a __program__ clause (TOT stored as the PROGRAMME) works the same way', () => {
    const form = bajajForm(inClause('__program__', ['TOT']));
    expect(validateFormSchema(form)).toEqual([]);
    const ctx = (programName: string | null) => outletContextValues({ programCategory: 'Elite', programName });
    expect(requiredCameraFieldIds(form, { p1: 'k', ...ctx('TOT') }).sort()).toEqual(['p1', 'p2']);
    expect(requiredCameraFieldIds(form, { p1: 'k', ...ctx('Unnati') })).toEqual(['p1']);
    expect(requiredCameraFieldIds(form, { p1: 'k', ...ctx(null) })).toEqual(['p1']);
  });

  it('partial re-capture: an added Photo 2 under an `in` clause is listed only for matching outlets', () => {
    const captureSchema: VisibilityFormSchema = { captureGpsOnSubmit: false, fields: [cameraField({ id: 'p1', order: 1 })] };
    const form = bajajForm(inClause('__subProgram__', ['Privilege', 'TOT']));
    const prior = { p1: 'visibility-media/t/a.jpg' };
    const reviews = { p1: { status: 'REJECTED', reviewedAt: 'x' } as PhotoReviews[string] } as PhotoReviews;
    const tot = recaptureMissingFields(form, prior, reviews, captureSchema, outletContextValues({ programCategory: 'tot' }));
    expect(tot.fields).toEqual([{ fieldId: 'p2', reason: 'ADDED' }]);
    expect(tot.clauseValues).toEqual({}); // outlet-context sources are live on the phone, never sent
    const elite = recaptureMissingFields(form, prior, reviews, captureSchema, outletContextValues({ programCategory: 'Elite' }));
    expect(elite.fields).toEqual([]);
  });

  it('REJECTS malformed `in` clauses with a clear message', () => {
    const errs = (clause: unknown) => validateFormSchema(bajajForm(clause as FormField['visibleWhen']));
    expect(errs({ fieldId: '__subProgram__', op: 'in', value: '' })).toEqual([
      expect.stringContaining('"is one of" needs a list of at least one value'),
    ]);
    expect(errs(inClause('__subProgram__', []))[0]).toContain('needs a list of at least one value');
    expect(errs({ fieldId: '__subProgram__', op: 'in', value: '', values: 'Privilege,TOT' })[0]).toContain('needs a list');
    expect(errs(inClause('__subProgram__', ['Privilege', '  ']))[0]).toContain('must be non-empty text');
    expect(errs({ fieldId: '__subProgram__', op: 'in', value: '', values: ['A', 3] })[0]).toContain('must be non-empty text');
    expect(errs(inClause('__subProgram__', ['TOT', ' tot ']))[0]).toContain('lists "tot" more than once');
    expect(errs(inClause('__subProgram__', Array.from({ length: 101 }, (_, i) => `v${i}`)))[0]).toContain('at most 100');
    // A stray list on another op is refused (it would otherwise be silently ignored).
    expect(errs({ fieldId: '__subProgram__', op: 'eq', value: 'TOT', values: ['TOT'] })[0]).toContain(
      'values is only allowed with the "is one of" (in) operator',
    );
    // requiredWhen is validated the same way.
    const rw = validateFormSchema({
      captureGpsOnSubmit: false,
      fields: [cameraField({ id: 'p1' }), cameraField({ id: 'p2', order: 2, required: false, requiredWhen: inClause('__program__', []) })],
    });
    expect(rw[0]).toContain('requiredWhen "is one of" needs a list');
  });

  it('every existing clause shape still validates unchanged (no `values` key needed)', () => {
    for (const op of ['eq', 'neq', 'gt', 'lt', 'contains'] as const) {
      expect(validateFormSchema(bajajForm({ fieldId: '__subProgram__', op, value: 'X' }))).toEqual([]);
    }
  });
});

describe('validateSubmittedValues', () => {
  const schema: VisibilityFormSchema = {
    captureGpsOnSubmit: true,
    fields: [
      cameraField(),
      gpsField(),
      {
        id: 'cond',
        type: 'DROPDOWN',
        label: 'POSM condition',
        required: true,
        order: 3,
        options: ['Good', 'Damaged', 'Missing'],
      },
      {
        id: 'reason',
        type: 'TEXT',
        label: 'Damage reason',
        required: true,
        order: 4,
        visibleWhen: { fieldId: 'cond', op: 'eq', value: 'Damaged' },
      },
    ],
  };

  it('projects only visible, known fields (drops unknown keys)', () => {
    const res = validateSubmittedValues(schema, {
      photo: 'visibility-media/t/a.jpg',
      geo: { lat: 1, lng: 2 },
      cond: 'Good',
      injected: 'evil',
    });
    expect(res.errors).toEqual([]);
    expect(res.values).toEqual({
      photo: 'visibility-media/t/a.jpg',
      geo: { lat: 1, lng: 2 },
      cond: 'Good',
    });
    expect('injected' in res.values).toBe(false);
    // `reason` is hidden while cond !== 'Damaged' → never persisted.
    expect('reason' in res.values).toBe(false);
  });

  it('requires a conditionally-visible field once its clause is satisfied', () => {
    const res = validateSubmittedValues(schema, {
      photo: 'k',
      geo: { lat: 12.9, lng: 77.5 },
      cond: 'Damaged',
      // reason omitted
    });
    expect(res.errors.some((e) => e.includes('Damage reason'))).toBe(true);
  });

  it('keeps a conditionally-visible field when supplied', () => {
    const res = validateSubmittedValues(schema, {
      photo: 'k',
      geo: { lat: 12.9, lng: 77.5 },
      cond: 'Damaged',
      reason: 'Torn banner',
    });
    expect(res.errors).toEqual([]);
    expect(res.values.reason).toBe('Torn banner');
  });

  it('flags a missing required camera field', () => {
    const res = validateSubmittedValues(schema, { geo: { lat: 12.9, lng: 77.5 }, cond: 'Good' });
    expect(res.errors.some((e) => e.includes('Shelf photo'))).toBe(true);
  });

  it('accepts a GPS_POINT value supplied as a JSON string', () => {
    const res = validateSubmittedValues(schema, {
      photo: 'k',
      geo: JSON.stringify({ lat: 12.9, lng: 77.5 }),
      cond: 'Good',
    });
    expect(res.errors).toEqual([]);
  });

  it('rejects a present-but-unparseable GPS_POINT value (400, not a silent empty geo)', () => {
    const res = validateSubmittedValues(schema, { photo: 'k', geo: 'not-a-fix', cond: 'Good' });
    expect(res.errors.some((e) => e.includes('valid GPS location'))).toBe(true);
  });

  it('rejects an out-of-range GPS_POINT value (lat/lng outside Earth bounds)', () => {
    const res = validateSubmittedValues(schema, {
      photo: 'k',
      geo: { lat: 999, lng: 77.5 },
      cond: 'Good',
    });
    expect(res.errors.some((e) => e.includes('valid GPS location'))).toBe(true);
  });

  it('errors on a REQUIRED but missing GPS_POINT field', () => {
    const requiredGpsSchema: VisibilityFormSchema = {
      captureGpsOnSubmit: true,
      fields: [cameraField(), gpsField({ required: true })],
    };
    const res = validateSubmittedValues(requiredGpsSchema, { photo: 'k' /* geo omitted */ });
    expect(res.errors.some((e) => e.includes('Location') && e.includes('required'))).toBe(true);
  });

  it('rejects an out-of-list dropdown selection', () => {
    const res = validateSubmittedValues(schema, {
      photo: 'k',
      geo: { lat: 12.9, lng: 77.5 },
      cond: 'Sideways',
    });
    expect(res.errors.some((e) => e.includes('invalid selection'))).toBe(true);
  });

  it('evaluateVisibleWhen + isFieldRequired agree with the projection', () => {
    const reason = schema.fields[3];
    expect(evaluateVisibleWhen(reason, { cond: 'Good' })).toBe(false);
    expect(evaluateVisibleWhen(reason, { cond: 'Damaged' })).toBe(true);
    expect(isFieldRequired(reason, { cond: 'Damaged' })).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Per-photo review — CAMERA sets + derived status (VISIBILITY-PER-PHOTO-APPROVAL)
// ─────────────────────────────────────────────────────────────────────────────
describe('per-photo review helpers', () => {
  const twoRequired: VisibilityFormSchema = {
    captureGpsOnSubmit: false,
    fields: [
      { id: 'front', type: 'CAMERA', label: 'Front', required: true, order: 1 },
      { id: 'shelf', type: 'CAMERA', label: 'Shelf', required: true, order: 2 },
      { id: 'note', type: 'TEXT', label: 'Note', required: false, order: 3 },
    ],
  };

  const vals = { front: 'visibility-media/t1/a.jpg', shelf: 'visibility-media/t1/b.jpg' };

  it('requiredCameraFieldIds returns the required, visible CAMERA fields only', () => {
    expect(requiredCameraFieldIds(twoRequired, vals).sort()).toEqual(['front', 'shelf']);
  });

  it('presentCameraFieldIds returns CAMERA fields that hold a submitted photo', () => {
    expect(presentCameraFieldIds(twoRequired, { front: 'visibility-media/t1/a.jpg' })).toEqual(['front']);
  });

  it('a conditionally-required CAMERA field only gates when its clause is active (outlet context)', () => {
    const condForm: VisibilityFormSchema = {
      captureGpsOnSubmit: false,
      fields: [
        { id: 'p1', type: 'CAMERA', label: 'P1', required: true, order: 1 },
        {
          id: 'p2',
          type: 'CAMERA',
          label: 'P2',
          required: false,
          order: 2,
          requiredWhen: { fieldId: '__subProgram__', op: 'eq', value: 'X' },
          visibleWhen: { fieldId: '__subProgram__', op: 'eq', value: 'X' },
        },
      ],
    };
    // Outlet not in sub-program X → only p1 gates.
    expect(requiredCameraFieldIds(condForm, { p1: 'k', __subProgram__: 'Y' })).toEqual(['p1']);
    // Outlet in sub-program X → both gate.
    expect(requiredCameraFieldIds(condForm, { p1: 'k', p2: 'k', __subProgram__: 'X' }).sort()).toEqual(['p1', 'p2']);
  });

  it('deriveCaptureStatus: all approved → APPROVED', () => {
    const reviews: PhotoReviews = {
      front: { status: 'APPROVED', reviewedAt: 'x', reviewedByUserId: 'a' },
      shelf: { status: 'APPROVED', reviewedAt: 'x', reviewedByUserId: 'a' },
    };
    expect(deriveCaptureStatus(['front', 'shelf'], reviews)).toBe('APPROVED');
  });

  it('deriveCaptureStatus: any rejected → CHANGES_REQUESTED', () => {
    const reviews: PhotoReviews = {
      front: { status: 'APPROVED', reviewedAt: 'x', reviewedByUserId: 'a' },
      shelf: { status: 'REJECTED', reasonCode: 'BLURRY', reviewedAt: 'x', reviewedByUserId: 'a' },
    };
    expect(deriveCaptureStatus(['front', 'shelf'], reviews)).toBe('CHANGES_REQUESTED');
  });

  it('deriveCaptureStatus: some pending, none rejected → SUBMITTED (window not satisfied)', () => {
    const reviews: PhotoReviews = {
      front: { status: 'APPROVED', reviewedAt: 'x', reviewedByUserId: 'a' },
    };
    expect(deriveCaptureStatus(['front', 'shelf'], reviews)).toBe('SUBMITTED');
  });

  it('deriveCaptureStatus: an empty gating set never derives APPROVED', () => {
    expect(deriveCaptureStatus([], {})).toBe('SUBMITTED');
  });

  it('deriveCaptureStatus: a REJECTED OPTIONAL (non-gating) photo still forces CHANGES_REQUESTED (M1)', () => {
    // "front" is the only required (gating) field and is approved; "extra" is an optional photo the
    // reviewer rejected — it is NOT in the gating set but must still block APPROVED.
    const reviews: PhotoReviews = {
      front: { status: 'APPROVED', reviewedAt: 'x', reviewedByUserId: 'a' },
      extra: { status: 'REJECTED', reasonCode: 'BLURRY', reviewedAt: 'x', reviewedByUserId: 'a' },
    };
    expect(deriveCaptureStatus(['front'], reviews)).toBe('CHANGES_REQUESTED');
  });

  it('gatingCameraFieldIds falls back to present photos when no CAMERA field is required', () => {
    const allOptional: VisibilityFormSchema = {
      captureGpsOnSubmit: false,
      fields: [{ id: 'opt', type: 'CAMERA', label: 'Opt', required: false, order: 1 }],
    };
    expect(gatingCameraFieldIds(allOptional, { opt: 'visibility-media/t1/o.jpg' })).toEqual(['opt']);
  });
});

// ─── applicableCameraFields (prod bug 2026-11-19: hidden conditional fence photo → "Unverifiable") ───
import { applicableCameraFields } from './visibility-form.helper';

describe('applicableCameraFields', () => {
  const privilegeOnly = { fieldId: '__subProgram__', op: 'eq' as const, value: 'Privilege' };
  const bajajForm: VisibilityFormSchema = {
    fields: [
      cameraField({ id: 'wtk11hn', label: 'Window 1', required: true, geotag: true, geoFenceRequired: true }),
      { id: 'g1', type: 'GPS_POINT', label: 'Geo tag 1', required: false, order: 2 } as FormField,
      cameraField({ id: 'np9d0cc', label: 'Window 2', required: false, geotag: true, geoFenceRequired: true, visibleWhen: privilegeOnly, requiredWhen: privilegeOnly }),
      cameraField({ id: 'opt', label: 'Optional extra', required: false, geotag: true, geoFenceRequired: true }),
    ],
  } as VisibilityFormSchema;
  const fence = (f: FormField) => f.geoFenceRequired === true;
  const photo = { key: 'k', geo: { lat: 12.9, lng: 77.5 } };
  const ids = (ctx: string, v: Record<string, unknown>) =>
    applicableCameraFields(bajajForm, { ...v, ...outletContextValues({ programCategory: ctx }) }, fence).map((f) => f.id);

  it('Elite / Unnati outlet: the Privilege-only Window 2 does not apply; an optional empty slot is skipped', () => {
    expect(ids('Elite', { wtk11hn: photo })).toEqual(['wtk11hn']);
    expect(ids('Unnati', { wtk11hn: photo })).toEqual(['wtk11hn']);
  });

  it('Privilege outlet: Window 2 applies (required by requiredWhen) even when empty — the required rule still bites', () => {
    expect(ids('Privilege', { wtk11hn: photo })).toEqual(['wtk11hn', 'np9d0cc']);
  });

  it('a visible optional slot WITH a photo applies', () => {
    expect(ids('Elite', { wtk11hn: photo, opt: photo })).toEqual(['wtk11hn', 'opt']);
  });
});

describe('applicableCameraFields — chained condition (audit #3: same map as validation)', () => {
  // B (text) only shows for Privilege; photo A shows / is required when B == 'x'. At an Elite outlet B is hidden, but
  // validation evaluates A's clause on the RAW submitted map (B = 'x' was sent) → A is visible + required there.
  const schema: VisibilityFormSchema = {
    fields: [
      { id: 'B', type: 'TEXT', label: 'B', required: false, order: 1, visibleWhen: { fieldId: '__subProgram__', op: 'eq', value: 'Privilege' } } as FormField,
      cameraField({ id: 'A', label: 'A', required: false, geoFenceRequired: true, visibleWhen: { fieldId: 'B', op: 'eq', value: 'x' }, requiredWhen: { fieldId: 'B', op: 'eq', value: 'x' } }),
    ],
  } as VisibilityFormSchema;
  const raw = { B: 'x', A: { key: 'k', geo: { lat: 12.9, lng: 77.5 } } };
  const ctx = outletContextValues({ programCategory: 'Elite' });

  it('validation treats A as visible + required on the raw map (chained clause)', () => {
    const { errors, values } = validateSubmittedValues(schema, { ...raw, ...ctx });
    expect(errors).toEqual([]);
    expect(values).toHaveProperty('A');
    expect(values).not.toHaveProperty('B'); // B projected out (hidden)
  });

  it('applicability evaluated on the SAME raw map keeps A (on the projected map it would wrongly drop it)', () => {
    const { values } = validateSubmittedValues(schema, { ...raw, ...ctx });
    const fence = (f: FormField) => f.geoFenceRequired === true;
    expect(applicableCameraFields(schema, { ...raw, ...ctx }, fence, values).map((f) => f.id)).toEqual(['A']);
    expect(applicableCameraFields(schema, { ...values, ...ctx }, fence).map((f) => f.id)).toEqual([]); // the old, mismatching map
  });
});
