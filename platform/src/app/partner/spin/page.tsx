'use client';

/** /partner/spin — the wheel for a signed-in partner. Loaded on its own, so no other portal page carries its code. */
import dynamic from 'next/dynamic';

const PortalWheel = dynamic(() => import('@/lib/spin/PortalWheel'), {
  ssr: false,
  loading: () => (
    <p role="status" className="py-10 text-center text-sm text-gray-500">
      Loading...
    </p>
  ),
});

export default function PartnerSpinPage() {
  return <PortalWheel />;
}
