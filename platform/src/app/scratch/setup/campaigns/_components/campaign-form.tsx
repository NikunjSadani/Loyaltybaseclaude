'use client';

/**
 * Campaign details form (create + edit) — name, code, IST dates, card prefix, per-campaign outlet-ID format (OQ-8)
 * with sample IDs the server checks the pattern against. Code + prefix are locked once cards exist.
 * "Measure outlets by" (owner 2026-12-17, Pladis): Cases (default) or Purchase value (₹) — locked once cards exist; the
 * server refuses a late change (409) and its message is shown by the page.
 */

import React, { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import type { CampaignInput, ScratchCampaign } from '@/lib/scratch/setup';
import { istDateOf } from '@/lib/scratch/setup';
import { MEASURE_CHOICE_LABEL, measureOf, type ScratchMeasure } from '@/lib/scratch/measure';

const MEASURES: ScratchMeasure[] = ['CASES', 'VALUE_INR'];

const PRESET = '\\d{5,10}';

export interface CampaignFormProps {
  initial?: ScratchCampaign;
  cardsExist?: boolean;
  /** The measure can no longer change (cards exist). Defaults to the campaign's own flag, else `cardsExist`. */
  measureLocked?: boolean;
  /** How many clubs the campaign has — a measure change then needs a warning + an explicit confirm. */
  clubCount?: number;
  submitLabel: string;
  busy: boolean;
  onSubmit: (input: CampaignInput) => void;
}

const intOrNull = (s: string): number | null => (s.trim() === '' ? null : Number(s));

/** The warning before a measure change on a campaign that already has clubs (their minimums are NOT converted). */
export function measureChangeWarning(clubCount: number, to: ScratchMeasure): string {
  const unit = to === 'VALUE_INR' ? 'rupees' : 'cases';
  const clubs = clubCount === 1 ? 'The 1 existing club keeps its minimum numbers' : `The ${clubCount} existing clubs keep their minimum numbers`;
  return `${clubs}, which will then be read as ${unit} — check every club and band minimum after saving.`;
}

export function CampaignForm({ initial, cardsExist = false, measureLocked, clubCount = 0, submitLabel, busy, onSubmit }: CampaignFormProps) {
  const initialMeasure = measureOf(initial);
  const [measure, setMeasure] = useState<ScratchMeasure>(initialMeasure);
  const lockedMeasure = measureLocked ?? initial?.measureLocked ?? cardsExist;
  const [name, setName] = useState(initial?.name ?? '');
  const [code, setCode] = useState(initial?.code ?? '');
  const [startDate, setStartDate] = useState(initial ? istDateOf(initial.startsAt) : '');
  const [endDate, setEndDate] = useState(initial ? istDateOf(initial.endsAt) : '');
  const [cardPrefix, setCardPrefix] = useState(initial?.cardPrefix ?? '');
  const [pattern, setPattern] = useState(initial?.outletIdPattern ?? '');
  const [minLen, setMinLen] = useState(initial?.outletIdMinLen?.toString() ?? '');
  const [maxLen, setMaxLen] = useState(initial?.outletIdMaxLen?.toString() ?? '');
  const [samples, setSamples] = useState('');
  /** A measure change over existing clubs waits here for the explicit "Yes, change the measure". */
  const [pending, setPending] = useState<CampaignInput | null>(null);
  const measureChangeOverClubs = !!initial && !lockedMeasure && clubCount > 0 && measure !== initialMeasure;

  const fmtChanged =
    !initial ||
    (pattern || null) !== (initial.outletIdPattern ?? null) ||
    intOrNull(minLen) !== initial.outletIdMinLen ||
    intOrNull(maxLen) !== initial.outletIdMaxLen;

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const input: CampaignInput = {
      name: name.trim(),
      code: code.trim().toUpperCase(),
      startDate,
      endDate,
      cardPrefix: cardPrefix.trim().toUpperCase(),
    };
    // Sent on create, and on edit only when it changed (an older server never sees an unchanged field).
    if (!initial || measure !== initialMeasure) input.measure = measure;
    if (fmtChanged) {
      input.outletIdPattern = pattern.trim() || null;
      input.outletIdMinLen = intOrNull(minLen);
      input.outletIdMaxLen = intOrNull(maxLen);
      input.outletIdSamples = samples.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
    }
    if (measureChangeOverClubs) {
      setPending(input);
      return;
    }
    onSubmit(input);
  }

  return (
    <>
    <form onSubmit={submit} className="space-y-4" aria-label="Campaign details">
      <div className="grid gap-4 sm:grid-cols-2">
        <Input id="sc-name" label="Campaign name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} />
        <Input
          id="sc-code"
          label="Campaign code"
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase())}
          required
          maxLength={12}
          disabled={cardsExist}
          helperText={cardsExist ? 'Locked — cards exist (used in references).' : '2–12 capital letters or digits, e.g. PL25.'}
        />
        <Input id="sc-start" type="date" label="Start date (IST)" value={startDate} onChange={(e) => setStartDate(e.target.value)} required />
        <Input
          id="sc-end"
          type="date"
          label="End date (IST, inclusive)"
          value={endDate}
          onChange={(e) => setEndDate(e.target.value)}
          required
          helperText="Links stop working after 23:59 IST on this day."
        />
        <Input
          id="sc-prefix"
          label="Card-number prefix"
          value={cardPrefix}
          onChange={(e) => setCardPrefix(e.target.value.toUpperCase())}
          required
          maxLength={4}
          disabled={cardsExist}
          helperText={cardsExist ? 'Locked — cards exist.' : '2–4 capital letters; cards look like PL-7K3M9Q2X.'}
        />
      </div>

      <fieldset className="space-y-2 rounded-lg border border-gray-200 p-3" aria-describedby="sc-measure-help" data-testid="measure-control">
        <legend className="px-1 text-sm font-medium text-gray-700">Measure outlets by</legend>
        <div className="flex flex-wrap gap-4">
          {MEASURES.map((m) => (
            <label key={m} className={`flex items-center gap-2 text-sm ${lockedMeasure ? 'text-gray-400' : 'text-gray-800'}`}>
              <input
                type="radio"
                name="sc-measure"
                value={m}
                checked={measure === m}
                onChange={() => setMeasure(m)}
                disabled={lockedMeasure}
              />
              {MEASURE_CHOICE_LABEL[m]}
            </label>
          ))}
        </div>
        <p id="sc-measure-help" className={`text-xs ${lockedMeasure ? 'text-gray-600' : 'text-gray-500'}`}>
          {lockedMeasure
            ? 'Locked — cards exist in this campaign, so the measure can no longer change.'
            : measure === 'VALUE_INR'
              ? "Reps type the outlet's total purchase value so far in rupees; club minimums and bands are in ₹."
              : "Reps type the outlet's cumulative cases; club minimums and bands are in cases."}
        </p>
        {measureChangeOverClubs && (
          <p role="alert" data-testid="measure-change-warning" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
            {measureChangeWarning(clubCount, measure)}
          </p>
        )}
      </fieldset>

      <fieldset className="space-y-3 rounded-lg border border-gray-200 p-3">
        <legend className="px-1 text-sm font-medium text-gray-700">Outlet-ID format (optional)</legend>
        <div className="grid gap-4 sm:grid-cols-3">
          <Input
            id="sc-pattern"
            label="Outlet-ID pattern"
            value={pattern}
            onChange={(e) => setPattern(e.target.value)}
            maxLength={100}
            helperText="The format every outlet ID must follow. It is checked against the whole ID, so no start or end markers are needed. Leave empty to accept any outlet ID, or use the button below for the usual 5 to 10 digits."
          />
          <Input id="sc-min" type="number" label="Min length" min={1} max={40} value={minLen} onChange={(e) => setMinLen(e.target.value)} />
          <Input id="sc-max" type="number" label="Max length" min={1} max={40} value={maxLen} onChange={(e) => setMaxLen(e.target.value)} />
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => setPattern(PRESET)}>
          Use the old app&apos;s format (5–10 digits)
        </Button>
        {fmtChanged && pattern.trim() !== '' && (
          <Input
            id="sc-samples"
            label="Sample outlet IDs (comma separated) — the pattern must match every one"
            value={samples}
            onChange={(e) => setSamples(e.target.value)}
            required
          />
        )}
      </fieldset>

      <Button type="submit" variant="primary" loading={busy} disabled={busy}>
        {submitLabel}
      </Button>
    </form>
    <Modal
      open={pending !== null}
      onOpenChange={(o) => !o && setPending(null)}
      title={`Change the measure to ${MEASURE_CHOICE_LABEL[measure]}?`}
      description={measureChangeWarning(clubCount, measure)}
    >
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={() => setPending(null)}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="primary"
          onClick={() => {
            const input = pending;
            setPending(null);
            if (input) onSubmit(input);
          }}
        >
          Yes, change the measure and save
        </Button>
      </div>
    </Modal>
    </>
  );
}
