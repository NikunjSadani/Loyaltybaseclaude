'use client';

/** /wheel/setup — every campaign of this client, and a new one. */
import React, { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { ErrorBox, Loading } from '../../scratch/_components/scratch-shared';
import { Empty, LINK, StateBadge, TableBox } from '../results/_components/results-ui';
import { campaignDates, count } from '../results/_lib/results-text';
import { FailureBox, failureText, Section, STACK, STACK_CELL, TextField, useErrors, useMessage, useNewAction, useUnsaved } from './_components/setup-ui';
import { codeError, istToIso } from './_lib/convert';
import { useBusy, useFetch } from './_lib/hooks';
import { paths, setupApi, type CampaignListItem, type Failure } from './_lib/setup-api';

export default function WheelSetupPage() {
  const { load, retry } = useFetch('campaigns', () => setupApi.campaigns());
  const [adding, setAdding] = useState(false);
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-gray-900">Set up campaigns</h1>
          <p className="text-sm text-gray-600">Choose a campaign to change or run it. All times are India time.</p>
        </div>
        {!adding && (
          <Button variant="primary" className="min-h-11" onClick={() => setAdding(true)}>
            New campaign
          </Button>
        )}
      </div>
      {adding && <NewCampaign onCancel={() => setAdding(false)} />}
      {load.status === 'loading' && <Loading label="Loading campaigns…" />}
      {load.status === 'error' && <ErrorBox message={`Couldn't load the campaigns: ${failureText(load.failure)}`} onRetry={retry} />}
      {load.status === 'ready' && (load.data.items.length === 0 ? <Empty title="No campaigns yet">Press “New campaign” to make the first one.</Empty> : <CampaignTable items={load.data.items} />)}
    </div>
  );
}

function CampaignTable({ items }: { items: CampaignListItem[] }) {
  return (
    <TableBox label="Campaigns">
      <table {...STACK.table}>
        <caption className="sr-only">Campaigns</caption>
        <thead {...STACK.head}>
          <tr role="row" className="border-b border-gray-200 text-left text-xs font-medium text-gray-600">
            <th scope="col" className="px-3 py-2">Campaign</th>
            <th scope="col" className="px-3 py-2">Status</th>
            <th scope="col" className="px-3 py-2">Dates</th>
            <th scope="col" className="px-3 py-2 text-right">Outlets</th>
            <th scope="col" className="px-3 py-2 text-right">Spins used</th>
            <th scope="col" className="px-3 py-2 text-right">Winners</th>
          </tr>
        </thead>
        <tbody {...STACK.body}>
          {items.map((c) => (
            <tr key={c.id} {...STACK.row}>
              <th scope="row" role="rowheader" className={`${STACK_CELL} font-normal`}>
                <Link href={paths.campaign(c.id)} className={`${LINK} inline-flex min-h-9 min-w-0 max-w-full items-center break-words`}>
                  {c.name}
                </Link>
                <span className="block break-all text-xs text-gray-600">Code: {c.code}</span>
              </th>
              <td role="cell" className={STACK_CELL}><StateBadge state={c.state} closedAt={c.closedAt} /></td>
              <td role="cell" className={`${STACK_CELL} text-gray-700`}>{campaignDates(c)}</td>
              <td role="cell" data-label="Outlets" className={`${STACK_CELL} tabular-nums md:text-right`}>{count(c.outlets)}</td>
              <td role="cell" data-label="Spins used" className={`${STACK_CELL} whitespace-nowrap tabular-nums md:text-right`}>{count(c.spinsUsed)} of {count(c.spinsTotal)}</td>
              <td role="cell" data-label="Winners" className={`${STACK_CELL} tabular-nums md:text-right`}>{count(c.winners)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableBox>
  );
}

function NewCampaign({ onCancel }: { onCancel: () => void }) {
  const router = useRouter();
  const [v, setV] = useState({ name: '', code: '', start: '', end: '' });
  const set = (name: keyof typeof v) => (value: string) => setV((old) => ({ ...old, [name]: value }));
  const { formRef, errors, check } = useErrors();
  const { busy, run } = useBusy();
  const [failure, setFailure] = useMessage<Failure>();
  const begin = useNewAction();
  // Stays true on success: the button must not work again while the next screen opens.
  const [created, setCreated] = useState(false);
  useUnsaved(Object.values(v).some((x) => x !== ''));

  const submit = async () => {
    begin();
    const start = istToIso(v.start);
    const end = istToIso(v.end);
    const fine = check({
      name: !v.name.trim() && 'Type a name.',
      code: codeError(v.code),
      start: !start.ok && 'Type a full date and time.',
      end: !end.ok ? 'Type a full date and time.' : v.start && v.end && v.end <= v.start && 'The end must be after the start.',
    });
    if (!fine || !start.ok || !end.ok || created) return;
    const r = await run(() => setupApi.createCampaign({ name: v.name.trim(), code: v.code, startAt: start.iso, endAt: end.iso }));
    if (!r) return;
    if (!r.ok) return setFailure(r.failure);
    setCreated(true);
    router.push(paths.campaign(r.data.campaign.id));
  };

  return (
    <Section title="New campaign" intro="It starts as a draft. Nobody outside Gifsy can see it until you switch it on.">
      <form
        ref={formRef}
        noValidate
        aria-label="New campaign"
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField label="Campaign name" required value={v.name} onChange={set('name')} error={errors.name} maxLength={120} />
          <TextField
            label="Campaign code"
            required
            value={v.code}
            onChange={(code) => set('code')(code.toLowerCase())}
            error={errors.code}
            maxLength={40}
            help="Part of the link outlets open: /spin/code. It cannot change once the campaign is switched on."
          />
          <TextField label="Start (India time)" type="datetime-local" value={v.start} onChange={set('start')} error={errors.start} help="Can be set later." />
          <TextField label="End (India time)" type="datetime-local" value={v.end} onChange={set('end')} error={errors.end} help="Everything closes for outlets at this time. Can be set later." />
        </div>
        <FailureBox
          title={failure?.kind === 'unknown' ? 'It may or may not have been created' : 'Not created'}
          failure={failure?.kind === 'unknown' ? { kind: 'unknown', message: `${failure.message} Reload this page and look for the campaign in the list before you try again.` } : failure}
        />
        <div className="flex gap-2">
          <Button type="submit" variant="primary" className="min-h-11" loading={busy || created}>
            Create the draft
          </Button>
          <Button type="button" variant="outline" className="min-h-11" onClick={onCancel} disabled={busy || created}>
            Cancel
          </Button>
        </div>
      </form>
    </Section>
  );
}
