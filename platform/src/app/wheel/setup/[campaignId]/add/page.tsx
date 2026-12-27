'use client';

/** /wheel/setup/[campaignId]/add — list outlets from an Excel file, or pick registered ones. Both only make a preview. */
import React, { useId, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { downloadServerXlsx } from '@/lib/scratch/history';
import { ErrorBox, Loading } from '../../../../scratch/_components/scratch-shared';
import { LINK } from '../../../results/_components/results-ui';
import { count } from '../../../results/_lib/results-text';
import { CampaignScreen } from '../../_components/campaign-screen';
import { FailureBox, failureText, FILE_INPUT, Notice, RadioField, Section, SelectField, TextField, useErrors, useMessage, useNewAction, useUnsaved } from '../../_components/setup-ui';
import { errorOf, numberOf, parseCount, parsePercent, percentText } from '../../_lib/convert';
import { ruleFor } from '../../_lib/gaps';
import { useBusy, useFetch } from '../../_lib/hooks';
import { paths, setupApi, templateUrl, type Detail, type Failure, type PickerOptions, type Result, type SpinsMode, type Upload } from '../../_lib/setup-api';

export default function SetupAddOutletsPage() {
  return (
    <CampaignScreen tab="Add outlets">
      {({ data }, stopped) => {
        const { campaign, tiers } = data;
        if (stopped) return <Notice tone="plain">This campaign has stopped, so its outlet list can no longer change.</Notice>;
        if (!tiers.some((t) => t.rules.length > 0)) {
          return (
            <Notice>
              <p>Outlets are listed in a tier and a zone, and there is none yet. Set up at least one tier with a zone first.</p>
              <Link href={paths.tiers(campaign.id)} className={`${LINK} inline-flex min-h-9 items-center`}>
                Go to tiers and gifts
              </Link>
            </Notice>
          );
        }
        return (
          <>
            <p className="text-sm text-gray-600">Either way you first see what would happen to each outlet. Nothing is saved until you confirm it there.</p>
            <ExcelForm campaignId={campaign.id} />
            <PickForm campaignId={campaign.id} tiers={tiers} />
          </>
        );
      }}
    </CampaignScreen>
  );
}

const MODES: [SpinsMode, React.ReactNode][] = [
  ['ADD', 'Add these spins to what the outlet has now'],
  ['SET', 'Replace the outlet’s total with these spins'],
];
const modeError = (mode: string) => !mode && 'Choose one. It decides what happens to the spins of outlets already in the list.';
const MODE_LEGEND = 'For outlets already in the list';

/** Makes a preview, then opens it. The button stays busy until the next screen is there. */
function usePreview(campaignId: string) {
  const router = useRouter();
  const { busy, run } = useBusy();
  const [opening, setOpening] = useState(false);
  const [failure, setFailure] = useMessage<Failure>();
  const preview = async (fn: () => Promise<Result<Upload>>) => {
    if (opening) return;
    const r = await run(fn);
    if (!r) return;
    if (!r.ok) return setFailure(r.failure);
    setOpening(true);
    router.push(paths.upload(campaignId, r.data.id));
  };
  const outcome = (
    <FailureBox
      title={failure?.kind === 'unknown' ? 'No answer from the server' : 'No preview was made'}
      failure={failure?.kind === 'unknown' ? { kind: 'unknown', message: `${failure.message} The outlet list was not changed. Try again; if a preview was made after all, it is under Previous uploads.` } : failure}
    />
  );
  return { busy: busy || opening, preview, outcome };
}

const MAX_FILE_BYTES = 10 * 1024 * 1024;

function ExcelForm({ campaignId }: { campaignId: string }) {
  const id = useId();
  const [file, setFile] = useState<File | null>(null);
  const [mode, setMode] = useState('');
  const { formRef, errors, check } = useErrors();
  const { busy, preview, outcome } = usePreview(campaignId);
  const template = useBusy();
  const [templateError, setTemplateError] = useMessage<string>();
  const begin = useNewAction();
  useUnsaved(!!file || !!mode);

  const download = async () => {
    begin();
    const r = await template.run(() => downloadServerXlsx(templateUrl(campaignId), 'wheel-outlets.xlsx'));
    if (r && !r.ok) setTemplateError(r.message);
  };
  const submit = () => {
    begin();
    const fine = check({
      file: !file ? 'Choose the Excel file.' : file.size > MAX_FILE_BYTES && 'This file is larger than 10 MB. Split it into smaller files.',
      mode: modeError(mode),
    });
    if (fine && file) void preview(() => setupApi.uploadFile(campaignId, mode as SpinsMode, file));
  };

  return (
    <Section title="Upload an Excel file" intro="Up to 10,000 outlets in one file. Works for registered and unregistered outlets.">
      <div className="space-y-2">
        <Button type="button" variant="outline" className="min-h-11" loading={template.busy} onClick={() => void download()}>
          Download the template
        </Button>
        <p className="text-xs text-gray-600">It lists the columns and the tiers and zones of this campaign.</p>
        {templateError && <ErrorBox message={`Couldn't download the template: ${templateError}`} onRetry={() => void download()} />}
      </div>
      <form
        ref={formRef}
        noValidate
        aria-label="Upload an Excel file"
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="space-y-1">
          <label htmlFor={id} className="block text-sm font-medium text-gray-700">
            Excel file
          </label>
          <input
            id={id}
            type="file"
            accept=".xlsx,.xls"
            disabled={busy}
            aria-invalid={errors.file ? true : undefined}
            aria-describedby={errors.file ? `${id}-error` : undefined}
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            className={FILE_INPUT}
          />
          {errors.file && (
            <p id={`${id}-error`} className="text-xs font-medium text-red-700">
              {errors.file}
            </p>
          )}
        </div>
        <RadioField legend={MODE_LEGEND} value={mode} onChange={setMode} options={MODES} error={errors.mode} disabled={busy} />
        {outcome}
        <Button type="submit" variant="primary" className="min-h-11" loading={busy}>
          Preview the file
        </Button>
      </form>
    </Section>
  );
}

/** Outlet IDs pasted from anywhere: one per line, or separated by commas, semicolons or tabs. */
function readCodes(text: string): string[] {
  return [...new Set(text.split(/[\n\r,;\t]+/).map((c) => c.trim()).filter(Boolean))];
}
const codesError = (codes: string[]) => {
  if (codes.length > 10_000) return `These are ${count(codes.length)} IDs. At most 10,000 can be picked at a time.`;
  const long = codes.find((c) => c.length > 64);
  return long !== undefined && `“${long.slice(0, 30)}…” is too long for an outlet ID. Put each ID on its own line.`;
};

function PickForm({ campaignId, tiers }: { campaignId: string; tiers: Detail['tiers'] }) {
  const { load, retry } = useFetch(campaignId, () => setupApi.pickerOptions(campaignId));
  return (
    <Section title="Pick from Loyaltybase" intro="For outlets already registered in Loyaltybase. All picked outlets get the same tier, zone and spins.">
      {load.status === 'loading' && <Loading label="Loading outlet types, zones and states…" />}
      {load.status === 'error' && <ErrorBox message={`Couldn't load the choices: ${failureText(load.failure)}`} onRetry={retry} />}
      {load.status === 'ready' && <PickFields campaignId={campaignId} tiers={tiers} options={load.data} />}
    </Section>
  );
}

function PickFields({ campaignId, tiers, options }: { campaignId: string; tiers: Detail['tiers']; options: PickerOptions }) {
  const [types, setTypes] = useState<string[]>([]);
  const [zones, setZones] = useState<string[]>([]);
  const [states, setStates] = useState<string[]>([]);
  const [v, setV] = useState({ codes: '', tier: '', zone: '', spins: '', chanceMode: 'TIER', chance: '', mode: '' });
  const set = (name: keyof typeof v) => (value: string) => setV((old) => ({ ...old, [name]: value }));
  const { formRef, errors, check } = useErrors();
  const { busy, preview, outcome } = usePreview(campaignId);
  const begin = useNewAction();
  const codes = readCodes(v.codes);
  const nothing = !types.length && !zones.length && !states.length && !codes.length;
  useUnsaved(!nothing || !!v.tier || !!v.spins || !!v.chance || !!v.mode);
  const tierZones = tiers.find((t) => t.id === v.tier)?.rules ?? [];
  const rule = ruleFor(tiers, v.tier, v.zone);

  if (options.outletTypes.length === 0) return <p className="text-sm text-gray-600">This client has no registered outlets to pick. Use an Excel file.</p>;

  const submit = () => {
    begin();
    const fine = check({
      filter: nothing && 'Choose at least one outlet type, zone or state, or type outlet IDs.',
      codes: codesError(codes),
      tier: !v.tier && 'Choose a tier.',
      zone: !v.zone && 'Choose a zone.',
      spins: errorOf(parseCount(v.spins, 'Spins')),
      chance: v.chanceMode === 'OWN' && errorOf(parsePercent(v.chance)),
      mode: modeError(v.mode),
    });
    if (!fine) return;
    void preview(() =>
      setupApi.pick(campaignId, {
        spinsMode: v.mode as SpinsMode,
        filter: {
          ...(types.length ? { outletTypeIds: types } : {}),
          ...(zones.length ? { zones } : {}),
          ...(states.length ? { states } : {}),
          ...(codes.length ? { outletCodes: codes } : {}),
        },
        tierId: v.tier,
        zoneName: v.zone,
        spins: numberOf(parseCount(v.spins, 'Spins')),
        ...(v.chanceMode === 'OWN' ? { winChanceBp: numberOf(parsePercent(v.chance)) } : {}),
      }),
    );
  };

  return (
    <form
      ref={formRef}
      noValidate
      aria-label="Pick from Loyaltybase"
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <p className="text-sm text-gray-700">Which outlets? An outlet is picked when it matches every box you use below. A box left empty does not matter.</p>
      <div className="grid gap-4 md:grid-cols-3">
        <CheckList legend="Outlet types" options={options.outletTypes.map((t) => [t.id, t.name || 'Unnamed type', t.outlets])} chosen={types} onChange={setTypes} disabled={busy} />
        <CheckList legend="Zones in Loyaltybase" options={options.zones.map((z) => [z.name, z.name, z.outlets])} chosen={zones} onChange={setZones} disabled={busy} />
        <CheckList legend="States" options={options.states.map((s) => [s.name, s.name, s.outlets])} chosen={states} onChange={setStates} disabled={busy} />
      </div>
      <TextField label="Outlet IDs" rows={3} value={v.codes} onChange={set('codes')} error={errors.codes} disabled={busy} help={`One per line, or separated by commas.${codes.length ? ` ${count(codes.length)} typed.` : ''} IDs that are not found are listed in the preview.`} />
      {errors.filter && (
        <p role="alert" className="text-sm font-medium text-red-700">
          {errors.filter}
        </p>
      )}
      <div className="grid gap-4 sm:grid-cols-3">
        <SelectField label="Tier" required empty="Choose…" value={v.tier} onChange={(tier) => setV((old) => ({ ...old, tier, zone: '' }))} options={tiers.map((t) => [t.id, t.name])} error={errors.tier} disabled={busy} />
        <SelectField
          label="Zone in this campaign"
          required
          empty="Choose…"
          value={v.zone}
          onChange={set('zone')}
          options={tierZones.map((r) => [r.zoneName, r.zoneName])}
          error={errors.zone}
          disabled={busy || !v.tier}
          help={v.tier && !tierZones.length ? 'This tier has no zone yet. Add one under Tiers and gifts.' : undefined}
        />
        <TextField label="Spins for each outlet" required inputMode="numeric" value={v.spins} onChange={set('spins')} error={errors.spins} disabled={busy} />
      </div>
      <RadioField
        legend="Win chance"
        value={v.chanceMode}
        onChange={set('chanceMode')}
        disabled={busy}
        options={[
          ['TIER', `Do not set one: new outlets use the chance of the tier and zone${rule ? ` (now ${percentText(rule.winChanceBp)})` : ''}, and listed outlets keep what they have`],
          ['OWN', 'Give every picked outlet this chance of its own'],
        ]}
      />
      {v.chanceMode === 'OWN' && <TextField className="max-w-xs" label="Own win chance (%)" required inputMode="decimal" value={v.chance} onChange={set('chance')} error={errors.chance} disabled={busy} help="0 means these outlets never win." />}
      <RadioField legend={MODE_LEGEND} value={v.mode} onChange={set('mode')} options={MODES} error={errors.mode} disabled={busy} />
      {outcome}
      <Button type="submit" variant="primary" className="min-h-11" loading={busy}>
        Preview the outlets
      </Button>
    </form>
  );
}

function CheckList({ legend, options, chosen, onChange, disabled }: { legend: string; options: [value: string, label: string, outlets: number][]; chosen: string[]; onChange: (v: string[]) => void; disabled: boolean }) {
  const [find, setFind] = useState('');
  const shown = options.filter(([, label]) => label.toLowerCase().includes(find.trim().toLowerCase()));
  return (
    <fieldset className="min-w-0 space-y-1" disabled={disabled}>
      <legend className="text-sm font-medium text-gray-700">
        {legend} <span className="font-normal text-gray-600">({chosen.length ? `${count(chosen.length)} chosen` : 'any'})</span>
      </legend>
      {options.length > 12 && <TextField label={`Find in: ${legend}`} hideLabel type="search" value={find} onChange={setFind} help="Type to shorten the list." />}
      <div className="max-h-52 overflow-y-auto rounded-lg border border-gray-200 p-2">
        {shown.length === 0 && <p className="text-sm text-gray-600">{options.length ? 'Nothing matches.' : 'None recorded.'}</p>}
        {shown.map(([value, label, outlets]) => (
          <label key={value} className="flex min-h-8 items-center gap-2 text-sm text-gray-800">
            <input type="checkbox" checked={chosen.includes(value)} onChange={(e) => onChange(e.target.checked ? [...chosen, value] : chosen.filter((c) => c !== value))} />
            <span className="min-w-0 break-words">
              {label} <span className="text-gray-600">({count(outlets)})</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
