/**
 * /scratch/setup — the Setup section root (the nav's Setup item points here so it stays highlighted on every setup
 * sub-page — see ../scratch-nav.ts). Redirects to the first setup screen, Campaigns.
 */
import { redirect } from 'next/navigation';
import { SCRATCH_SETUP_HOME } from '../scratch-paths';

export default function ScratchSetupRedirectPage() {
  redirect(SCRATCH_SETUP_HOME);
}
