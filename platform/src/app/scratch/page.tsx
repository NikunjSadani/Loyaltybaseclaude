/**
 * /scratch — the portal root redirects to the tile Home (owner 2026-12-07; before that the dashboard — Lane B #5 moved
 * every page under its own path so the nav highlight is right on every sub-page; old links / bookmarks to /scratch
 * still work).
 */
import { redirect } from 'next/navigation';
import { SCRATCH_HOME_PATH } from './scratch-paths';

export default function ScratchRootRedirectPage() {
  redirect(SCRATCH_HOME_PATH);
}
