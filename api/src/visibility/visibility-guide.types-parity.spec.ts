/**
 * The Visibility Guide contract is duplicated for the platform (no shared package): everything after the file
 * header must be byte-identical between the API file and the platform mirror, so the two can never drift.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const API_FILE = join(__dirname, 'visibility-guide.types.ts');
const PLATFORM_FILE = join(__dirname, '..', '..', '..', 'platform', 'src', 'lib', 'visibility-guide-types.ts');

/** Body = from the first section divider to the end (headers legitimately differ). */
function body(path: string): string {
  const src = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
  const at = src.indexOf('// ─────');
  if (at < 0) throw new Error(`${path}: section divider not found`);
  return src.slice(at);
}

describe('visibility-guide types — API ⇄ platform mirror parity', () => {
  it('the contract bodies are identical', () => {
    expect(existsSync(PLATFORM_FILE)).toBe(true); // full checkout required — never silently skip

    expect(body(PLATFORM_FILE)).toBe(body(API_FILE));
  });

  it('uses string literals only — no TS enums, no imports', () => {
    for (const f of [API_FILE, PLATFORM_FILE]) {
      const src = readFileSync(f, 'utf8');
      expect(src).not.toMatch(/\benum\s+\w+/);
      expect(src).not.toMatch(/^import\s/m);
    }
  });
});
