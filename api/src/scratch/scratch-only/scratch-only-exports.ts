import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { SCRATCH_BULK_ALLOCATION_KIND } from '../allocation/bulk-allocation.contract';
import { SCRATCH_PAYOUT_APPLY_KIND } from '../payouts/scratch-payout-apply.contract';
import { SPIN_EXPORT_KINDS } from '../../spin/access/spin-access.constants';
import type { ScratchOnlyClientsService } from './scratch-only-clients.service';
import { SCRATCH_ONLY_EXEMPT_ROLES, SCRATCH_PORTAL_ONLY_ROLES } from './scratch-only.constants';

/**
 * The export kinds a scratch-only brand's own staff may see on the Downloads page (⚠️ PLATFORM-WIDE scratch-only block,
 * security audit M3 2026-12-09): ONLY the scratch module's background runs. Any other kind (a loyalty export the same
 * user requested before the brand went scratch-only) is omitted from the list and 404s on get / download.
 * The spec pins that every export kind defined under src/scratch is listed here.
 */
export const SCRATCH_ONLY_EXPORT_KINDS: readonly string[] = [SCRATCH_BULK_ALLOCATION_KIND, SCRATCH_PAYOUT_APPLY_KIND];

/**
 * `SCRATCH_ONLY_EXPORT_KINDS` when the caller is a non-Gifsy user of a scratch-only brand, else `undefined` (no
 * restriction — every other brand and Gifsy are unchanged). Answers from the in-memory set (no DB read when fresh).
 */
export async function scratchOnlyExportKinds(
  user: JwtPayload | undefined,
  clients: ScratchOnlyClientsService,
): Promise<readonly string[] | undefined> {
  if (!user || typeof user.clientId !== 'string' || user.clientId === '') return undefined;
  if (SCRATCH_ONLY_EXEMPT_ROLES.includes(user.role)) return undefined;
  // ZTMSE: a ZONAL_ADMIN is scratch-portal-only on every brand (SCRATCH_PORTAL_ONLY_ROLES).
  if (SCRATCH_PORTAL_ONLY_ROLES.includes(user.role)) return SCRATCH_ONLY_EXPORT_KINDS;
  const scratchOnly = await clients.isScratchOnly(user.clientId);
  const { spinOnly, spinWheel } = clients.peek(user.clientId);
  // Spin the Wheel (§14.6): a wheel-only client's staff see wheel kinds only; scratch-only with the wheel on sees both.
  if (scratchOnly) return spinWheel && SPIN_EXPORT_KINDS.length > 0 ? [...SCRATCH_ONLY_EXPORT_KINDS, ...SPIN_EXPORT_KINDS] : SCRATCH_ONLY_EXPORT_KINDS;
  return spinOnly ? SPIN_EXPORT_KINDS : undefined;
}
