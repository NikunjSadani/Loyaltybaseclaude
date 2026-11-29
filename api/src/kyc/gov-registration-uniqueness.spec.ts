// Registration-number uniqueness (KYC-GOV-REGISTRATION-DESIGN.md §5.3). Run: npx jest src/kyc/gov-registration-uniqueness.spec.ts
import { BadRequestException } from '@nestjs/common';
import {
  govRegistrationHolderMessage,
  assertGovRegistrationUnique,
  findGovRegistrationHolder,
  govRegDuplicateMessage,
  govRegLockKey,
  GOV_REG_META_NUMBER_SQL,
} from './gov-registration-uniqueness';
import { GOV_REG_META_NUMBER } from '../common/gov-registration';

const sqlOf = (call: unknown[]): string => (call[0] as string[]).join('?');

const makeTx = (holderRows: unknown[] = [], outlets: unknown[] = []) => {
  const order: string[] = [];
  const tx = {
    $executeRaw: jest.fn(async () => {
      order.push('lock');
      return 1;
    }),
    $queryRaw: jest.fn(async () => {
      order.push('check');
      return holderRows;
    }),
    outlet: { findFirst: jest.fn(async () => outlets.shift() ?? null) },
  };
  return { tx, order };
};

const ARGS = {
  clientId: 'bajaj',
  type: 'GOVREG_FSSAI_LICENSE' as const,
  number: '12345678901234',
  exceptPartnerId: 'cp-self',
  effectiveGroupId: 'grp-1',
};

describe('gov-registration-uniqueness', () => {
  it('the SQL metadata key equals the contract constant (index match)', () => {
    expect(GOV_REG_META_NUMBER_SQL).toBe(GOV_REG_META_NUMBER);
  });

  it('lock key = GOVREG|tenant|type|number', () => {
    expect(govRegLockKey('bajaj', 'GOVREG_UDYAM_CERTIFICATE', 'UDYAM-MH-12-0001234')).toBe(
      'GOVREG|bajaj|GOVREG_UDYAM_CERTIFICATE|UDYAM-MH-12-0001234',
    );
  });

  it('no holder → resolves; lock taken BEFORE the check (serializes concurrent creates)', async () => {
    const { tx, order } = makeTx([]);
    await expect(assertGovRegistrationUnique(tx as never, ARGS)).resolves.toBeUndefined();
    expect(order).toEqual(['lock', 'check']);
    expect(sqlOf(tx.$executeRaw.mock.calls[0] as unknown[])).toContain('pg_advisory_xact_lock(hashtextextended(');
    expect((tx.$executeRaw.mock.calls[0] as unknown[]).slice(1)).toEqual(['GOVREG|bajaj|GOVREG_FSSAI_LICENSE|12345678901234']);
  });

  it('holder query: latest submission only, live partner, tenant, type, number, own partner + group excluded', async () => {
    const { tx } = makeTx([]);
    await findGovRegistrationHolder(tx as never, ARGS);
    const call = tx.$queryRaw.mock.calls[0] as unknown[];
    const sql = sqlOf(call).replace(/\s+/g, ' ');
    // Uses the §2.2 partial expression index literally.
    expect(sql).toContain(`d."metadata" ? 'govRegistrationNumber'`);
    expect(sql).toContain(`(d."metadata"->>'govRegistrationNumber') = ?`);
    expect(sql).toContain('cp."deletedAt" IS NULL');
    // a superseded / cleaned-up (deleted) draft no longer holds: only the partner's LATEST submission counts
    expect(sql).toContain('ORDER BY s2."createdAt" DESC, s2.id DESC LIMIT 1');
    expect(sql).toContain('cp."groupId" IS NULL OR cp."groupId" <> ?');
    // audit #3: the group's PARENT partner (cp.id = the group key) is exempt too
    expect(sql.split('cp.id <> ?::text').length - 1).toBe(2); // own partner + the parent
    const params = call.slice(1);
    // the group key is bound for: IS NULL, groupId <>, IS NULL, cp.id <> (parent exemption)
    expect(params.filter((v) => v === 'grp-1')).toHaveLength(4);
    expect(call.slice(1)).toEqual(
      expect.arrayContaining(['GOVREG_FSSAI_LICENSE', '12345678901234', 'bajaj', 'cp-self', 'grp-1']),
    );
  });

  it('holder → 400 naming the holder’s primary outlet (isPrimary desc, createdAt asc)', async () => {
    const { tx } = makeTx([{ partnerId: 'cp-other' }], [{ outletCode: 'OUT-77', name: 'Sharma Kirana' }]);
    const err = await assertGovRegistrationUnique(tx as never, ARGS).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toBe(govRegDuplicateMessage('12345678901234', 'GOVREG_FSSAI_LICENSE', 'OUT-77', 'Sharma Kirana'));
    expect((err as Error).message).toBe(
      'Registration No. 12345678901234 (FSSAI License) is already used by outlet OUT-77 (Sharma Kirana). Each outlet needs its own registration unless they are in the same group.',
    );
    expect(tx.outlet.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { partnerId: 'cp-other', deletedAt: null },
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
      }),
    );
  });

  it('holder with only deleted outlets → falls back to any outlet; none → still a clear 400', async () => {
    const { tx } = makeTx([{ partnerId: 'cp-other' }], [null, { outletCode: 'OUT-OLD', name: 'Old' }] as unknown[]);
    await expect(assertGovRegistrationUnique(tx as never, ARGS)).rejects.toThrow(/outlet OUT-OLD \(Old\)/);
    const t2 = makeTx([{ partnerId: 'cp-other' }], []);
    await expect(assertGovRegistrationUnique(t2.tx as never, ARGS)).rejects.toThrow(/already used by outlet unknown/);
  });

  it('ungrouped / departing outlet passes a null group key; brand-new passes a null own partner', async () => {
    const { tx } = makeTx([]);
    await findGovRegistrationHolder(tx as never, { ...ARGS, exceptPartnerId: null, effectiveGroupId: null });
    const values = (tx.$queryRaw.mock.calls[0] as unknown[]).slice(1);
    // exceptPartnerId is bound twice, the group key four times (group membership + the parent exemption)
    expect(values.filter((v) => v === null)).toHaveLength(6);
  });
});

describe('gov-registration-uniqueness — audit round 2', () => {
  it('#2 Others: lock key = number + normalized NAME; case/space-insensitive; blank name is its own bucket', () => {
    expect(govRegLockKey('bajaj', 'GOVREG_OTHER', 'DL-9', '  drug   Licence ')).toBe('GOVREG|bajaj|GOVREG_OTHER|DL-9|DRUG LICENCE');
    expect(govRegLockKey('bajaj', 'GOVREG_OTHER', 'DL-9', 'DRUG LICENCE')).toBe(govRegLockKey('bajaj', 'GOVREG_OTHER', 'DL-9', 'drug licence'));
    expect(govRegLockKey('bajaj', 'GOVREG_OTHER', 'DL-9', 'Drug Licence')).not.toBe(govRegLockKey('bajaj', 'GOVREG_OTHER', 'DL-9', 'Trade Permit'));
    expect(govRegLockKey('bajaj', 'GOVREG_OTHER', 'DL-9', null)).toBe('GOVREG|bajaj|GOVREG_OTHER|DL-9|');
    // other types are unchanged (no name segment)
    expect(govRegLockKey('bajaj', 'GOVREG_FSSAI_LICENSE', '12345678901234', 'ignored')).toBe('GOVREG|bajaj|GOVREG_FSSAI_LICENSE|12345678901234');
  });

  it('#2 Others: the holder SQL compares the normalized stored name with the normalized given name', async () => {
    const { tx } = makeTx([]);
    await findGovRegistrationHolder(tx as never, { ...ARGS, type: 'GOVREG_OTHER', number: 'DL-9', name: ' drug  licence' });
    const call = tx.$queryRaw.mock.calls[0] as unknown[];
    const sql = sqlOf(call).replace(/\s+/g, ' ');
    expect(sql).toContain(`::text <> 'GOVREG_OTHER' OR upper(regexp_replace(regexp_replace(coalesce(d."metadata"->>'govRegistrationName', '')`);
    expect(sql).toContain(`'[[:space:]]+', ' ', 'g')) = ?`);
    expect(call.slice(1)).toContain('DRUG LICENCE');
  });

  it('#2 Others duplicate message names the document: "(Others — <name>)"', async () => {
    const { tx } = makeTx([{ partnerId: 'cp-other' }], [{ outletCode: 'OUT-1', name: 'A' }]);
    await expect(
      assertGovRegistrationUnique(tx as never, { ...ARGS, type: 'GOVREG_OTHER', number: 'DL-9', name: 'Drug Licence' }),
    ).rejects.toThrow('Registration No. DL-9 (Others — Drug Licence) is already used by outlet OUT-1 (A).');
  });

  it('#3 a holder counts by its latest submission OR its latest ACCEPTED (APPROVED / RE_KYC_REQUIRED) submission', async () => {
    const { tx } = makeTx([]);
    await findGovRegistrationHolder(tx as never, ARGS);
    const sql = sqlOf(tx.$queryRaw.mock.calls[0] as unknown[]).replace(/\s+/g, ' ');
    expect(sql).toContain(`s3."status"::text IN ('APPROVED', 'RE_KYC_REQUIRED')`);
    expect(sql).toMatch(/s\.id = \( SELECT s2\.id .* OR s\.id = \( SELECT s3\.id/);
  });
});

describe('gov-registration-uniqueness — audit round 3 #7', () => {
  it('the latest submission holds only while live: not REJECTED / SUSPENDED / NOT_INTERESTED, a DRAFT only within 48h', async () => {
    const { tx } = makeTx([]);
    await findGovRegistrationHolder(tx as never, ARGS);
    const sql = sqlOf(tx.$queryRaw.mock.calls[0] as unknown[]).replace(/\s+/g, ' ');
    expect(sql).toContain(`s."status"::text NOT IN ('REJECTED', 'SUSPENDED', 'NOT_INTERESTED')`);
    expect(sql).toContain(`(s."status"::text <> 'DRAFT' OR s."createdAt" > now() - interval '48 hours')`);
    // the accepted (live approved) state still holds regardless (round 2 #3)
    expect(sql).toContain(`s3."status"::text IN ('APPROVED', 'RE_KYC_REQUIRED')`);
  });

  it('govRegistrationHolderMessage: the unlocked check verifyField uses (no advisory lock)', async () => {
    const { tx, order } = makeTx([{ partnerId: 'cp-x' }], [{ outletCode: 'OUT-3', name: 'Z' }]);
    await expect(govRegistrationHolderMessage(tx as never, ARGS)).resolves.toMatch(/already used by outlet OUT-3 \(Z\)/);
    expect(order).toEqual(['check']);
  });
});
