'use client';

/** One listed outlet: its details, spins, own win chance, mobile and link to a registered outlet. */
import React, { useEffect, useRef, useState } from 'react';
import { claimText, count, plural } from '../../results/_lib/results-text';
import { errorOf, numberOf, parseCount, parsePercent, percentInput, percentText } from '../_lib/convert';
import { ruleFor } from '../_lib/gaps';
import { useRecord, type RecordStore } from '../_lib/hooks';
import { findEntry, setupApi, type EntryEdit, type Entry, type Tier } from '../_lib/setup-api';
import { EditForm, type ConfirmFailure, type ConfirmSpec } from './edit-form';
import { DoneMessage, Figures, Notice, RadioField, Section, SelectField, TextField, useBringTo, useMessage, type Done } from './setup-ui';
import { fullChanceQuestion } from './tier-parts';

type Store = RecordStore<Entry>;
interface PartProps {
  campaignId: string;
  store: Store;
}

/** "Saved", with whatever the API adds about this outlet. */
const saved = (text: string) => (e: Entry): Done => ({ text, notes: e.notes });

/** Null (the tier and zone's chance) and 0 (never wins) are different things and are always worded differently. */
export function chanceText(e: Pick<Entry, 'winChanceBp' | 'tierId' | 'zoneName'>, tiers: readonly Tier[]): string {
  if (e.winChanceBp === null) {
    const rule = ruleFor(tiers, e.tierId, e.zoneName);
    return rule ? `Tier and zone: ${percentText(rule.winChanceBp)}` : 'Tier and zone: not set';
  }
  return e.winChanceBp === 0 ? 'Own: 0% (never wins)' : `Own: ${percentText(e.winChanceBp)}`;
}

const warningsOf = (f: ConfirmFailure) => f.warnings.map((w) => (typeof w === 'string' ? w : w.message));

function MoreWarnings({ warnings }: { warnings: string[] }) {
  if (warnings.length === 0) return null;
  return (
    <Notice>
      <p className="font-semibold">Check this first:</p>
      <ul className="list-disc space-y-1 pl-5">
        {warnings.map((w, i) => (
          <li key={i} className="break-words">
            {w}
          </li>
        ))}
      </ul>
    </Notice>
  );
}

const warningsQuestion = (title: string, confirmText: string) => (f: ConfirmFailure): ConfirmSpec => {
  const warnings = warningsOf(f);
  return {
    title,
    confirmText,
    destructive: true,
    // The first says what will happen, and is read out when the question opens.
    description: warnings[0] ?? f.message,
    body: <MoreWarnings warnings={warnings.slice(1)} />,
  };
};

/** The registered outlet's name and mobile are known only from the API's own sentence, which is shown whole. */
const linkQuestion = (e: Entry) => (f: ConfirmFailure, typed: { code: string }): ConfirmSpec => {
  const [first = f.message, ...more] = warningsOf(f);
  const lines = [
    ['Outlet in this list', e.name],
    ['Its mobile now', e.mobile || 'None usable'],
    ['Registered outlet ID', typed.code.trim()],
  ];
  return {
    title: 'Link to this registered outlet?',
    confirmText: 'Yes, link them for good',
    destructive: true,
    description: 'Check that both are the same outlet.',
    body: (
      <>
        <dl className="divide-y divide-gray-200 rounded-lg border border-gray-300 px-3 text-base text-gray-900">
          {lines.map(([name, value]) => (
            <div key={name} className="flex flex-wrap justify-between gap-x-4 py-2">
              <dt>{name}</dt>
              <dd className="min-w-0 break-words font-semibold">{value}</dd>
            </div>
          ))}
        </dl>
        <p role="alert" className="break-words text-base font-medium text-gray-900">
          {first}
        </p>
        <MoreWarnings warnings={more} />
      </>
    ),
  };
};

export function EntryPanel({ campaignId, initial, tiers, stopped }: { campaignId: string; initial: Entry; tiers: Tier[]; stopped: boolean }) {
  const store = useRecord(initial, (known) => findEntry(campaignId, known));
  const e = store.data;
  // The form to link goes once the outlet is linked, also when only a reload shows it, so this message lives here.
  const [linkedNote, setLinkedNote] = useMessage<Done>();
  const { ref: linkedRef, bring } = useBringTo<HTMLDivElement>();
  const wasLinked = useRef(e.linkedOutlet !== null);
  useEffect(() => {
    if (wasLinked.current || e.linkedOutlet === null) return;
    wasLinked.current = true;
    setLinkedNote({ text: 'The outlet is linked.', notes: e.notes });
    bring();
  }, [e, setLinkedNote, bring]);
  return (
    <div className="space-y-5">
      <h2 className="break-words text-lg font-semibold text-gray-900">{e.name}</h2>
      {linkedNote && (
        <div ref={linkedRef} tabIndex={-1} className="scroll-mt-28 space-y-3">
          <DoneMessage done={linkedNote} />
        </div>
      )}
      <Figures
        label="This outlet"
        items={[
          ['Outlet ID', e.outletCode ?? 'None'],
          ['Mobile for the one-time password (OTP)', e.mobile || 'None usable'],
          ['Tier and zone', `${e.tierName}, ${e.zoneName}`],
          ['Spins used', `${count(e.spinsUsed)} of ${count(e.spinsTotal)}`],
          ['Win chance', chanceText(e, tiers)],
        ]}
      />
      {e.mobileProblem && (
        <Notice>
          <p className="font-semibold">Nobody can sign in for this outlet now.</p>
          <p>{e.mobileProblem}</p>
        </Notice>
      )}
      <ul className="space-y-1 text-sm text-gray-700">
        <li>
          {e.linkedOutlet
            ? `Linked to registered outlet ${e.linkedOutlet.outletCode} (${e.linkedOutlet.name})${e.linkedOutlet.isActive ? '' : ', which is not active in Loyaltybase'}.`
            : 'Not linked to a registered outlet.'}
        </li>
        <li>{e.win ? `Has won. ${claimText(e.win.claimStatus)}${e.win.prizeName ? `: ${e.win.prizeName}` : ''}.` : 'Has not won.'}</li>
        <li>
          {e.employeeCode ? `Sales person: ${e.employeeName ?? 'unknown'} (${e.employeeCode}).` : 'No sales person in the list.'}
          {e.employeeActive === false && ' This employee is not active, so nobody in sales may see this outlet.'}
        </li>
        {e.staffMobileAccepted && <li>This mobile belongs to a staff member; that was accepted.</li>}
      </ul>

      <DetailsPart campaignId={campaignId} store={store} tiers={tiers} stopped={stopped} />
      {stopped ? (
        <Notice tone="plain">This campaign has stopped, so spins, the mobile and the link can no longer change.</Notice>
      ) : (
        <>
          <SpinsPart campaignId={campaignId} store={store} />
          <MobilePart campaignId={campaignId} store={store} />
          {!e.linkedOutlet && <LinkPart campaignId={campaignId} store={store} />}
        </>
      )}
    </div>
  );
}

function DetailsPart({ campaignId, store, tiers, stopped }: PartProps & { tiers: Tier[]; stopped: boolean }) {
  const e = store.data;
  const frozen = stopped || e.spinsUsed > 0;
  const chanceOf = (v: { mode: string; chance: string }) => (v.mode === 'OWN' ? numberOf(parsePercent(v.chance)) : null);
  return (
    <Section title="Details and win chance">
      <EditForm
        store={store}
        label="Details and win chance"
        bringTo
        saved={{
          name: e.name,
          state: e.state ?? '',
          email: e.email ?? '',
          cases: e.casesPurchased === null ? '' : String(e.casesPurchased),
          employee: e.employeeCode ?? '',
          tier: e.tierId,
          zone: e.zoneName,
          mode: e.winChanceBp === null ? 'TIER' : 'OWN',
          chance: e.winChanceBp === null ? '' : percentInput(e.winChanceBp),
          reason: '',
        }}
        names={{ name: 'Outlet name', state: 'State', email: 'Email', cases: 'Cases purchased', employee: 'Employee code', tier: 'Tier', zone: 'Zone', mode: 'Which win chance', chance: 'Own win chance' }}
        done={saved('The outlet is saved.')}
        confirm={fullChanceQuestion}
        validate={(v, changed) => ({
          name: !v.name.trim() && 'Type a name.',
          email: !!v.email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email.trim()) && 'This is not a full email address.',
          cases: !!v.cases.trim() && !/^\d{1,10}(\.\d{1,2})?$/.test(v.cases.trim()) && 'Type a number, 0 or more, with at most 2 decimals.',
          zone: (changed.has('tier') || changed.has('zone')) && !ruleFor(tiers, v.tier, v.zone) && 'This tier has no win chance and winner limit for that zone. Choose another zone, or add it under Tiers and gifts.',
          chance: v.mode === 'OWN' && errorOf(parsePercent(v.chance)),
          reason: changed.size === 1 && changed.has('reason') && 'Nothing else was changed yet.',
        })}
        send={({ latest, values: v, changed, confirmed }) => {
          const body: EntryEdit = { version: latest.version };
          if (changed.has('name')) body.name = v.name.trim();
          if (changed.has('state')) body.state = v.state.trim() || null;
          if (changed.has('email')) body.email = v.email.trim() || null;
          if (changed.has('cases')) body.casesPurchased = v.cases.trim() || null;
          if (changed.has('employee')) body.employeeCode = v.employee.trim() || null;
          if (changed.has('tier')) body.tierId = v.tier;
          if (changed.has('tier') || changed.has('zone')) body.zoneName = v.zone;
          if (changed.has('mode') || changed.has('chance')) body.winChanceBp = chanceOf(v);
          if (confirmed) body.acceptFullChance = true;
          if (v.reason.trim()) body.reason = v.reason.trim();
          return setupApi.updateEntry(campaignId, latest.id, body);
        }}
        fields={(d, errors) => {
          const zones = tiers.find((t) => t.id === d.values.tier)?.rules.map((r): [string, string] => [r.zoneName, r.zoneName]) ?? [];
          const rule = ruleFor(tiers, d.values.tier, d.values.zone);
          const why = stopped ? 'The campaign has stopped.' : e.spinsUsed > 0 ? 'Fixed, because this outlet has already spun.' : undefined;
          return (
            <>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <TextField label="Outlet name" required value={d.values.name} onChange={(v) => d.set('name', v)} error={errors.name} maxLength={200} />
                <TextField label="State" value={d.values.state} onChange={(v) => d.set('state', v)} maxLength={100} />
                <TextField label="Email" type="email" value={d.values.email} onChange={(v) => d.set('email', v)} error={errors.email} maxLength={200} />
                <TextField label="Cases purchased" inputMode="decimal" value={d.values.cases} onChange={(v) => d.set('cases', v)} error={errors.cases} help="Shown on the wheel page. Empty: not shown." />
                <TextField label="Employee code" value={d.values.employee} onChange={(v) => d.set('employee', v)} maxLength={64} help="The sales person who looks after this outlet. Not a zonal admin." />
                <span className="hidden lg:block" />
                <SelectField label="Tier" value={d.values.tier} onChange={(v) => d.set('tier', v)} options={tiers.map((t) => [t.id, t.name])} disabled={frozen} help={why} />
                <SelectField label="Zone" value={d.values.zone} onChange={(v) => d.set('zone', v)} options={zones} error={errors.zone} disabled={frozen} help={why} />
              </div>
              <RadioField
                legend="Win chance"
                disabled={stopped}
                value={d.values.mode}
                onChange={(v) => d.set('mode', v)}
                options={[
                  ['TIER', `Use the chance of its tier and zone${rule ? ` (now ${percentText(rule.winChanceBp)})` : ''}`],
                  ['OWN', 'Use a chance only for this outlet'],
                ]}
              />
              {d.values.mode === 'OWN' && (
                <TextField
                  className="max-w-xs"
                  label="Own win chance (%)"
                  required
                  inputMode="decimal"
                  value={d.values.chance}
                  onChange={(v) => d.set('chance', v)}
                  error={errors.chance}
                  disabled={stopped}
                  help="0 means this outlet never wins."
                />
              )}
              <TextField label="Reason (optional, kept in the history)" value={d.values.reason} onChange={(v) => d.set('reason', v)} error={errors.reason} maxLength={500} />
            </>
          );
        }}
      />
    </Section>
  );
}

function SpinsPart({ campaignId, store }: PartProps) {
  const e = store.data;
  const won = e.win !== null;
  /** The total this form was filled in against: "add 5" must not be repeated on a total that already holds it. */
  const [seen, setSeen] = useState(e.spinsTotal);
  return (
    <Section title="Spins" intro={`Now ${plural(e.spinsTotal, 'spin')} in all: ${count(e.spinsUsed)} used, ${count(e.spinsTotal - e.spinsUsed)} left.`}>
      {won && <Notice>This outlet has already won, so no spins can be added. The total can only be lowered.</Notice>}
      <EditForm
        store={store}
        label="Spins"
        bringTo
        saved={{ mode: won ? 'SET' : 'ADD', n: '', reason: '' }}
        names={{ mode: 'What to do', n: 'Number', reason: 'Reason' }}
        done={saved('The spins are saved.')}
        submitText="Save spins"
        onSaved={(latest) => setSeen(latest.spinsTotal)}
        validate={(v) => {
          const n = parseCount(v.n, 'The number of spins', v.mode === 'ADD' ? 1 : 0);
          if (!n.ok) return { n: n.error };
          if (v.mode === 'SET' && n.value < e.spinsUsed) return { n: `The total cannot go below the ${count(e.spinsUsed)} already used.` };
          return { n: won && (v.mode === 'ADD' || n.value > e.spinsTotal) && 'This outlet has already won, so spins cannot be added.' };
        }}
        send={({ latest, values }) =>
          setupApi.setSpins(campaignId, latest.id, {
            version: latest.version,
            mode: values.mode === 'SET' ? 'SET' : 'ADD',
            n: numberOf(parseCount(values.n, 'Spins')),
            reason: values.reason.trim() || undefined,
          })
        }
        fields={(d, errors) => {
          const n = parseCount(d.values.n, 'Spins');
          return (
            <>
              <RadioField
                legend="What to do"
                value={d.values.mode}
                onChange={(v) => d.set('mode', v)}
                options={[
                  ['ADD', 'Add to the total'],
                  ['SET', 'Replace the total'],
                ]}
              />
              <TextField
                className="max-w-xs"
                label={d.values.mode === 'ADD' ? 'Spins to add' : 'New total'}
                required
                inputMode="numeric"
                value={d.values.n}
                onChange={(v) => d.set('n', v)}
                error={errors.n}
                help={n.ok ? `The total will be ${count(d.values.mode === 'ADD' ? e.spinsTotal + n.value : n.value)}.` : undefined}
              />
              {seen !== e.spinsTotal && (
                <Notice>
                  The total was {count(seen)} when you opened this, and is now {count(e.spinsTotal)}. {d.values.mode === 'ADD' && 'If your spins are already in it, do not add them again.'}
                </Notice>
              )}
              <TextField label="Reason (optional, kept in the history)" value={d.values.reason} onChange={(v) => d.set('reason', v)} maxLength={500} />
            </>
          );
        }}
      />
    </Section>
  );
}

const mobileError = (raw: string) => !/^(\+?91|0)?[6-9]\d{9}$/.test(raw.replace(/[\s-]/g, '')) && 'Type a 10-digit mobile number.';
const reasonError = (raw: string) => !raw.trim() && 'Give a reason. It is kept in the history.';

function MobilePart({ campaignId, store }: PartProps) {
  const linked = store.data.linkedOutlet !== null;
  return (
    <Section
      title="Change mobile"
      intro={
        linked
          ? 'This outlet is linked, so the mobile registered in Loyaltybase is used: change it there. It can be changed here only while the registered outlet has no usable mobile.'
          : 'The outlet keeps its entry and its spins. The old mobile stops working at once.'
      }
    >
      <EditForm
        store={store}
        label="Change mobile"
        bringTo
        saved={{ mobile: '', reason: '' }}
        names={{ mobile: 'New mobile', reason: 'Reason' }}
        done={saved('The mobile is changed.')}
        submitText="Change mobile"
        confirm={warningsQuestion('Use this mobile?', 'Yes, use it')}
        validate={(v) => ({ mobile: mobileError(v.mobile), reason: reasonError(v.reason) })}
        send={({ latest, values, confirmed }) =>
          setupApi.changeMobile(campaignId, latest.id, { version: latest.version, mobile: values.mobile.trim(), reason: values.reason.trim(), ...(confirmed ? { accept: true } : {}) })
        }
        fields={(d, errors) => (
          <div className="grid gap-4 sm:grid-cols-2">
            <TextField label="New mobile" type="tel" required value={d.values.mobile} onChange={(v) => d.set('mobile', v)} error={errors.mobile} maxLength={20} help={store.data.mobile ? `Now ${store.data.mobile}.` : 'No usable mobile now.'} />
            <TextField label="Reason for the new mobile" required value={d.values.reason} onChange={(v) => d.set('reason', v)} error={errors.reason} maxLength={500} />
          </div>
        )}
      />
    </Section>
  );
}

function LinkPart({ campaignId, store }: PartProps) {
  return (
    <Section title="Link to a registered outlet" intro="The outlet keeps its entry and its spins, and can also spin from its own Loyaltybase login. A link cannot be removed here.">
      <EditForm
        store={store}
        label="Link to a registered outlet"
        bringTo
        saved={{ code: '', reason: '' }}
        names={{ code: 'Outlet ID', reason: 'Reason' }}
        done={saved('The outlet is linked.')}
        submitText="Link outlet"
        confirm={linkQuestion(store.data)}
        validate={(v) => ({ code: !v.code.trim() && 'Type the outlet ID used in Loyaltybase.', reason: reasonError(v.reason) })}
        send={({ latest, values, confirmed }) =>
          setupApi.link(campaignId, latest.id, { version: latest.version, outletCode: values.code.trim(), reason: values.reason.trim(), ...(confirmed ? { accept: true } : {}) })
        }
        fields={(d, errors) => (
          <div className="grid gap-4 sm:grid-cols-2">
            <TextField label="Outlet ID in Loyaltybase" required value={d.values.code} onChange={(v) => d.set('code', v)} error={errors.code} maxLength={64} />
            <TextField label="Reason for the link" required value={d.values.reason} onChange={(v) => d.set('reason', v)} error={errors.reason} maxLength={500} />
          </div>
        )}
      />
    </Section>
  );
}
