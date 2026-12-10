import { buildExportKindRegistry } from '../export-kinds';
import { BATCH1_EXPORT_KINDS } from './batch1';
import { BATCH2_EXPORT_KINDS } from './batch2';
import { FUND_EXPORT_KINDS } from '../../fund/fund-reconciliation.kind';
import { SCRATCH_EXPORT_KINDS } from '../../scratch/payouts/scratch-payout-apply.kind';
import { SCRATCH_BULK_ALLOCATION_EXPORT_KINDS } from '../../scratch/allocation/bulk-allocation.kind';

/** Every registered export kind (built once at load; duplicate ids throw). */
export const EXPORT_KINDS = buildExportKindRegistry([BATCH1_EXPORT_KINDS, BATCH2_EXPORT_KINDS, FUND_EXPORT_KINDS, SCRATCH_EXPORT_KINDS, SCRATCH_BULK_ALLOCATION_EXPORT_KINDS]);
