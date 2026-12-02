// Shared TEST fixture for the Points Compute Engine KYC gate (owner 2026-12-02). Not a test file itself (jest only runs
// `*.spec.ts`); the `-spec.ts` suffix keeps it out of the production build (tsconfig.build excludes `**/*spec.ts`).
//
// Compute specs give every fixture outlet an APPROVED, active owner so their pre-gate expectations hold:
//   - spread `approvedOwner(code)` into an outlet row (partnerId `p_<code>` + an active, live partner of the tenant);
//   - wire `kycSubmission.findMany` with `approvedKycFindMany` (an APPROVED submission for every requested partnerId).

/** partnerId + partner facts for an outlet whose owner is active, live and in `clientId`. */
export function approvedOwner(code: string, clientId = 'deoleo') {
  return {
    partnerId: `p_${code}`,
    partner: { clientId, isActive: true, deletedAt: null as Date | null },
  };
}

/** A kycSubmission.findMany mock implementation: one APPROVED submission per requested partnerId. */
export function approvedKycFindMany(args: { where?: { partnerId?: { in?: string[] } } }) {
  const ids = args?.where?.partnerId?.in ?? [];
  return Promise.resolve(
    ids.map((partnerId) => ({
      id: `kyc_${partnerId}`,
      partnerId,
      status: 'APPROVED',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    })),
  );
}
