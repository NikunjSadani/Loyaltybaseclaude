'use client';

/** /wheel/claims — choose the campaign whose claims to work on. */
import Link from 'next/link';
import { Card } from '@/components/ui/card';
import { ErrorBox, Loading } from '../../scratch/_components/scratch-shared';
import { Empty, StateBadge } from '../results/_components/results-ui';
import { campaignDates, plural } from '../results/_lib/results-text';
import { failureText } from '../setup/_components/setup-ui';
import { useFetch } from '../setup/_lib/hooks';
import { setupApi } from '../setup/_lib/setup-api';
import { claimPaths } from './_lib/claims-api';

export default function WheelClaimsPage() {
  const { load, retry } = useFetch('campaigns', () => setupApi.campaigns());
  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold text-gray-900">Claims</h1>
        <p className="text-sm text-gray-600">Choose a campaign to check its claims and send its gifts.</p>
      </div>
      {load.status === 'loading' && <Loading label="Loading campaigns…" />}
      {load.status === 'error' && <ErrorBox message={`Couldn't load the campaigns: ${failureText(load.failure)}`} onRetry={retry} />}
      {load.status === 'ready' &&
        (load.data.items.length === 0 ? (
          <Empty title="No campaigns yet">Claims appear here once a campaign has winners.</Empty>
        ) : (
          <ul aria-label="Campaigns" className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {load.data.items.map((c) => (
              <li key={c.id}>
                <Link
                  href={claimPaths.queue(c.id)}
                  className="block h-full rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] focus-visible:ring-offset-2"
                >
                  <Card className="h-full p-4">
                    <span className="flex items-start justify-between gap-3">
                      <span className="min-w-0 break-words text-base font-semibold text-gray-900">{c.name}</span>
                      <StateBadge state={c.state} closedAt={c.closedAt} />
                    </span>
                    <span className="mt-1 block text-sm text-gray-600">{campaignDates(c)}</span>
                    <span className="block text-sm font-medium text-gray-900">{c.winners === 0 ? 'No winners yet' : plural(c.winners, 'winner')}</span>
                  </Card>
                </Link>
              </li>
            ))}
          </ul>
        ))}
    </div>
  );
}
