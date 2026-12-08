/**
 * /scratch/outlets — "Outlet list" for the brand's CLIENT_ADMIN (owner 2026-12-07). The SAME screen as Gifsy's
 * /scratch/setup/outlets, at its own path so the menu highlight rule holds (`/scratch/setup` — Gifsy's Setup item — is a
 * prefix of `/scratch/setup/outlets`; see ../scratch-paths.ts). The page itself picks the campaign source by role and
 * shows no Gifsy-only Setup links to a client admin; the API enforces role + tenant.
 */
export { default } from '../setup/outlets/page';
