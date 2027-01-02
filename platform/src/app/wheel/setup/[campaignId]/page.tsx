'use client';

/** /wheel/setup/[campaignId] — run the campaign, and its dates, look and wording. */
import { DetailsForm, LookForm, MessagesForm, TermsForm } from '../_components/campaign-forms';
import { CampaignScreen } from '../_components/campaign-screen';
import { RunPanel } from '../_components/run-panel';
import { TaxPanel } from '../_components/tax-panel';

export default function SetupCampaignPage() {
  return (
    <CampaignScreen tab="Campaign">
      {(store, stopped) => (
        <>
          <RunPanel store={store} />
          <DetailsForm store={store} stopped={stopped} />
          <LookForm store={store} />
          <TermsForm store={store} stopped={stopped} />
          <MessagesForm store={store} />
          <TaxPanel store={store} />
        </>
      )}
    </CampaignScreen>
  );
}
