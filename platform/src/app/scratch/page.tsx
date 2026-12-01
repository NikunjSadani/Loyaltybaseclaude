/**
 * /scratch — the portal root redirects to its dashboard (owner 2026-11-30 Lane B #5: the dashboard lives at
 * /scratch/dashboard so the nav highlight is right on every sub-page; old links / bookmarks to /scratch still work).
 */
import { redirect } from 'next/navigation';
import { SCRATCH_DASHBOARD_PATH } from './scratch-nav';

export default function ScratchRootRedirectPage() {
  redirect(SCRATCH_DASHBOARD_PATH);
}
