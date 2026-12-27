'use client';

/** /wheel/setup/[campaignId]/tiers — tiers, zones with win chance and winner limit, and gifts. `?tier=&zone=` fills in a missing zone. */
import { useSearchParams } from 'next/navigation';
import { CampaignScreen } from '../../_components/campaign-screen';
import { Notice } from '../../_components/setup-ui';
import { AddTier, TierCard } from '../../_components/tier-parts';

export default function SetupTiersPage() {
  const params = useSearchParams();
  return (
    <CampaignScreen tab="Tiers and gifts">
      {(store, stopped) => (
        <>
          {stopped && <Notice tone="plain">This campaign has stopped. Win chances and winner limits can no longer change; tiers and gifts can still be corrected.</Notice>}
          {store.data.tiers.length === 0 && <p className="text-sm text-gray-600">No tier yet. {stopped ? '' : 'Add the first one below.'}</p>}
          {store.data.tiers.map((t) => (
            <TierCard key={t.id} tier={t} store={store} stopped={stopped} wantedZone={params.get('tier') === t.id ? params.get('zone') : null} />
          ))}
          {!stopped && <AddTier store={store} />}
        </>
      )}
    </CampaignScreen>
  );
}
