import { RequireAuth } from '@/components/auth/require-auth';

/**
 * Visibility campaigns (VISIBILITY-CAMPAIGNS-DESIGN.md "Screens") — the client's head office (CLIENT_ADMIN) manages
 * campaigns here; an assumed GIFSY_ADMIN may open it too (Gifsy normally uses the Campaigns tab in /admin/visibility).
 * Defense-in-depth only: the backend refuses every other role and every tenant without the campaigns switch.
 */
export default function VisibilityCampaignsLayout({ children }: { children: React.ReactNode }) {
  return <RequireAuth allowedRoles={['CLIENT_ADMIN', 'GIFSY_ADMIN']}>{children}</RequireAuth>;
}
