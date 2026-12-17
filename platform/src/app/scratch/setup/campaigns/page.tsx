'use client';

/**
 * /scratch/setup/campaigns — campaign list + create (WP-W1, design §5.1 / §7.1). GIFSY_ADMIN only (assumed into the
 * brand); the API re-checks role + tenant + module flag and every refusal is listed in full.
 */

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Plus } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Spinner } from '@/components/ui/spinner';
import {
  LIVE_STATE_LABEL,
  istHumanDate,
  problemsOf,
  scratchSetupApi,
  type CampaignInput,
  type ScratchCampaignListItem,
} from '@/lib/scratch/setup';
import { CampaignForm } from './_components/campaign-form';
import { measureOf } from '@/lib/scratch/measure';
import { liveStateBadgeVariant, ProblemList, SuccessNote } from './_components/setup-ui';
import { useRefreshScratchMe } from '@/lib/scratch/me';

const countOf = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

export default function ScratchCampaignsPage() {
  const [rows, setRows] = useState<ScratchCampaignListItem[] | null>(null);
  const [loadError, setLoadError] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  const [note, setNote] = useState<string | null>(null);
  // A new campaign must show up on Dashboard / Transactions / Approvals / Payments without a reload.
  const refreshMe = useRefreshScratchMe();

  const load = useCallback(async () => {
    const r = await scratchSetupApi.campaigns();
    if (r.ok) {
      setRows(r.data);
      setLoadError([]);
    } else {
      setRows([]);
      setLoadError(problemsOf(r));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function create(input: CampaignInput) {
    setBusy(true);
    setProblems([]);
    setNote(null);
    const r = await scratchSetupApi.createCampaign(input);
    setBusy(false);
    if (!r.ok) {
      setProblems(problemsOf(r));
      return;
    }
    setCreating(false);
    setNote(`Campaign ${r.data.code} created. Next: add clubs, templates and cards, then switch it on.`);
    await Promise.all([load(), refreshMe()]);
  }

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold text-gray-900">Scratch-card campaigns</h1>
          <p className="text-sm text-gray-500">Gifsy setup for this brand: campaigns, clubs, templates and the on/off switch.</p>
        </div>
        {!creating && (
          <Button variant="primary" onClick={() => setCreating(true)}>
            <Plus className="mr-1 h-4 w-4" aria-hidden /> New campaign
          </Button>
        )}
      </div>

      <ProblemList title="Couldn't load campaigns" problems={loadError} />
      <SuccessNote text={note} />

      {creating && (
        <Card>
          <CardHeader>
            <CardTitle>New campaign</CardTitle>
            <CardDescription>It starts switched off. Templates and clubs come next.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <ProblemList title="Campaign not created" problems={problems} />
            <CampaignForm submitLabel="Create campaign" busy={busy} onSubmit={create} />
            <Button variant="ghost" onClick={() => setCreating(false)} disabled={busy}>
              Cancel
            </Button>
          </CardContent>
        </Card>
      )}

      {rows === null ? (
        <div className="py-10 text-center">
          <Spinner />
        </div>
      ) : rows.length === 0 && !loadError.length ? (
        <p className="rounded-lg border border-dashed border-gray-300 p-6 text-center text-sm text-gray-500">No campaigns yet.</p>
      ) : (
        <ul className="space-y-3">
          {rows.map((c) => (
            <li key={c.id}>
              <Card>
                <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
                  <div>
                    <p className="font-medium text-gray-900">
                      {c.name} <span className="text-gray-400">· {c.code}</span>
                    </p>
                    <p className="text-sm text-gray-500">
                      {istHumanDate(c.startsAt)} to {istHumanDate(c.endsAt)} (IST) · {countOf(c.clubCount, 'club')} ·{' '}
                      {countOf(c.cardCount, 'card')}
                      {measureOf(c) === 'VALUE_INR' ? ' · measured by purchase value (₹)' : ''}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant={liveStateBadgeVariant(c.liveState)}>
                      {LIVE_STATE_LABEL[c.liveState]}
                    </Badge>
                    <Link
                      href={`/scratch/setup/campaigns/${encodeURIComponent(c.id)}`}
                      className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50"
                    >
                      Open
                    </Link>
                  </div>
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
