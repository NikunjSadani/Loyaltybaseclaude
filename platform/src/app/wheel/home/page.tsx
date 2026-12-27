'use client';

/**
 * /wheel/home — the campaigns this person may see (the API leaves drafts out for everyone but Gifsy). The layout has
 * already checked access; it also tells a Gifsy admin without a client to choose one, whenever its own check could not
 * answer for them. If it did answer, the same advice is given here.
 */
import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { Card } from '@/components/ui/card';
import { getStoredUser } from '@/lib/auth-client';
import { ErrorBox, Loading } from '../../scratch/_components/scratch-shared';
import { useUnassumedGifsy } from '../../scratch/_components/scratch-client-picker';
import { Empty, LINK, ScopeNotice, StateBadge } from '../results/_components/results-ui';
import { CAMPAIGNS_URL, summaryPath, useLoad, type CampaignsReply } from '../results/_lib/results-api';
import { campaignDates } from '../results/_lib/results-text';

export default function WheelHomePage() {
  const { load, retry } = useLoad<CampaignsReply>(CAMPAIGNS_URL);
  // Read after mount, so the server and the browser first draw the same thing.
  const [role, setRole] = useState('');
  useEffect(() => setRole(getStoredUser()?.role ?? ''), []);
  const noClient = useUnassumedGifsy(role) === 'yes';

  let body: React.ReactNode;
  if (noClient) {
    body = (
      <Empty title="Choose a client first">
        <p>Spin the Wheel always belongs to one client. Open the client in the Gifsy console, switch into it, then come back here.</p>
        <Link href="/gifsy/clients" className={`${LINK} mt-2 inline-flex min-h-11 items-center`}>
          Go to clients
        </Link>
      </Empty>
    );
  } else if (load.status === 'loading') {
    body = <Loading label="Loading campaigns…" />;
  } else if (load.status === 'error') {
    body = <ErrorBox message={`Couldn't load the campaigns: ${load.message}`} onRetry={retry} />;
  } else {
    const { scope, campaigns } = load.data;
    body = (
      <>
        <ScopeNotice scope={scope} />
        {campaigns.length === 0 ? (
          <Empty title="No campaigns yet">
            <p>{role === 'GIFSY_ADMIN' ? 'This client has no Spin the Wheel campaign yet.' : 'Campaigns appear here once Gifsy has switched them on.'}</p>
          </Empty>
        ) : (
          <ul aria-label="Campaigns" className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {campaigns.map((c) => (
              <li key={c.id}>
                <Link
                  href={summaryPath(c.id)}
                  className="block h-full rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] focus-visible:ring-offset-2"
                >
                  <Card className="h-full p-4">
                    <span className="flex items-start justify-between gap-3">
                      <span className="min-w-0 break-words text-base font-semibold text-gray-900">{c.name}</span>
                      <StateBadge state={c.state} closedAt={c.closedAt} />
                    </span>
                    <span className="mt-1 block text-sm text-gray-600">{campaignDates(c)}</span>
                    <span className="block break-all text-sm text-gray-500">Code: {c.code}</span>
                  </Card>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </>
    );
  }

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold text-gray-900">Campaigns</h1>
        <p className="text-sm text-gray-600">Choose a campaign to see its results.</p>
      </div>
      {body}
    </div>
  );
}
