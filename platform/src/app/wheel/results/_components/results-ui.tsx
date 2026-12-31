'use client';

/** Shared pieces of the wheel results screens: campaign header with its tabs, the scope notice and the Excel download. */
import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { Download, Info } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { getStoredUser } from '@/lib/auth-client';
import { cn } from '@/lib/utils';
import { downloadServerXlsx } from '@/lib/scratch/history';
import { ErrorBox } from '../../../scratch/_components/scratch-shared';
import { WHEEL_HOME_PATH } from '../../wheel-paths';
import { caWinnersUrl, exportUrl, listPath, summaryPath, type Campaign, type CampaignState, type OutletIdentity, type Scope } from '../_lib/results-api';
import { campaignDates, coversText, stateText } from '../_lib/results-text';

export const LINK = 'font-medium text-[var(--brand-primary)] underline-offset-2 hover:underline';

const STATE_STYLE: Partial<Record<CampaignState, string>> = {
  LIVE: 'border-emerald-300 bg-emerald-50 text-emerald-800',
  PAUSED: 'border-amber-300 bg-amber-50 text-amber-900',
  MODULE_OFF: 'border-amber-300 bg-amber-50 text-amber-900',
};
/** Pass `closedAt` too, so a campaign that reached its end date reads "Ended" and not "Closed". */
export function StateBadge({ state, closedAt }: { state: CampaignState; closedAt?: string | null }) {
  return (
    <span className={cn('inline-block shrink-0 rounded-full border px-2.5 py-0.5 text-xs font-semibold', STATE_STYLE[state] ?? 'border-gray-300 bg-gray-50 text-gray-700')}>
      {stateText(state, closedAt)}
    </span>
  );
}

/** The outlet's number to tap and call; when it cannot sign in, the server's reason instead. */
export function Mobile({ outlet: o, className }: { outlet: Pick<OutletIdentity, 'name' | 'mobile' | 'mobileProblem'>; className?: string }) {
  if (o.mobileProblem !== null || !o.mobile) {
    return <span className="block break-words font-medium text-amber-800">{o.mobileProblem || 'No mobile number'}</span>;
  }
  return (
    <a href={`tel:${o.mobile}`} aria-label={`Call ${o.name} on ${o.mobile}`} className={className}>
      {o.mobile}
    </a>
  );
}

/** The server's own explanation of a zone or position problem. Nothing when there is none. */
export function ScopeNotice({ scope }: { scope: Scope }) {
  if (!scope.notice) return null;
  return (
    <div role="status" data-testid="scope-notice" className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{scope.notice}</span>
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <Card className="p-6 text-center" data-testid="empty">
      <p className="text-base font-semibold text-gray-900">{title}</p>
      {children && <div className="mt-1 text-sm text-gray-600">{children}</div>}
    </Card>
  );
}

const TABS = ['Summary', 'Outlets', 'Winners'] as const;
export type CampaignTab = (typeof TABS)[number];

/** Top of every campaign screen. The campaign comes with each reply, so while it loads only the tabs are shown. */
export function CampaignHeader({ campaignId, tab, reply, actions }: { campaignId: string; tab: CampaignTab; reply?: { campaign: Campaign; scope: Scope }; actions?: React.ReactNode }) {
  const href: Record<CampaignTab, string> = { Summary: summaryPath(campaignId), Outlets: listPath(campaignId, 'outlets'), Winners: listPath(campaignId, 'winners') };
  return (
    <div className="space-y-4">
      <div>
        <Link href={WHEEL_HOME_PATH} className={cn(LINK, 'inline-flex min-h-11 items-center text-sm')}>
          ← All campaigns
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-semibold text-gray-900">{reply ? reply.campaign.name : 'Campaign results'}</h1>
              {reply && <StateBadge state={reply.campaign.state} closedAt={reply.campaign.closedAt} />}
            </div>
            {reply && (
              <>
                <p className="mt-1 text-sm text-gray-600">{campaignDates(reply.campaign)}</p>
                <p className="text-sm text-gray-600">{coversText(reply.scope)}</p>
              </>
            )}
          </div>
          {actions}
        </div>
      </div>
      <nav aria-label="Campaign screens" className="flex gap-1 border-b border-gray-200">
        {TABS.map((t) => (
          <Link
            key={t}
            href={href[t]}
            aria-current={t === tab ? 'page' : undefined}
            className={cn(
              'flex min-h-11 items-center border-b-2 px-3 text-sm sm:px-4',
              t === tab ? 'border-[var(--brand-primary)] font-semibold text-gray-900' : 'border-transparent text-gray-600 hover:text-gray-900',
            )}
          >
            {t}
          </Link>
        ))}
      </nav>
      {reply && <ScopeNotice scope={reply.scope} />}
    </div>
  );
}

/**
 * Excel for Gifsy, client admin and MIS: exactly the people whose replies cover the whole client. Nothing is drawn for a
 * team or a zone (the API refuses them too).
 */
export function ExcelDownload({ campaign, scope, query, filtered }: { campaign: Campaign; scope: Scope; query: string; filtered: boolean }) {
  if (scope.covers !== 'CLIENT') return null;
  return (
    <DownloadButton url={exportUrl(campaign.id, query)} fallbackName={`wheel-results-${campaign.code}.xlsx`} label={filtered ? 'Download Excel (these filters)' : 'Download Excel'} failed="Excel download failed">
      Outlets, winners with delivery details, a summary and the gift stock.
    </DownloadButton>
  );
}

/** For Gifsy only: the API refuses everyone else. It has PAN numbers, so the button says so. */
export function CaListDownload({ campaign }: { campaign: Campaign }) {
  const [gifsy, setGifsy] = useState(false);
  useEffect(() => setGifsy(getStoredUser()?.role === 'GIFSY_ADMIN'), []);
  if (!gifsy) return null;
  return (
    <DownloadButton url={caWinnersUrl(campaign.id)} fallbackName={`wheel-winners-for-ca-${campaign.code}.xlsx`} label="Download winners for the CA" failed="Download of the winners for the CA failed">
      Has PAN numbers. Every winner of the campaign with a gift. No tax is calculated.
    </DownloadButton>
  );
}

function DownloadButton({ url, fallbackName, label, failed, children }: { url: string; fallbackName: string; label: string; failed: string; children: React.ReactNode }) {
  const [state, setState] = useState<{ busy: boolean; error?: string; done?: string }>({ busy: false });
  const download = async () => {
    setState({ busy: true });
    const r = await downloadServerXlsx(url, fallbackName);
    setState(r.ok ? { busy: false, done: `Saved ${r.filename}.` } : { busy: false, error: r.message });
  };
  return (
    <div className="w-full space-y-2 sm:w-auto sm:max-w-sm">
      <Button variant="outline" className="min-h-11 w-full sm:w-auto" onClick={() => void download()} loading={state.busy}>
        {!state.busy && <Download className="h-4 w-4" aria-hidden="true" />}
        {state.busy ? 'Preparing the file…' : label}
      </Button>
      <p className="text-xs text-gray-600">{children}</p>
      {state.error && <ErrorBox message={`${failed}: ${state.error}`} />}
      {state.done && (
        <p role="status" className="text-sm text-emerald-700">
          {state.done}
        </p>
      )}
    </div>
  );
}

/** A wide table scrolls inside its own box; the box can be reached and scrolled with the keyboard. */
export function TableBox({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div role="region" aria-label={label} tabIndex={0} className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
      {children}
    </div>
  );
}
