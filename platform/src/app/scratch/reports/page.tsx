'use client';

/**
 * /scratch/reports — Phase 1b B3: the redemption-history Excel (SCRATCH-CARD-MODULE-DESIGN.md §1 Phase 1b, §5.2 *1b*,
 * §7.1; plan §2 OQ-10 / OQ-19).
 *
 * One row per card, built ON THE SERVER (formula-injection safe): outlet (ID / name / "not in list"), rep + the
 * managers above them, zone, club, amount, scratched on, outlet progress, approval + remark, payout + UTR + date, and
 * the latest link's delivery on WhatsApp and SMS.
 * Who: head office, Gifsy and MIS (whole brand); SALES only at ZNM / NSM (their team) — the server writes every amount
 * the outlet has not scratched as "Hidden until scratched". Other SALES rungs do not get this menu item (/scratch/me
 * says so); if they open the page anyway they are told plainly where their on-screen lists are. Errors (403, the
 * size cap, a lost connection) are shown loudly — never an empty or broken file.
 */

import React, { useState } from 'react';
import Link from 'next/link';
import { Download, Loader2 } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import type { ScratchMe, ScratchMeCampaign } from '@/lib/scratch/me';
import { downloadServerXlsx, historyXlsxUrl, type ScratchHistoryFilters } from '@/lib/scratch/history';
import { ErrorBox, WithScratchCampaign } from '../_components/scratch-shared';

export default function ScratchReportsPage() {
  return (
    <WithScratchCampaign>{(me, campaign, picker) => <Reports key={campaign.id} me={me} campaign={campaign} picker={picker} />}</WithScratchCampaign>
  );
}

function Reports({ me, campaign, picker }: { me: ScratchMe; campaign: ScratchMeCampaign; picker: React.ReactNode }) {
  const sales = me.kind === 'SALES';
  const [f, setF] = useState<ScratchHistoryFilters>({ scope: sales ? 'team' : 'all' });
  const [state, setState] = useState<{ busy: boolean; error: string | null; done: string | null }>({ busy: false, error: null, done: null });
  const set = (patch: Partial<ScratchHistoryFilters>) => setF((d) => ({ ...d, ...patch }));

  const download = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setState({ busy: true, error: null, done: null });
    const r = await downloadServerXlsx(historyXlsxUrl(campaign.id, f), `scratch-history-${campaign.code}.xlsx`);
    setState(r.ok ? { busy: false, error: null, done: `Saved ${r.filename}.` } : { busy: false, error: r.message, done: null });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <h1 className="text-xl font-semibold text-gray-900">Reports</h1>
          <p className="text-sm text-gray-500">
            {sales ? 'Downloads for you and everyone below you.' : 'Downloads for the whole brand.'}
            {me.readOnly ? ' View only.' : ''}
          </p>
        </div>
        <div className="w-full min-w-0 sm:ml-auto sm:w-auto">{picker}</div>
      </div>

      {!me.canExport ? (
        <Card>
          <CardContent className="py-5 text-sm text-gray-700 space-y-2" data-testid="reports-no-download">
            <p className="font-medium text-gray-900">Excel downloads are for Zonal and National heads, head office, Gifsy and MIS.</p>
            <p>
              Your team&apos;s redemptions are on the{' '}
              <Link href="/scratch/transactions" className="text-blue-700 underline">
                Transactions
              </Link>{' '}
              screen, and links the outlet has not used yet are on the{' '}
              <Link href="/scratch/unclaimed" className="text-blue-700 underline">
                Unclaimed
              </Link>{' '}
              screen.
            </p>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>Redemption history (Excel)</CardTitle>
            <CardDescription>
              One row per card: outlet, the rep and the managers above them, zone, club, amount, when it was scratched, approval, payment (UTR and
              date) and whether the link reached the outlet on WhatsApp and SMS.
              {me.seesAmounts ? '' : ' Cards the outlet has not scratched yet show “Hidden until scratched”.'}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={download} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-label="History filters">
              {sales && (
                <label className="flex flex-col text-xs text-gray-600">
                  Whose
                  <select aria-label="Whose" className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm" value={f.scope} onChange={(e) => set({ scope: e.target.value as 'team' | 'mine' })}>
                    <option value="team">Me and my team</option>
                    <option value="mine">Only mine</option>
                  </select>
                </label>
              )}
              <label className="flex flex-col text-xs text-gray-600">
                Club
                <select aria-label="Club" className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm" value={f.clubId ?? ''} onChange={(e) => set({ clubId: e.target.value })}>
                  <option value="">Any</option>
                  {campaign.clubs.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col text-xs text-gray-600">
                Outlet list
                <select aria-label="Outlet list" className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm" value={f.inList ?? ''} onChange={(e) => set({ inList: e.target.value as '' | 'true' | 'false' })}>
                  <option value="">All outlets</option>
                  <option value="false">Not in list only</option>
                  <option value="true">In list only</option>
                </select>
              </label>
              <label className="flex flex-col text-xs text-gray-600">
                Redeemed from
                <input type="date" aria-label="From" className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm" value={f.from ?? ''} onChange={(e) => set({ from: e.target.value })} />
              </label>
              <label className="flex flex-col text-xs text-gray-600">
                Redeemed to
                <input type="date" aria-label="To" className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm" value={f.to ?? ''} onChange={(e) => set({ to: e.target.value })} />
              </label>
              <label className="flex flex-col text-xs text-gray-600">
                Search
                <input
                  type="search"
                  aria-label="Search"
                  placeholder="Outlet ID, name or ref"
                  className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm"
                  value={f.q ?? ''}
                  onChange={(e) => set({ q: e.target.value })}
                />
              </label>
              <div className="sm:col-span-2 lg:col-span-3">
                <Button type="submit" size="sm" disabled={state.busy} className="min-h-11 sm:min-h-0">
                  {state.busy ? <Loader2 className="w-4 h-4 animate-spin mr-1" aria-hidden="true" /> : <Download className="w-4 h-4 mr-1" aria-hidden="true" />}
                  {state.busy ? 'Preparing the file…' : 'Download Excel'}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}
      {state.error && <ErrorBox message={`The history download failed: ${state.error}`} />}
      {state.done && (
        <p role="status" className="text-sm text-emerald-700">
          {state.done}
          {me.seesAmounts ? '' : ' Amounts of cards not yet scratched are written as “Hidden until scratched”.'}
        </p>
      )}
    </div>
  );
}
