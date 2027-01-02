'use client';

/**
 * The wheel inside the partner portal, with the partner's normal login.
 *
 * The API answers for ONE outlet at a time: the one the login is acting for. A login with several outlets may arrive
 * without having picked one, so it always sees the list first, with its other outlets to switch to.
 */
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { logout } from '@/lib/auth-client';
import {
  announceActivePartnerChanged,
  rememberActiveOutletDisplay,
  switchActivePartner,
  usePartnerIdentity,
} from '@/lib/partner-identity';
import type { SpinInsets } from '@/components/spin';
import { createPortalApi } from './spin-api';
import { SpinFlow, type SpinDoor } from './SpinFlow';

/** The space taken by the portal's own header (sticky) and bottom bar (fixed), measured, because both can change. */
function usePortalBars(box: React.RefObject<HTMLElement | null>): SpinInsets {
  const [bars, setBars] = useState<SpinInsets>({ top: 57, bottom: 60 });
  useEffect(() => {
    const header = box.current?.closest('main')?.parentElement?.querySelector<HTMLElement>(':scope > header');
    const nav = Array.from(document.querySelectorAll<HTMLElement>('nav')).find((n) => getComputedStyle(n).position === 'fixed');
    const measure = () => {
      const top = header?.offsetHeight ?? 0;
      const bottom = nav?.offsetHeight ?? 0;
      setBars((b) => (b.top === top && b.bottom === bottom ? b : { top, bottom }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(measure);
    if (header) watch.observe(header);
    if (nav) watch.observe(nav);
    return () => watch.disconnect();
  }, [box]);
  return bars;
}

export default function PortalWheel() {
  const router = useRouter();
  const identity = usePartnerIdentity();
  const box = useRef<HTMLDivElement>(null);
  const insets = usePortalBars(box);
  const [api] = useState(createPortalApi);

  const activeId = identity.activePartnerId ?? identity.operableOutlets.find((o) => o.isOwnLogin)?.partnerId;
  const door: SpinDoor = {
    api,
    siblings: identity.operableOutlets
      .filter((o) => o.partnerId !== activeId)
      .map((o) => ({ partnerId: o.partnerId, name: o.outletName || o.businessName, code: o.outletCode })),
    switchTo: async ({ partnerId }) => {
      await switchActivePartner(partnerId);
      rememberActiveOutletDisplay(identity.operableOutlets.find((o) => o.partnerId === partnerId));
      announceActivePartnerChanged();
    },
    resetOutlet: async () => {
      await switchActivePartner(null);
      announceActivePartnerChanged();
    },
    leave: () => router.push('/partner/dashboard'),
    signIn: () => void logout(),
  };

  return (
    // Cancels the page padding of the portal, so that the wheel's background reaches the edges.
    <div ref={box} className="-mx-4 -mt-5">
      {/* Waits for the login's outlets: whether to show the list first depends on them. */}
      {identity.loading ? (
        <p role="status" className="px-4 py-10 text-center text-sm text-gray-500">
          Loading...
        </p>
      ) : (
        <SpinFlow door={door} showFooter={false} insets={insets} />
      )}
    </div>
  );
}
