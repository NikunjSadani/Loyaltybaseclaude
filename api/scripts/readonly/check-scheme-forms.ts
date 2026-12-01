/**
 * check-scheme-forms.ts — OFFLINE, READ-ONLY checker: "would each scheme's CURRENT enrollment
 * form pass the activation gate?"
 *
 * It runs EXACTLY the form rules SchemeAdminService.assertActivatable applies, by importing the
 * same function (src/schemes/scheme-form-check.ts → checkFormForActivation):
 *   1. a form exists with at least one field;
 *   2. campaignType is one of CAMPAIGN_TYPES (the form-save DTO rule);
 *   3. validateFormSchema(formSchema) — the form-save validator.
 * (Activation's separate AUDIENCE rule is not part of this check.)
 *
 * No DB access, no network: it reads a JSON file exported with
 * api/scripts/readonly/export-scheme-forms.sql — an array of
 *   { id, clientId, code, name?, status, campaignType, formSchema, formVersion? }
 * where campaignType/formSchema come from "scheme_enrollment_forms" (null when the scheme has
 * no form).
 *
 * Run (from anywhere; paths absolute or relative to your shell):
 *   npm --prefix <repo>/api exec -- ts-node -T --project <repo>/api/tsconfig.json \
 *     <repo>/api/scripts/readonly/check-scheme-forms.ts <forms.json> [--fails-only]
 *
 * Exit code: 0 = every scheme OK · 1 = at least one FAIL · 2 = unreadable / malformed input.
 */
import { readFileSync } from 'node:fs';
import { checkFormForActivation } from '../../src/schemes/scheme-form-check';

export interface SchemeFormRow {
  id: string;
  clientId: string;
  code: string;
  name?: string | null;
  status: string;
  campaignType?: unknown;
  formSchema?: unknown;
  formVersion?: number | null;
}

export interface SchemeFormResult {
  id: string;
  clientId: string;
  code: string;
  status: string;
  ok: boolean;
  problems: string[];
}

/** Check every row with the activation rules. Pure — exported for tests. */
export function checkSchemeForms(rows: SchemeFormRow[]): SchemeFormResult[] {
  return rows.map((r) => {
    const hasForm = r.formSchema !== null && r.formSchema !== undefined;
    const { problems } = checkFormForActivation(
      hasForm ? { campaignType: r.campaignType, formSchema: r.formSchema } : null,
    );
    return { id: r.id, clientId: r.clientId, code: r.code, status: r.status, ok: problems.length === 0, problems };
  });
}

/** Parse the export: a JSON array (psql may add surrounding whitespace). Throws on bad input. */
export function parseExport(text: string): SchemeFormRow[] {
  const data: unknown = JSON.parse(text.trim() === '' ? 'null' : text);
  if (!Array.isArray(data)) throw new Error('Expected a JSON ARRAY of schemes (see export-scheme-forms.sql).');
  data.forEach((r, i) => {
    const o = r as Record<string, unknown>;
    for (const k of ['id', 'clientId', 'code', 'status']) {
      if (typeof o?.[k] !== 'string') throw new Error(`Row ${i + 1}: "${k}" is missing or not a string.`);
    }
  });
  return data as SchemeFormRow[];
}

/** Human-readable report lines. */
export function formatReport(results: SchemeFormResult[], failsOnly = false): string[] {
  const lines: string[] = [];
  const shown = failsOnly ? results.filter((r) => !r.ok) : results;
  const sorted = [...shown].sort((a, b) => a.clientId.localeCompare(b.clientId) || a.code.localeCompare(b.code));
  for (const r of sorted) {
    lines.push(`${r.clientId}\t${r.code}\t${r.status}\t${r.ok ? 'OK' : 'FAIL'}`);
    for (const p of r.problems) lines.push(`\t  - ${p}`);
  }
  const fails = results.filter((r) => !r.ok);
  const liveFails = fails.filter((r) => r.status === 'ACTIVE' || r.status === 'PAUSED');
  lines.push('');
  lines.push(`Checked ${results.length} scheme(s): ${results.length - fails.length} OK, ${fails.length} FAIL.`);
  if (liveFails.length > 0) {
    lines.push(
      `${liveFails.length} of the FAILs are ACTIVE/PAUSED — a PAUSED one cannot be re-activated until its form is fixed; an ACTIVE one keeps running but would be refused if paused and re-activated.`,
    );
  }
  if (results.length === 0) {
    lines.push('No schemes in the file — check the export ran on the intended database (its guard returns [] elsewhere).');
  }
  return lines;
}

function main(argv: string[]): number {
  const args = argv.slice(2);
  const failsOnly = args.includes('--fails-only');
  const file = args.find((a) => !a.startsWith('--'));
  if (!file) {
    console.error('Usage: check-scheme-forms.ts <forms.json> [--fails-only]');
    return 2;
  }
  let rows: SchemeFormRow[];
  try {
    rows = parseExport(readFileSync(file, 'utf8'));
  } catch (e) {
    console.error(`Cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const results = checkSchemeForms(rows);
  console.log('clientId\tcode\tstatus\tresult');
  for (const line of formatReport(results, failsOnly)) console.log(line);
  return results.some((r) => !r.ok) ? 1 : 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv);
}
