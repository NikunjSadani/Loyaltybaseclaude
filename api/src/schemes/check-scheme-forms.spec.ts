/**
 * Offline form checker (api/scripts/readonly/check-scheme-forms.ts) — it must reach EXACTLY the
 * verdict the server's activation gate reaches, because both call checkFormForActivation.
 * The parity test drives the REAL SchemeAdminService.setStatus(ACTIVE) on the same inputs.
 *
 * Run: npx jest src/schemes/check-scheme-forms.spec.ts
 */
import { BadRequestException } from '@nestjs/common';
import { checkSchemeForms, formatReport, parseExport } from '../../scripts/readonly/check-scheme-forms';
import { SchemeAdminService } from './scheme-admin.service';
import { PrismaService } from '../prisma/prisma.service';
import { Msg91Service } from '../notifications/msg91.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';

const GOOD = {
  captureGpsOnSubmit: false,
  requireOtp: false,
  fields: [{ id: 'a', type: 'TEXT', label: 'Shop', required: true, order: 0 }],
};
const BAD = {
  captureGpsOnSubmit: true,
  requireOtp: false,
  fields: [{ id: 'k', type: 'DROPDOWN', label: 'Kind', required: true, order: 0, options: [] }],
};

const ROWS = [
  { id: 's1', clientId: 'bajaj', code: 'OK1', status: 'ACTIVE', campaignType: 'MIXED', formSchema: GOOD },
  { id: 's2', clientId: 'bajaj', code: 'BAD1', status: 'PAUSED', campaignType: 'MIXED', formSchema: BAD },
  { id: 's3', clientId: 'deoleo', code: 'CT1', status: 'DRAFT', campaignType: 'LEGACY', formSchema: GOOD },
  { id: 's4', clientId: 'deoleo', code: 'NOFORM', status: 'DRAFT', campaignType: null, formSchema: null },
  { id: 's5', clientId: 'deoleo', code: 'EMPTY', status: 'DRAFT', campaignType: 'MIXED', formSchema: { ...GOOD, fields: [] } },
];

describe('check-scheme-forms', () => {
  it('flags every problem with the activation wording', () => {
    const r = checkSchemeForms(ROWS);
    expect(r.map((x) => [x.code, x.ok])).toEqual([['OK1', true], ['BAD1', false], ['CT1', false], ['NOFORM', false], ['EMPTY', false]]);
    expect(r[1].problems).toEqual([
      'Field 1 ("Kind"): Dropdown must have at least one option.',
      'Capture GPS on submit is on, but the form has no GPS Location field — add one or turn it off.',
    ]);
    expect(r[2].problems).toEqual(['The campaign type "LEGACY" is not valid — pick one on the Enrollment form tab.']);
    expect(r[3].problems).toEqual(['Add an enrollment form with at least one field before activating.']);
  });

  it('reaches the SAME verdict as the real activation gate for every row (parity)', async () => {
    const prisma = {
      scheme: {
        findFirst: jest.fn().mockResolvedValue({ id: 'x', clientId: 't', deletedAt: null }),
        findUnique: jest.fn().mockResolvedValue({ audienceConfig: { mode: 'EXCEL', selfEnrollAllowed: true, frozen: false } }),
        update: jest.fn().mockResolvedValue({}),
      },
      schemeEnrollmentForm: { findUnique: jest.fn() },
    };
    const svc = new SchemeAdminService(prisma as unknown as PrismaService, {} as Msg91Service);
    const admin: JwtPayload = { sub: 'u', role: 'GIFSY_ADMIN', clientId: 't', phone: '', name: '' };
    const checked = checkSchemeForms(ROWS);
    for (const [i, row] of ROWS.entries()) {
      prisma.schemeEnrollmentForm.findUnique.mockResolvedValueOnce(
        row.formSchema === null ? null : { campaignType: row.campaignType, formSchema: row.formSchema },
      );
      const outcome = await svc.setStatus(admin, row.id, { status: 'ACTIVE' }).then(
        () => 'OK',
        (e: unknown) => (e instanceof BadRequestException ? (e.message as string) : 'OTHER'),
      );
      if (checked[i].ok) expect(outcome).toBe('OK');
      else for (const p of checked[i].problems) expect(outcome).toContain(p);
    }
  });

  it('parses the psql export (whitespace ok) and rejects a malformed file', () => {
    expect(parseExport(`  ${JSON.stringify(ROWS)}\n`)).toHaveLength(5);
    expect(() => parseExport('{}')).toThrow(/JSON ARRAY/);
    expect(() => parseExport('[{"id":"x"}]')).toThrow(/Row 1: "clientId"/);
  });

  it('report: one line per scheme with OK/FAIL + problems, a summary, --fails-only, and an empty-file warning', () => {
    const lines = formatReport(checkSchemeForms(ROWS));
    expect(lines).toContain('bajaj\tOK1\tACTIVE\tOK');
    expect(lines).toContain('bajaj\tBAD1\tPAUSED\tFAIL');
    expect(lines).toContain('\t  - Field 1 ("Kind"): Dropdown must have at least one option.');
    expect(lines).toContain('Checked 5 scheme(s): 1 OK, 4 FAIL.');
    expect(lines.some((l) => /1 of the FAILs are ACTIVE\/PAUSED/.test(l))).toBe(true);
    expect(formatReport(checkSchemeForms(ROWS), true).some((l) => l.includes('OK1'))).toBe(false);
    expect(formatReport([]).join('\n')).toMatch(/No schemes in the file/);
  });
});
