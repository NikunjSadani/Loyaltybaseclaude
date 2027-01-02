import { SetMetadata } from '@nestjs/common';

/** Metadata key read by the platform-wide ScratchOnlyGuard for wheel routes. */
export const SPIN_ZONAL_READ_KEY = 'spinZonalRead';

/**
 * Marks ONE wheel handler as readable by a zonal admin (ZONAL_ADMIN), SPIN-WHEEL-MODULE-PLAN.md §14.6: reads only, each
 * route pinned by name, never a whole controller, never an export. ScratchOnlyGuard refuses a zonal admin on every wheel
 * route that does not carry it, and on any request that is not a GET.
 *
 * To open a wheel read to zonal admins, do ALL of these:
 *   1. put 'ZONAL_ADMIN' in the HANDLER's own @Roles, and this marker on the same handler;
 *   2. filter its data to the caller's zone (this marker does not do that);
 *   3. add its key to SPIN_ZONAL_ALLOWED (spin-zonal-allowed.ts); both access pins read that list.
 */
export const SpinZonalRead = () => SetMetadata(SPIN_ZONAL_READ_KEY, true);
