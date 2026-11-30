'use client';

/**
 * Campaign details form (create + edit) — name, code, IST dates, card prefix, per-campaign outlet-ID format (OQ-8)
 * with sample IDs the server checks the pattern against. Code + prefix are locked once cards exist.
 */

import React, { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { CampaignInput, ScratchCampaign } from '@/lib/scratch/setup';
import { istDateOf } from '@/lib/scratch/setup';

const PRESET = '\\d{5,10}';

export interface CampaignFormProps {
  initial?: ScratchCampaign;
  cardsExist?: boolean;
  submitLabel: string;
  busy: boolean;
  onSubmit: (input: CampaignInput) => void;
}

const intOrNull = (s: string): number | null => (s.trim() === '' ? null : Number(s));

export function CampaignForm({ initial, cardsExist = false, submitLabel, busy, onSubmit }: CampaignFormProps) {
  const [name, setName] = useState(initial?.name ?? '');
  const [code, setCode] = useState(initial?.code ?? '');
  const [startDate, setStartDate] = useState(initial ? istDateOf(initial.startsAt) : '');
  const [endDate, setEndDate] = useState(initial ? istDateOf(initial.endsAt) : '');
  const [cardPrefix, setCardPrefix] = useState(initial?.cardPrefix ?? '');
  const [pattern, setPattern] = useState(initial?.outletIdPattern ?? '');
  const [minLen, setMinLen] = useState(initial?.outletIdMinLen?.toString() ?? '');
  const [maxLen, setMaxLen] = useState(initial?.outletIdMaxLen?.toString() ?? '');
  const [samples, setSamples] = useState('');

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
    if (fmtChanged) {
      input.outletIdPattern = pattern.trim() || null;
      input.outletIdMinLen = intOrNull(minLen);
      input.outletIdMaxLen = intOrNull(maxLen);
      input.outletIdSamples = samples.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
    }
    onSubmit(input);
  }

  return (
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
  );
}
