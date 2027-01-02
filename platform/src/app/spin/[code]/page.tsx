/**
 * /spin/<campaign code> — the public Spin-the-Wheel link (docs/plans/SPIN-WHEEL-MODULE-PLAN.md §4.3). TENANT-SCOPED: the
 * API takes the client from the host. No Loyaltybase login and no app chrome; everything is read by the browser, because
 * the outlet's sign-in cookie is only sent to /api/public/spin.
 */
import type { Metadata } from 'next';
import { LinkWheel } from '@/lib/spin/LinkWheel';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Spin the Wheel',
  robots: { index: false, follow: false },
};

export default async function SpinLinkPage({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  let typed = code;
  try {
    // Next hands over the text of the address as it is, still encoded.
    typed = decodeURIComponent(code);
  } catch {
    /* not valid encoding: the API answers "not found" */
  }
  return <LinkWheel key={typed} code={typed} />;
}
