'use client';

/**
 * /wheel/claims — checking claims and sending gifts. A Gifsy admin working inside a client only; the menu entry is limited in
 * ../wheel-nav.ts and the API refuses everyone else. Nothing below is mounted, so nothing is requested, for another role.
 */
import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { getStoredUser } from '@/lib/auth-client';
import { useUnassumedGifsy } from '../../scratch/_components/scratch-client-picker';
import { Loading } from '../../scratch/_components/scratch-shared';
import { Empty, LINK } from '../results/_components/results-ui';
import { MessageScope, UnsavedGuard } from '../setup/_components/setup-ui';
import { WHEEL_HOME_PATH } from '../wheel-paths';

export default function WheelClaimsLayout({ children }: { children: React.ReactNode }) {
  // Read after mount, so the server and the browser first draw the same thing.
  const [role, setRole] = useState<string | null>(null);
  useEffect(() => setRole(getStoredUser()?.role ?? ''), []);
  const noClient = useUnassumedGifsy(role);

  if (role === null || (role === 'GIFSY_ADMIN' && noClient === 'checking')) return <Loading label="Loading claims…" />;
  if (role !== 'GIFSY_ADMIN') {
    return (
      <Empty title="Only a Gifsy admin can work on claims">
        <Link href={WHEEL_HOME_PATH} className={`${LINK} mt-2 inline-flex min-h-11 items-center`}>
          Go to the campaigns
        </Link>
      </Empty>
    );
  }
  if (noClient === 'yes') {
    return (
      <Empty title="Choose a client first">
        <p>Spin the Wheel always belongs to one client. Open the client in the Gifsy console, switch into it, then come back here.</p>
        <Link href="/gifsy/clients" className={`${LINK} mt-2 inline-flex min-h-11 items-center`}>
          Go to clients
        </Link>
      </Empty>
    );
  }
  return (
    <UnsavedGuard>
      <MessageScope>
        <Suspense fallback={<Loading label="Loading claims…" />}>{children}</Suspense>
      </MessageScope>
    </UnsavedGuard>
  );
}
