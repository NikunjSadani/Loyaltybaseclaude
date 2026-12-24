'use client';

/**
 * /scratch/setup/campaigns/[campaignId] — campaign details + the redemption switch (WP-W1, design §5.1).
 * The "Ready to switch on?" panel lists EVERY gap the server would refuse on (templates incl. OTP, DLT link prefix,
 * clubs/bands, cards) and every warning; switch-on asks for confirmation; refusals list every reason.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Modal } from '@/components/ui/modal';
import { Spinner } from '@/components/ui/spinner';
import {
  LIVE_STATE_LABEL,
  problemsOf,
  scratchSetupApi,
  type CampaignInput,
  type ScratchCampaignDetail,
} from '@/lib/scratch/setup';
import { CampaignForm } from '../_components/campaign-form';
import { CampaignTabs, liveStateBadgeVariant, ProblemList, SuccessNote, WarningList } from '../_components/setup-ui';
import { useRefreshScratchMe } from '@/lib/scratch/me';
import { measureOf } from '@/lib/scratch/measure';

/** Whether the measure can still change — the same rule the form is given. */
const measureLockOf = (d: ScratchCampaignDetail): boolean => d.measureLocked ?? d.campaign.measureLocked ?? d.cardsExist;

export default function ScratchCampaignDetailPage() {
  const params = useParams<{ campaignId: string }>();
  const campaignId = String(params?.campaignId ?? '');
  const [detail, setDetail] = useState<ScratchCampaignDetail | null>(null);
  const [loadError, setLoadError] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | boolean>(null);
  const [formKey, setFormKey] = useState(0);
  // Name / dates / on-off changes must reach the portal pages (campaign picker, closed banner) without a reload.
  const refreshMe = useRefreshScratchMe();

  const load = useCallback(async (): Promise<ScratchCampaignDetail | null> => {
    const r = await scratchSetupApi.campaign(campaignId);
    if (r.ok) {
      setDetail(r.data);
      setLoadError([]);
      return r.data;
    }
    setLoadError(problemsOf(r));
    return null;
  }, [campaignId]);

  useEffect(() => {
    if (campaignId) void load();
  }, [campaignId, load]);

  async function save(input: CampaignInput) {
    setBusy(true);
    setProblems([]);
    setNote(null);
    setWarnings([]);
    const r = await scratchSetupApi.updateCampaign(campaignId, input);
    setBusy(false);
    if (!r.ok) {
      setProblems(problemsOf(r));
      // The radio must show what the SERVER has (e.g. 409 "measure locked — cards exist"): re-read the campaign and
      // remount the form when the refused save tried to change the measure, or the server's measure / lock differs
      // from what the form was opened with. Other refusals keep everything typed. The refusal stays on screen.
      const fresh = await load();
      if (
        input.measure !== undefined ||
        (fresh && detail && (measureOf(fresh.campaign) !== measureOf(detail.campaign) || measureLockOf(fresh) !== measureLockOf(detail)))
      )
        setFormKey((k) => k + 1);
      return;
    }
    setNote('Campaign saved.');
    // Server-side warnings (e.g. the measure changed while clubs exist — their minimums are now read in the new
    // unit) must be shown loudly, never dropped (owner rule: no silent pass-through).
    const saved = r.data as { warnings?: unknown };
    if (Array.isArray(saved?.warnings)) setWarnings(saved.warnings.filter((w): w is string => typeof w === 'string'));
    await Promise.all([load(), refreshMe()]);
    setFormKey((k) => k + 1);
  }

  async function doSwitch(on: boolean) {
    setConfirm(null);
    setBusy(true);
    setProblems([]);
    setNote(null);
    setWarnings([]);
    const r = await scratchSetupApi.switchCampaign(campaignId, on);
    setBusy(false);
    if (!r.ok) {
      setProblems(problemsOf(r));
      return;
    }
    setWarnings(r.data.warnings);
    setNote(
      r.data.changed
        ? on
          ? 'Campaign switched ON — reps can now redeem while the dates allow.'
          : 'Campaign switched OFF — new redemptions and outlet links stop now; approvals and payouts continue.'
        : `The campaign was already ${on ? 'on' : 'off'}.`,
    );
    await Promise.all([load(), refreshMe()]);
  }

  if (!campaignId) return null;
  if (!detail) {
    return (
      <div className="mx-auto max-w-5xl space-y-4 p-4">
        <ProblemList title="Couldn't load this campaign" problems={loadError} />
        {!loadError.length && (
          <div className="py-10 text-center">
            <Spinner />
          </div>
        )}
      </div>
    );
  }

  const c = detail.campaign;
  // Head office / Gifsy can move cards while it is off, but never after the end date.
  const poolCanMove = Date.now() <= Date.parse(c.endsAt);
  const r = detail.readiness;
  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4">
      <CampaignTabs campaignId={campaignId} active="details" />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold text-gray-900">
          {c.name} <span className="text-gray-400">· {c.code}</span>
        </h1>
        <Badge variant={liveStateBadgeVariant(c.liveState)}>{LIVE_STATE_LABEL[c.liveState]}</Badge>
      </div>

      {/* A failed refresh (after a save / switch) is shown too — the page keeps the last good copy. */}
      <ProblemList title="Couldn't refresh this campaign — what you see may be out of date" problems={loadError} />
      <ProblemList title="Not done" problems={problems} />
      <SuccessNote text={note} />
      <WarningList title="Please note" warnings={warnings} />

      <Card>
        <CardHeader>
          <CardTitle>Redemption switch</CardTitle>
          <CardDescription>
            {c.redemptionOn
              ? `ON. Switching off stops new redemptions, card moves by the sales team and outlet links at once.${poolCanMove ? ' Head office and Gifsy can still move cards.' : ''}`
              : 'OFF. Switching on needs everything below to be in place.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-gray-600">
            Outlet links will start with <code className="rounded bg-gray-100 px-1">{r.linkPrefix}</code>
          </p>
          {r.gaps.length ? (
            <ProblemList title={`Not ready to switch on (${r.gaps.length})`} problems={r.gaps} />
          ) : (
            <p className="text-sm text-green-700">Everything needed to switch on is in place.</p>
          )}
          <WarningList title="Warnings (do not block switch-on)" warnings={r.warnings} />
          {c.redemptionOn ? (
            <Button variant="destructive" onClick={() => setConfirm(false)} disabled={busy}>
              Switch off
            </Button>
          ) : (
            <Button variant="primary" onClick={() => setConfirm(true)} disabled={busy}>
              Switch on
            </Button>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Details</CardTitle>
          <CardDescription>Outlet-ID format now: {c.outletIdFormatText}</CardDescription>
        </CardHeader>
        <CardContent>
          <CampaignForm key={formKey} initial={c} cardsExist={detail.cardsExist}
            measureLocked={measureLockOf(detail)}
            clubCount={detail.clubs.length}
            submitLabel="Save details" busy={busy} onSubmit={save} />
        </CardContent>
      </Card>

      <Modal
        open={confirm !== null}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={confirm ? 'Switch this campaign on?' : 'Switch this campaign off?'}
        description={
          confirm
            ? 'Reps will be able to redeem cards to outlets while the campaign dates allow.'
            : `New redemptions, card moves by the sales team and every outlet link stop immediately.${poolCanMove ? ' Head office and Gifsy can still allocate and retrieve cards.' : ''} HO approvals and payouts continue.`
        }
      >
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setConfirm(null)}>
            Cancel
          </Button>
          <Button variant={confirm ? 'primary' : 'destructive'} onClick={() => void doSwitch(confirm === true)}>
            {confirm ? 'Yes, switch on' : 'Yes, switch off'}
          </Button>
        </div>
      </Modal>
    </div>
  );
}
