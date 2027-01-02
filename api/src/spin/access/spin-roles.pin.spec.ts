/**
 * Spin the Wheel — access pins (SPIN-WHEEL-MODULE-PLAN.md §3 + §14.6). Walks EVERY *.controller.ts and *.kind.ts under
 * src/spin on disk, so a new wheel controller or report kind is checked without being registered here.
 *
 * Zonal admins (ZONAL_ADMIN) read an individually pinned list of GET handlers and nothing else. To add one, follow the
 * steps on @SpinZonalRead.
 */
import 'reflect-metadata';
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { SPIN_MODULE_CONTROLLERS } from '../../scratch/scratch-only/scratch-only.guard';
import { SPIN_EXPORT_KINDS } from './spin-access.constants';
import { SpinFeatureGuard } from './spin-feature.guard';
import { SPIN_ZONAL_ALLOWED as ZONAL_ALLOWED } from './spin-zonal-allowed';
import { SPIN_ZONAL_READ_KEY } from './spin-zonal-read.decorator';

const SPIN_DIR = join(__dirname, '..');

function files(dir: string, suffix: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name), suffix) : e.name.endsWith(suffix) ? [join(dir, e.name)] : [],
  );
}

interface Cls { name: string; prototype: Record<string, unknown> }
interface Handler { key: string; cls: Cls; roles?: string[]; isPublic: boolean; zonal: boolean; method: RequestMethod }

const controllers: { rel: string; cls: Cls }[] = [];
const handlers: Handler[] = [];
for (const file of files(SPIN_DIR, '.controller.ts')) {
  const rel = relative(SPIN_DIR, file).split('\\').join('/');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  for (const exp of Object.values(require(file) as Record<string, unknown>)) {
    if (typeof exp !== 'function' || Reflect.getMetadata(PATH_METADATA, exp) === undefined) continue;
    const cls = exp as unknown as Cls;
    controllers.push({ rel, cls });
    for (const m of Object.getOwnPropertyNames(cls.prototype)) {
      const fn = cls.prototype[m];
      if (m === 'constructor' || typeof fn !== 'function' || Reflect.getMetadata(METHOD_METADATA, fn) === undefined) continue;
      handlers.push({
        key: `${rel}#${cls.name}.${m}`,
        cls,
        roles: (Reflect.getMetadata(ROLES_KEY, fn) ?? Reflect.getMetadata(ROLES_KEY, exp)) as string[] | undefined,
        isPublic: (Reflect.getMetadata('isPublic', fn) ?? Reflect.getMetadata('isPublic', exp)) === true,
        zonal: Reflect.getMetadata(SPIN_ZONAL_READ_KEY, fn) === true,
        method: Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod,
      });
    }
  }
}

describe('wheel controllers', () => {
  it('every wheel controller on disk is registered in SpinModule, and SpinModule brings in nothing else', () => {
    expect([...SPIN_MODULE_CONTROLLERS].map((c) => (c as Cls).name).sort()).toEqual(controllers.map((c) => c.cls.name).sort());
  });

  it('every path is spin/… or public/spin/… (a shared module can never widen what a wheel-only client may call)', () => {
    for (const { cls } of controllers) {
      expect(`${cls.name} → ${String(Reflect.getMetadata(PATH_METADATA, cls))}`).toMatch(/ → (spin|public\/spin)(\/|$)/);
    }
  });

  it('every handler that needs a login has an explicit role list and SpinFeatureGuard; GIFSY_STAFF is in none', () => {
    for (const h of handlers.filter((x) => !x.isPublic)) {
      const guards = (Reflect.getMetadata(GUARDS_METADATA, h.cls) ?? []) as unknown[];
      expect({ key: h.key, roles: (h.roles ?? []).length > 0, guarded: guards.includes(SpinFeatureGuard), staff: h.roles?.includes('GIFSY_STAFF') ?? false })
        .toEqual({ key: h.key, roles: true, guarded: true, staff: false });
    }
  });
});

describe('zonal admin pin', () => {
  it('ZONAL_ADMIN is in @Roles of EXACTLY the pinned handlers, and exactly those carry @SpinZonalRead', () => {
    expect(handlers.filter((h) => h.roles?.includes('ZONAL_ADMIN')).map((h) => h.key).sort()).toEqual([...ZONAL_ALLOWED].sort());
    expect(handlers.filter((h) => h.zonal).map((h) => h.key).sort()).toEqual([...ZONAL_ALLOWED].sort());
  });

  it('never for a whole controller', () => {
    for (const { cls } of controllers) {
      expect((Reflect.getMetadata(ROLES_KEY, cls) as string[] | undefined) ?? []).not.toContain('ZONAL_ADMIN');
      expect(Reflect.getMetadata(SPIN_ZONAL_READ_KEY, cls)).toBeUndefined();
    }
  });

  it('pinned handlers are GET only and never a file download or export', () => {
    for (const h of handlers.filter((x) => x.zonal)) {
      expect({ key: h.key, method: h.method }).toEqual({ key: h.key, method: RequestMethod.GET });
      const route = String(Reflect.getMetadata(PATH_METADATA, h.cls.prototype[h.key.split('.').pop()!] as object));
      expect(`${h.key} ${route}`).not.toMatch(/export|xlsx|csv|download/i);
    }
  });
});

it('every background-report kind defined under src/spin is listed in SPIN_EXPORT_KINDS', () => {
  const found: string[] = [];
  for (const f of files(SPIN_DIR, '.kind.ts')) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    for (const v of Object.values(require(f) as Record<string, unknown>)) {
      const k = v as { kind?: unknown; run?: unknown } | null;
      if (k && typeof k === 'object' && typeof k.kind === 'string' && typeof k.run === 'function') found.push(k.kind);
    }
  }
  expect([...SPIN_EXPORT_KINDS].sort()).toEqual(found.sort());
});
