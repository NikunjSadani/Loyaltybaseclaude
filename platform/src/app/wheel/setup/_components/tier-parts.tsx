'use client';

/** Tiers: name and colours, the win chance and winner limit of each zone, and the gifts. */
import React, { useState } from 'react';
import { Button } from '@/components/ui/button';
import { count, plural, rupees } from '../../results/_lib/results-text';
import { errorOf, nameKey, numberOf, parseCount, parsePercent, parseRupees, percentInput, percentText, rupeesInput } from '../_lib/convert';
import type { RecordStore } from '../_lib/hooks';
import { setupApi, type Detail, type Gift, type Tier, type ZoneRule } from '../_lib/setup-api';
import { ColourField, colourError, mergeColours } from './campaign-forms';
import { EditForm, type ConfirmFailure, type ConfirmSpec } from './edit-form';
import { ConfirmDialog, Figures, Notice, Picture, Section, TextField, useSave } from './setup-ui';

type Store = RecordStore<Detail>;

const GRID = 'grid gap-4 sm:grid-cols-2 lg:grid-cols-3';
const sortError = (v: string) => {
  if (!v.trim()) return 'Type a number.';
  const p = parseCount(v, 'The position');
  return errorOf(p) || (numberOf(p) > 1000 && 'The position can be at most 1000.');
};
const POSITION_HELP = 'Lower numbers come first.';

/** 100% is allowed, after a clear question. */
export const fullChanceQuestion = (f: ConfirmFailure): ConfirmSpec => ({ title: 'Set the win chance to 100%?', confirmText: 'Yes, use 100%', destructive: true, description: f.message });

export function AddTier({ store }: { store: Store }) {
  return (
    <Section id="add-tier" title="Add a tier" intro="Outlets of a tier share its gifts, for example Gold and Platinum.">
      <EditForm
        store={store}
        label="Add a tier"
        saved={{ name: '' }}
        names={{ name: 'Tier name' }}
        submitText="Add tier"
        done="The tier is added. Now set its zones and gifts."
        validate={(v) => ({ name: !v.name.trim() && 'Type a name.' })}
        send={({ latest: { campaign, tiers }, values }) =>
          setupApi.createTier(campaign.id, { name: values.name.trim(), sortOrder: Math.min(1000, Math.max(0, ...tiers.map((t) => t.sortOrder + 1))) })
        }
        fields={(d, errors) => <TextField className="max-w-sm" label="Tier name" required value={d.values.name} onChange={(v) => d.set('name', v)} error={errors.name} maxLength={60} />}
      />
    </Section>
  );
}

const TIER_COLOURS: [name: string, label: string][] = [
  ['light', 'Light colour'],
  ['main', 'Main colour'],
  ['dark', 'Dark colour'],
];

export function TierCard({ tier: t, store, stopped, wantedZone }: { tier: Tier; store: Store; stopped: boolean; wantedZone: string | null }) {
  // The API's rule: before the stop, while nothing hangs on it. A gift that is no longer offered still counts.
  const removable = !stopped && t.prizes.length === 0 && t.winners === 0 && t.rules.every((r) => r.outlets === 0);
  return (
    <Section id={`tier-${t.id}`} title={`Tier ${t.name}`}>
      <Figures
        label={`Figures of tier ${t.name}`}
        items={[
          ['Gifts in stock', count(t.units.stock)],
          ['Reserved by winners', count(t.units.reserved)],
          ['Free gifts', count(t.units.free)],
          ['Winners', `${count(t.winners)} of at most ${count(t.caps)}`],
          ['Winners who have not chosen', count(t.unchosenWinners)],
        ]}
      />
      {t.caps > t.units.stock && !stopped && (
        <Notice>
          The winner limits of the zones add up to {count(t.caps)}, but only {plural(t.units.stock, 'gift')} {t.units.stock === 1 ? 'is' : 'are'} in stock. Lower the limits or add stock.
        </Notice>
      )}
      <details>
        <summary className="min-h-9 cursor-pointer text-sm font-medium text-gray-700">Change or remove this tier</summary>
        <div className="mt-3 space-y-4">
          <TierForm tier={t} store={store} />
          {removable ? <RemoveTier tier={t} store={store} /> : !stopped && <p className="text-sm text-gray-600">This tier cannot be removed: it has gifts, outlets or winners.</p>}
        </div>
      </details>

      <section aria-label={`Zones of ${t.name}`} className="space-y-3">
        <h3 className="text-sm font-semibold text-gray-900">Zones: win chance and winner limit</h3>
        {!stopped && (
          <p className="text-sm text-gray-600">
            The chance applies to every spin, so more spins mean more winners. An outlet wins at most once. When the winner limit is reached or no free gift is left, every later spin loses, even at 100%.
          </p>
        )}
        {t.rules.length === 0 && <p className="text-sm text-gray-600">No zone yet. Outlets can be listed only in a zone that has a win chance and a winner limit.</p>}
        <ul className="space-y-3">
          {t.rules.map((r) => (
            <li key={r.id} className="rounded-lg border border-gray-200 p-3">
              {stopped ? (
                <p className="text-sm text-gray-700">
                  <strong>{r.zoneName}</strong>: win chance {percentText(r.winChanceBp)}, {count(r.winners)} of at most {plural(r.cap, 'winner')}, {plural(r.outlets, 'outlet')}
                </p>
              ) : (
                <ZoneForm rule={r} tier={t} store={store} />
              )}
            </li>
          ))}
        </ul>
        {!stopped && <AddZone tier={t} store={store} wanted={wantedZone} />}
      </section>

      <section id={`gifts-${t.id}`} tabIndex={-1} aria-label={`Gifts of ${t.name}`} className="scroll-mt-28 space-y-3">
        <h3 className="text-sm font-semibold text-gray-900">Gifts</h3>
        {t.prizes.length === 0 && <p className="text-sm text-gray-600">No gift yet.</p>}
        <ul className="space-y-3">
          {t.prizes.map((p) => (
            <li key={p.id} className="rounded-lg border border-gray-200 p-3">
              <GiftCard gift={p} store={store} />
            </li>
          ))}
        </ul>
        {!stopped && <AddGift tier={t} store={store} />}
      </section>
    </Section>
  );
}

function TierForm({ tier: t, store }: { tier: Tier; store: Store }) {
  return (
    <EditForm
      store={store}
      label={`Tier ${t.name}: name, position and colours`}
      saved={{ name: t.name, order: String(t.sortOrder), light: t.colours.light ?? '', main: t.colours.main ?? '', dark: t.colours.dark ?? '' } as Record<string, string>}
      names={{ name: 'Tier name', order: 'Position', ...Object.fromEntries(TIER_COLOURS) }}
      done="The tier is saved."
      validate={(v) => {
        const colours: Record<string, string | false> = Object.fromEntries(TIER_COLOURS.map(([n]) => [n, colourError(v[n])]));
        // The wheel ignores a light or dark colour without a main one (tierLookOf in lib/spin/spin-look.ts).
        if (!v.main.trim() && (v.light.trim() || v.dark.trim())) colours.main = 'Choose the main colour too, or the others are not used.';
        return { name: !v.name.trim() && 'Type a name.', order: sortError(v.order), ...colours };
      }}
      send={({ latest, values, changed }) => {
        const now = latest.tiers.find((x) => x.id === t.id) ?? t;
        const colourKeys = new Set(TIER_COLOURS.map(([n]) => n).filter((n) => changed.has(n)));
        return setupApi.updateTier(latest.campaign.id, t.id, {
          version: now.version,
          ...(changed.has('name') ? { name: values.name.trim() } : {}),
          ...(changed.has('order') ? { sortOrder: numberOf(parseCount(values.order, 'The position')) } : {}),
          ...(colourKeys.size ? { colours: mergeColours(now.colours, values, colourKeys) } : {}),
        });
      }}
      fields={(d, errors) => (
        <div className={GRID}>
          <TextField label="Tier name" required value={d.values.name} onChange={(v) => d.set('name', v)} error={errors.name} maxLength={60} />
          <TextField label="Position" inputMode="numeric" value={d.values.order} onChange={(v) => d.set('order', v)} error={errors.order} help={POSITION_HELP} />
          <span className="hidden lg:block" />
          {TIER_COLOURS.map(([n, label]) => (
            <ColourField key={n} label={label} original={n === 'main' ? 'the standard look' : 'made from the main colour'} value={d.values[n]} onChange={(v) => d.set(n, v)} error={errors[n]} />
          ))}
        </div>
      )}
    />
  );
}

function RemoveTier({ tier: t, store }: { tier: Tier; store: Store }) {
  const [asking, setAsking] = useState(false);
  const { save, outcome } = useSave(store);
  const go = async () => {
    const r = await save((d) => setupApi.deleteTier(d.campaign.id, t.id, (d.tiers.find((x) => x.id === t.id) ?? t).version), 'The tier is removed.');
    if (r) setAsking(false);
  };
  return (
    <div className="space-y-2">
      {outcome}
      <Button variant="outline" className="min-h-11" disabled={store.busy} onClick={() => setAsking(true)}>
        Remove this tier
      </Button>
      {asking && (
        <ConfirmDialog title={`Remove tier ${t.name}?`} confirmText="Yes, remove it" destructive busy={store.busy} onConfirm={() => void go()} onCancel={() => setAsking(false)}
          description="Its zones, win chances and winner limits are removed too. This cannot be undone."
        />
      )}
    </div>
  );
}

const checkZone = (v: { zone: string; chance: string; cap: string }) => ({ zone: !v.zone.trim() && 'Type a zone.', chance: errorOf(parsePercent(v.chance)), cap: errorOf(parseCount(v.cap, 'The winner limit')) });

function ZoneForm({ rule: r, tier: t, store }: { rule: ZoneRule; tier: Tier; store: Store }) {
  const used = r.outlets > 0 || r.winners > 0;
  return (
    <EditForm
      store={store}
      label={`${t.name}, zone ${r.zoneName}`}
      saved={{ zone: r.zoneName, chance: percentInput(r.winChanceBp), cap: String(r.cap) }}
      names={{ zone: 'Zone', chance: 'Win chance', cap: 'Winner limit' }}
      done={`${r.zoneName} is saved.`}
      validate={checkZone}
      confirm={fullChanceQuestion}
      send={({ latest, values, changed, confirmed }) =>
        setupApi.updateRule(latest.campaign.id, r.id, {
          version: latest.tiers.flatMap((x) => x.rules).find((x) => x.id === r.id)?.version ?? r.version,
          ...(changed.has('zone') ? { zoneName: values.zone.trim() } : {}),
          ...(changed.has('chance') ? { winChanceBp: numberOf(parsePercent(values.chance)) } : {}),
          ...(changed.has('cap') ? { cap: numberOf(parseCount(values.cap, 'The winner limit')) } : {}),
          ...(confirmed ? { acceptFullChance: true } : {}),
        })
      }
      fields={(d, errors) => (
        <ZoneFields d={d} errors={errors} zoneLocked={used} zoneHelp={used ? 'Outlets are listed here, so it cannot be renamed.' : undefined} capHelp={`${plural(r.winners, 'winner')} so far, ${plural(r.outlets, 'outlet')} listed.`} />
      )}
    />
  );
}

type ZoneDraft = { values: { zone: string; chance: string; cap: string }; set: (name: 'zone' | 'chance' | 'cap', value: string) => void };
function ZoneFields({ d, errors, zoneLocked, zoneHelp, capHelp }: { d: ZoneDraft; errors: Record<string, string>; zoneLocked?: boolean; zoneHelp?: string; capHelp?: string }) {
  return (
    <div className={GRID}>
      <TextField label="Zone" required value={d.values.zone} onChange={(v) => d.set('zone', v)} error={errors.zone} maxLength={100} disabled={zoneLocked} help={zoneHelp} />
      <TextField label="Win chance (%)" required inputMode="decimal" value={d.values.chance} onChange={(v) => d.set('chance', v)} error={errors.chance} help="Of each spin, for example 12.5. 0 means nobody here wins." />
      <TextField label="Winner limit" required inputMode="numeric" value={d.values.cap} onChange={(v) => d.set('cap', v)} error={errors.cap} help={`No more outlets than this can win.${capHelp ? ` ${capHelp}` : ''}`} />
    </div>
  );
}

function AddZone({ tier: t, store, wanted }: { tier: Tier; store: Store; wanted: string | null }) {
  // From a "fix this" link: the zone is filled in until it exists.
  const zone = wanted && !t.rules.some((r) => nameKey(r.zoneName) === nameKey(wanted)) ? wanted : '';
  return (
    <div id={`add-zone-${t.id}`} tabIndex={-1} className="scroll-mt-28 rounded-lg border border-dashed border-gray-300 p-3">
      <h4 className="mb-2 text-sm font-medium text-gray-900">Add a zone to {t.name}</h4>
      <EditForm
        store={store}
        label={`Add a zone to ${t.name}`}
        saved={{ zone, chance: '', cap: '' }}
        names={{ zone: 'Zone', chance: 'Win chance', cap: 'Winner limit' }}
        submitText="Add zone"
        done="The zone is added."
        validate={checkZone}
        confirm={fullChanceQuestion}
        send={({ latest, values, confirmed }) =>
          setupApi.createRule(latest.campaign.id, t.id, {
            zoneName: values.zone.trim(),
            winChanceBp: numberOf(parsePercent(values.chance)),
            cap: numberOf(parseCount(values.cap, 'The winner limit')),
            ...(confirmed ? { acceptFullChance: true } : {}),
          })
        }
        fields={(d, errors) => <ZoneFields d={d} errors={errors} />}
      />
    </div>
  );
}

type GiftValues = { name: string; value: string; stock: string; description: string };
const checkGift = (v: GiftValues) => ({ name: !v.name.trim() && 'Type a name.', value: errorOf(parseRupees(v.value)), stock: errorOf(parseCount(v.stock, 'Stock')) });
type GiftDraft = { values: GiftValues; set: (name: keyof GiftValues, value: string) => void };
function GiftFields({ d, errors, stockHelp }: { d: GiftDraft; errors: Record<string, string>; stockHelp: string }) {
  return (
    <>
      <div className={GRID}>
        <TextField label="Gift name" required value={d.values.name} onChange={(v) => d.set('name', v)} error={errors.name} maxLength={120} />
        <TextField label="Value (₹)" required inputMode="decimal" value={d.values.value} onChange={(v) => d.set('value', v)} error={errors.value} help="Of one gift, for example 1499.50." />
        <TextField label="Stock" required inputMode="numeric" value={d.values.stock} onChange={(v) => d.set('stock', v)} error={errors.stock} help={stockHelp} />
      </div>
      <TextField label="Description (optional)" rows={2} value={d.values.description} onChange={(v) => d.set('description', v)} maxLength={1000} />
    </>
  );
}

function AddGift({ tier: t, store }: { tier: Tier; store: Store }) {
  return (
    <div className="rounded-lg border border-dashed border-gray-300 p-3">
      <h4 className="mb-2 text-sm font-medium text-gray-900">Add a gift to {t.name}</h4>
      <EditForm
        store={store}
        label={`Add a gift to ${t.name}`}
        saved={{ name: '', value: '', stock: '', description: '' }}
        names={{ name: 'Gift name', value: 'Value', stock: 'Stock', description: 'Description' }}
        submitText="Add gift"
        done="The gift is added. Add its picture above."
        validate={checkGift}
        send={({ latest, values }) =>
          setupApi.createGift(latest.campaign.id, t.id, {
            name: values.name.trim(),
            description: values.description.trim() || null,
            valuePaise: numberOf(parseRupees(values.value)),
            stock: numberOf(parseCount(values.stock, 'Stock')),
            sortOrder: Math.min(1000, Math.max(0, ...(latest.tiers.find((x) => x.id === t.id)?.prizes ?? []).map((p) => p.sortOrder + 1))),
          })
        }
        fields={(d, errors) => <GiftFields d={d} errors={errors} stockHelp="How many of this gift there are in all." />}
      />
    </div>
  );
}

/** All that can still change on a gift that is no longer offered. */
function ChangeUnits({ gift: g, store }: { gift: Gift; store: Store }) {
  // Those are with winners already.
  const parse = (units: string) => parseCount(units, 'The units', g.reserved);
  return (
    <EditForm
      store={store}
      label={`Change units of ${g.name}`}
      saved={{ units: String(g.stock) }}
      names={{ units: 'Units in all' }}
      submitText="Change units"
      done={`The units of ${g.name} are changed. It is still not offered to new winners.`}
      validate={(v) => ({ units: errorOf(parse(v.units)) })}
      send={({ latest, values }) => {
        const now = latest.tiers.flatMap((t) => t.prizes).find((p) => p.id === g.id) ?? g;
        return setupApi.updateGift(latest.campaign.id, g.id, { version: now.version, stock: numberOf(parse(values.units)) });
      }}
      fields={(d, errors) => (
        <TextField
          className="max-w-sm"
          label="Units in all"
          fullLabel={`Units of ${g.name} in all`}
          inputMode="numeric"
          value={d.values.units}
          onChange={(v) => d.set('units', v)}
          error={errors.units}
          help={`All units ever supplied, not units left. The lowest number allowed is ${count(g.reserved)}: that many are already taken by winners. More may be needed to send a lost gift again.`}
        />
      )}
    />
  );
}

function GiftCard({ gift: g, store }: { gift: Gift; store: Store }) {
  const picture = useSave(store);
  const retire = useSave(store);
  const [retiring, setRetiring] = useState(false);
  const [reason, setReason] = useState('');
  const latestVersion = (d: Detail) => d.tiers.flatMap((t) => t.prizes).find((p) => p.id === g.id)?.version ?? g.version;
  const goRetire = async () => {
    const r = await retire.save((d) => setupApi.retireGift(d.campaign.id, g.id, { version: latestVersion(d), reason: reason.trim() || undefined }), `${g.name} is no longer offered.`);
    if (r) setRetiring(false);
  };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="break-words text-sm font-semibold text-gray-900">
          {g.name} <span className="font-normal text-gray-600">({rupees(g.valuePaise)})</span>
        </h4>
        {g.retiredAt && <span className="rounded-full border border-gray-300 bg-gray-50 px-2.5 py-0.5 text-xs font-semibold text-gray-700">No longer offered</span>}
      </div>
      <p className="text-sm tabular-nums text-gray-700">
        Stock {count(g.stock)} · Reserved by winners {count(g.reserved)} · {g.retiredAt ? `Left for sending again ${count(g.stock - g.reserved)}` : `Free ${count(g.free)}`}
        {g.lostUnits > 0 && ` · Lost in delivery ${count(g.lostUnits)}`}
      </p>
      <Picture
        label={`Picture of ${g.name}`}
        url={g.imageUrl}
        busy={store.busy}
        emptyText="No picture yet. Outlets see a gift symbol instead."
        onUpload={g.retiredAt ? undefined : async (file) => void (await picture.save((d) => setupApi.giftImage(d.campaign.id, g.id, latestVersion(d), file), 'The picture is saved.'))}
      />
      {picture.outcome}
      {retire.outcome}
      {g.retiredAt && <ChangeUnits gift={g} store={store} />}
      {!g.retiredAt && (
        <details>
          <summary className="min-h-9 cursor-pointer text-sm font-medium text-gray-700">Change or stop offering {g.name}</summary>
          <div className="mt-3 space-y-4">
            <EditForm
              store={store}
              label={`Change ${g.name}`}
              saved={{ name: g.name, value: rupeesInput(g.valuePaise), stock: String(g.stock), description: g.description ?? '', order: String(g.sortOrder), reason: '' }}
              names={{ name: 'Gift name', value: 'Value', stock: 'Stock', description: 'Description', order: 'Position' }}
              done="The gift is saved."
              validate={(v, changed) => ({ ...checkGift(v), order: sortError(v.order), reason: changed.size === 1 && changed.has('reason') && 'Nothing else was changed yet.' })}
              send={({ latest, values, changed }) =>
                setupApi.updateGift(latest.campaign.id, g.id, {
                  version: latestVersion(latest),
                  ...(changed.has('name') ? { name: values.name.trim() } : {}),
                  ...(changed.has('description') ? { description: values.description.trim() || null } : {}),
                  ...(changed.has('value') ? { valuePaise: numberOf(parseRupees(values.value)) } : {}),
                  ...(changed.has('stock') ? { stock: numberOf(parseCount(values.stock, 'Stock')) } : {}),
                  ...(changed.has('order') ? { sortOrder: numberOf(parseCount(values.order, 'The position')) } : {}),
                  reason: values.reason.trim() || undefined,
                })
              }
              fields={(d, errors) => (
                <>
                  <GiftFields d={d} errors={errors} stockHelp={`All units ever supplied, not units left. ${count(g.reserved)} already taken by winners.`} />
                  <div className={GRID}>
                    <TextField label="Position" inputMode="numeric" value={d.values.order} onChange={(v) => d.set('order', v)} error={errors.order} help={POSITION_HELP} />
                    <TextField className="lg:col-span-2" label="Reason (optional, kept in the history)" value={d.values.reason} onChange={(v) => d.set('reason', v)} error={errors.reason} maxLength={500} />
                  </div>
                </>
              )}
            />
            <Button variant="outline" className="min-h-11" disabled={store.busy} onClick={() => setRetiring(true)}>
              Stop offering this gift
            </Button>
          </div>
        </details>
      )}
      {retiring && (
        <ConfirmDialog title={`Stop offering ${g.name}?`} confirmText="Yes, stop offering it" destructive busy={store.busy} onConfirm={() => void goRetire()} onCancel={() => setRetiring(false)}
          description={`Nobody can choose it any more, and this cannot be undone. ${g.free > 0 ? `${plural(g.free, 'free unit')} ${g.free === 1 ? 'goes' : 'go'} with it.` : 'It has no free units left.'} Winners who already chose it keep it.`}>
          <TextField label="Reason (optional, kept in the history)" value={reason} onChange={setReason} maxLength={500} />
        </ConfirmDialog>
      )}
    </div>
  );
}
