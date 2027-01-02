// @vitest-environment node
/// <reference types="vitest/globals" />
/**
 * Credits & Payouts FE wiring — source-read checks: the pages use the (proxied) API and the client-side
 * parser / template libs. The logic itself lives in `api/src/credits` + `payouts` and is tested there.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const ROOT = resolve(__dirname, '../../..');

function src(rel: string): string {
  return readFileSync(resolve(ROOT, rel), 'utf-8');
}

describe('B — pages use the API and the client-side compute libs', () => {
  it('B2: fields page fetches /api/admin/credits/fields', () => {
    const code = src('src/app/admin/credits-payouts/fields/page.tsx');
    expect(code).toMatch(/\/api\/admin\/credits\/fields/);
  });

  it('B6: upload page KEEPS credits-payouts-parser import (client-side parse)', () => {
    const code = src('src/app/admin/credits-payouts/upload/page.tsx');
    expect(code).toMatch(/credits-payouts-parser/);
  });

  it('B7: upload page KEEPS credits-payouts-template import (client-side template)', () => {
    const code = src('src/app/admin/credits-payouts/upload/page.tsx');
    expect(code).toMatch(/credits-payouts-template/);
  });
});

describe('D — template lib', () => {
  it('D3: template does NOT import MOCK_OUTLETS', () => {
    const code = src('src/lib/credits-payouts-template.ts');
    expect(code).not.toMatch(/MOCK_OUTLETS/);
  });

  it('D4: template does NOT export getEligibleOutlets', () => {
    const code = src('src/lib/credits-payouts-template.ts');
    expect(code).not.toMatch(/export\s+function\s+getEligibleOutlets/);
  });
});
