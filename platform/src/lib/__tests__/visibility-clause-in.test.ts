// @vitest-environment node
/**
 * "is one of" (op `in`) + the `__program__` outlet-context source — the PHONE side of the clause engine.
 * MUST agree with the api evaluateClause (api/src/visibility/visibility-form.helper.spec.ts, same cases): the
 * partial re-take and the submit gate both depend on the phone and server deciding the same photo.
 */
import { describe, it, expect } from 'vitest';
import {
  evaluateClause,
  isFieldVisible,
  isFieldRequired,
  outletContextValues,
  normaliseClauseValue,
  OUTLET_CONTEXT_FIELD_IDS,
  VISIBLE_WHEN_OPS,
  type VisibilityFormField,
  type VisibleWhen,
} from '@/lib/visibility-types';
import { guideShownFieldIds } from '@/components/visibility/GuideExpectation';

const inClause = (fieldId: string, values: string[]): VisibleWhen => ({ fieldId, op: 'in', value: '', values });

describe('op `in` — evaluation (parity with the api)', () => {
  it('is offered as an operator, and `__program__` as an outlet source', () => {
    expect(VISIBLE_WHEN_OPS).toContain('in');
    expect([...OUTLET_CONTEXT_FIELD_IDS]).toEqual(['__subProgram__', '__program__']);
  });

  // [source value, listed values, expected] — identical table to the api spec's cases.
  const cases: Array<[unknown, string[], boolean]> = [
    ['Privilege', ['Privilege', 'TOT'], true],
    ['TOT', ['Privilege', 'TOT'], true],
    ['  tot ', ['Privilege', 'TOT'], true],
    ['super star', ['Super  Star'], true],
    ['Elite', ['Privilege', 'TOT'], false],
    ['', ['Privilege', 'TOT'], false],
    [undefined, ['Privilege', 'TOT'], false],
    [null, ['Privilege'], false],
  ];
  it.each(cases)('%j in %j → %s', (raw, values, expected) => {
    expect(evaluateClause(inClause('x', values), { x: raw })).toBe(expected);
  });

  it('a malformed clause (no list) is false, never a throw; eq stays exact', () => {
    expect(evaluateClause({ fieldId: 'x', op: 'in', value: 'a' }, { x: 'a' })).toBe(false);
    expect(evaluateClause({ fieldId: 'x', op: 'eq', value: 'TOT' }, { x: 'tot' })).toBe(false);
    expect(evaluateClause({ fieldId: '__subProgram__', op: 'eq', value: 'TOT' }, { __subProgram__: 'tot' })).toBe(false);
  });

  it('`is` / `is not` on the NEW __program__ source compare normalised (parity with the api)', () => {
    expect(evaluateClause({ fieldId: '__program__', op: 'eq', value: 'TOT' }, { __program__: ' tot ' })).toBe(true);
    expect(evaluateClause({ fieldId: '__program__', op: 'neq', value: 'TOT' }, { __program__: 'Tot' })).toBe(false);
    expect(evaluateClause({ fieldId: '__program__', op: 'neq', value: 'TOT' }, { __program__: 'Unnati' })).toBe(true);
  });

  // A MULTI_SELECT answer is an array (the capture form stores string[]; the re-take clauseValues carry it as one).
  const arrayCases: Array<[unknown[], boolean]> = [
    [['Tulip', 'rose'], true],
    [['Rose', 'Lily'], true],
    [['Tulip', 'Daisy'], false],
    [[], false],
    [[null, ''], false],
  ];
  it.each(arrayCases)('MULTI_SELECT %j in [Rose, Lily] → %s (any selected element)', (raw, expected) => {
    expect(evaluateClause(inClause('brands', ['Rose', 'Lily']), { brands: raw })).toBe(expected);
  });

  it('normaliseClauseValue trims, collapses whitespace and lower-cases', () => {
    expect(normaliseClauseValue('  Super \t  STAR ')).toBe('super star');
  });
});

describe('Bajaj Photo 2 — visibleWhen __subProgram__ in [Privilege, TOT] / __program__ in [TOT]', () => {
  const photo2 = (clause: VisibleWhen): VisibilityFormField => ({
    id: 'p2', type: 'CAMERA', label: 'Photo 2', required: true, order: 2, visibleWhen: clause,
  });

  it('shows (and requires) Photo 2 only for the listed sub-programmes', () => {
    const f = photo2(inClause('__subProgram__', ['Privilege', 'TOT']));
    for (const [sub, shown] of [['Privilege', true], ['TOT', true], ['Elite', false], [null, false]] as const) {
      const ctx = outletContextValues({ programCategory: sub, programName: 'Unnati' });
      expect(isFieldVisible(f, ctx)).toBe(shown);
    }
  });

  it('keys on the outlet PROGRAMME via __program__', () => {
    const f = photo2(inClause('__program__', ['TOT']));
    expect(isFieldVisible(f, outletContextValues({ programCategory: 'Elite', programName: 'TOT' }))).toBe(true);
    expect(isFieldVisible(f, outletContextValues({ programCategory: 'TOT', programName: 'Unnati' }))).toBe(false);
    const req: VisibilityFormField = { ...f, required: false, visibleWhen: undefined, requiredWhen: inClause('__program__', ['TOT']) };
    expect(isFieldRequired(req, outletContextValues({ programName: ' tot ' }))).toBe(true);
  });

  it('outletContextValues exposes both sources, trimmed, blank when unset', () => {
    expect(outletContextValues({ programCategory: ' Privilege ', programName: ' TOT ' })).toEqual({ __subProgram__: 'Privilege', __program__: 'TOT' });
    expect(outletContextValues({})).toEqual({ __subProgram__: '', __program__: '' });
  });

  it('the guide counts Photo 2 for this outlet exactly when the form shows it (outlet-context `in` clause)', () => {
    const schema = {
      captureGpsOnSubmit: false,
      fields: [
        { id: 'p1', type: 'CAMERA', label: 'Photo 1', required: true, order: 1 },
        photo2(inClause('__program__', ['TOT'])),
      ] as VisibilityFormField[],
    };
    expect(guideShownFieldIds(schema, { programCategory: 'Elite', programName: 'TOT' })).toEqual(['p1', 'p2']);
    expect(guideShownFieldIds(schema, { programCategory: 'Elite', programName: 'Unnati' })).toEqual(['p1']);
  });
});
