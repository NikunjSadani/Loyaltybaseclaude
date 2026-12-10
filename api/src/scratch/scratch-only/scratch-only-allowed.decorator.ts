import { SetMetadata } from '@nestjs/common';

/** Metadata key read by ScratchOnlyGuard (scratch-only.guard.ts). */
export const SCRATCH_ONLY_ALLOWED_KEY = 'scratchOnlyAllowed';

/**
 * ⚠️ PLATFORM-WIDE allow-list marker (owner-approved 2026-12-09). Marks a SHARED (non-scratch-module) controller or
 * handler that a **scratch-only** brand's own staff may still call — because the scratch portal, or one of the /admin
 * pages a scratch-only CLIENT_ADMIN may open (Employee Hierarchy, Downloads), or a layout those pages render, calls
 * it. Every controller of the scratch module is allowed without this marker.
 *
 * It changes NOTHING for any other brand (Deoleo, Bajaj, …) or for Gifsy: ScratchOnlyGuard only ever refuses a
 * non-Gifsy user of a scratch-only brand. Add it ONLY with the platform call site that needs it, and add the entry
 * to the pinned list in scratch-only.allow-list.spec.ts (which fails on any un-listed use). HANDLERS only — never a class.
 */
export const ScratchOnlyAllowed = () => SetMetadata(SCRATCH_ONLY_ALLOWED_KEY, true);
