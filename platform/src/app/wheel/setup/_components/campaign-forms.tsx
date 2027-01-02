'use client';

/** The parts of a campaign that are typed: name, code and dates; look; terms and PAN wording; message templates. */
import React from 'react';
import { Button } from '@/components/ui/button';
import { plural } from '../../results/_lib/results-text';
import { codeError, istInput, istToIso } from '../_lib/convert';
import type { RecordStore } from '../_lib/hooks';
import { setupApi, type CampaignEdit, type Detail, type TemplateKey, type Words } from '../_lib/setup-api';
import { EditForm } from './edit-form';
import { DetailsNotSent } from './run-panel';
import { Notice, Picture, Section, TextField, useMessage, useNewAction, useSave } from './setup-ui';

type Store = RecordStore<Detail>;
interface PartProps {
  store: Store;
  stopped: boolean;
}

/** The whole link to give to outlets. */
function PublicLink({ url }: { url: string }) {
  const [result, setResult] = useMessage<string>();
  const begin = useNewAction();
  const copy = async () => {
    begin();
    try {
      await navigator.clipboard.writeText(url);
      setResult('Link copied.');
    } catch {
      setResult('The link could not be copied. Select it and copy it yourself.');
    }
  };
  return (
    <div className="space-y-1">
      <p className="text-sm font-medium text-gray-700">Link for outlets</p>
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 select-all break-all rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-900">{url}</span>
        <Button type="button" variant="outline" className="min-h-11" onClick={() => void copy()}>
          Copy link
        </Button>
        <span role="status" className="text-sm text-gray-700">
          {result}
        </span>
      </div>
    </div>
  );
}

export function DetailsForm({ store, stopped }: PartProps) {
  const { campaign: c, publicUrl } = store.data;
  const draftCampaign = c.status === 'DRAFT';
  const codeHelp = publicUrl
    ? draftCampaign
      ? 'The last part of the link below. Saving another code changes the link.'
      : 'It cannot change after the campaign was switched on.'
    : null;
  return (
    <Section id="dates" title="Name, code and dates" intro="All times are India time.">
      <EditForm
        store={store}
        label="Name, code and dates"
        saved={{ name: c.name, code: c.code, start: istInput(c.startAt), end: istInput(c.endAt) }}
        names={{ name: 'Campaign name', code: 'Campaign code', start: 'Start', end: 'End' }}
        done="Saved."
        validate={(v, changed) => ({
          name: !v.name.trim() && 'Type a name.',
          code: changed.has('code') && codeError(v.code),
          start: !istToIso(v.start).ok ? 'Type a full date and time.' : !v.start && !draftCampaign && 'A campaign that has been switched on needs a start.',
          end: !istToIso(v.end).ok
            ? 'Type a full date and time.'
            : !v.end
              ? !draftCampaign && 'A campaign that has been switched on needs an end.'
              : v.start && v.end <= v.start && 'The end must be after the start.',
        })}
        send={({ latest, values, changed, confirmed, reason }) => {
          const body: CampaignEdit = { version: latest.campaign.version };
          const start = istToIso(values.start);
          const end = istToIso(values.end);
          if (changed.has('name')) body.name = values.name.trim();
          if (changed.has('code')) body.code = values.code;
          if (changed.has('start') && start.ok) body.startAt = start.iso;
          if (changed.has('end') && end.ok) body.endAt = end.iso;
          return setupApi.updateCampaign(latest.campaign.id, { ...body, ...(confirmed ? { confirmShorten: true } : {}), reason });
        }}
        confirm={(f) => ({
          title: 'End the campaign earlier?',
          confirmText: 'Yes, end it earlier',
          destructive: true,
          reason: true,
          description: 'Every winner who has not chosen a gift by the new end loses it. This cannot be undone once the new end has passed.',
          body: (
            <div data-testid="shorten-count" className="space-y-3">
              {f.unchosenWinners ? (
                <Notice>
                  <p className="text-base font-semibold">
                    {plural(f.unchosenWinners, 'winner')} {f.unchosenWinners === 1 ? 'has' : 'have'} not chosen a gift yet.
                  </p>
                </Notice>
              ) : (
                <p>No winner is waiting to choose a gift right now.</p>
              )}
              {!!f.chosenNotSubmitted && (
                <Notice>
                  <DetailsNotSent n={f.chosenNotSubmitted} when="end" />
                </Notice>
              )}
            </div>
          ),
        })}
        fields={(d, errors) => (
          <div className="grid gap-4 sm:grid-cols-2">
            <TextField label="Campaign name" required value={d.values.name} onChange={(v) => d.set('name', v)} error={errors.name} maxLength={120} />
            <TextField
              label="Campaign code"
              required
              value={d.values.code}
              onChange={(v) => d.set('code', v.toLowerCase())}
              error={errors.code}
              maxLength={40}
              disabled={!draftCampaign}
              help={codeHelp ?? (draftCampaign ? `Outlets open /spin/${d.values.code || 'code'} on the client's own web address.` : `Outlets open /spin/${c.code}. It cannot change after the campaign was switched on.`)}
            />
            <TextField
              label="Start (India time)"
              type="datetime-local"
              value={d.values.start}
              onChange={(v) => d.set('start', v)}
              error={errors.start}
              disabled={stopped}
              help={stopped ? 'The campaign has stopped, so its dates can no longer change.' : 'Cannot change once the campaign has started.'}
            />
            <TextField
              label="End (India time)"
              type="datetime-local"
              value={d.values.end}
              onChange={(v) => d.set('end', v)}
              error={errors.end}
              disabled={stopped}
              help="At this time spinning, gift choice and claim details all close. Outlets see it on the wheel page."
            />
          </div>
        )}
      />
      {publicUrl && <PublicLink url={publicUrl} />}
    </Section>
  );
}

/** Names are those the outlet pages read (BRAND_COLOUR_NAMES in lib/spin/spin-look.ts); the last one says what empty means. */
const COLOURS: [name: string, label: string, original: string][] = [
  ['primary', 'Main colour', '#611F61'],
  ['primaryMid', 'Middle of the main buttons', 'made to suit the main colour'],
  ['accent', 'Highlight colour', '#FFCC33'],
  ['onPrimary', 'Text on the main colour', 'made to suit the main colour'],
  ['text', 'Text', '#2D1339'],
  ['mutedText', 'Small text', '#7A5C8A'],
  ['muted', 'Soft background', '#F2F0F5'],
  ['border', 'Lines and borders', '#E6E0EB'],
  ['surface', 'Page background', '#FAF9FB'],
];
const HEX = /^#[0-9a-f]{6}$/i;
export const colourError = (v: string): string | false => !!v.trim() && !HEX.test(v.trim()) && 'Use a colour like #1A2B3C, or leave it empty.';

export function ColourField({ label, value, original, onChange, error }: { label: string; value: string; original: string; onChange: (v: string) => void; error?: string }) {
  return (
    <div className="flex items-end gap-2">
      <TextField className="flex-1" label={label} value={value} onChange={onChange} error={error} maxLength={7} help={value ? undefined : `Empty: ${original}`} />
      <input
        type="color"
        aria-label={`Pick: ${label}`}
        value={HEX.test(value) ? value.toLowerCase() : HEX.test(original) ? original.toLowerCase() : '#ffffff'}
        onChange={(e) => onChange(e.target.value.toUpperCase())}
        className={`h-11 w-12 shrink-0 cursor-pointer rounded-lg border border-gray-300 bg-white p-1 ${error || !value ? 'mb-5' : ''}`}
      />
    </div>
  );
}

/** The API replaces the whole set, so what this screen does not know is sent back as it is. Empty = the original. */
export function mergeColours(saved: Words, typed: Record<string, string>, changed: ReadonlySet<string>): Words {
  const next = { ...saved };
  for (const name of changed) {
    const value = typed[name].trim();
    if (value) next[name] = value;
    else delete next[name];
  }
  return next;
}

export function LookForm({ store }: { store: Store }) {
  const c = store.data.campaign;
  const pictures = useSave(store);
  const upload = (slot: 'logo' | 'background') => async (file: File) => {
    await pictures.save((d) => setupApi.campaignImage(d.campaign.id, slot, d.campaign.version, file), slot === 'logo' ? 'The logo is saved.' : 'The background picture is saved.');
  };
  const saved: Record<string, string> = Object.fromEntries(COLOURS.map(([n]) => [n, c.colours[n] ?? '']));
  return (
    <Section id="look" title="Look" intro="What outlets see on the wheel page. Anything left empty uses the wheel's original look.">
      <div className="grid gap-4 sm:grid-cols-2">
        <Picture label="Logo" url={c.images.logo} busy={store.busy} onUpload={upload('logo')} emptyText="No logo yet." />
        <Picture label="Background picture" url={c.images.background} busy={store.busy} onUpload={upload('background')} emptyText="No background picture. The page background colour is used." />
      </div>
      {pictures.outcome}
      <EditForm
        store={store}
        label="Colours"
        saved={saved}
        names={Object.fromEntries(COLOURS.map(([n, label]) => [n, label]))}
        done="The colours are saved."
        validate={(v) => Object.fromEntries(COLOURS.map(([n]) => [n, colourError(v[n])]))}
        send={({ latest: { campaign }, values, changed }) => setupApi.updateCampaign(campaign.id, { version: campaign.version, colours: mergeColours(campaign.colours, values, changed) })}
        fields={(d, errors) => (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {COLOURS.map(([n, label, original]) => (
              <ColourField key={n} label={label} original={original} value={d.values[n]} onChange={(v) => d.set(n, v)} error={errors[n]} />
            ))}
          </div>
        )}
      />
    </Section>
  );
}

/** Used when the PAN wording is left empty: DEFAULT_CONSENT_TEXT in api/src/spin/play/play-rules.ts. */
const STANDARD_PAN_WORDING = 'If you win, your PAN number and PAN card photo will be used to check and deliver your prize and to meet tax rules.';

export function TermsForm({ store, stopped }: PartProps) {
  const c = store.data.campaign;
  return (
    <Section
      id="terms"
      title="Terms and PAN wording"
      intro={
        stopped
          ? 'The campaign has stopped, so these can no longer change.'
          : 'Outlets tick the terms before they spin. The PAN wording is added to them as the last paragraph. If you change either while the campaign is live, outlets must tick the terms again before their next spin or before sending details.'
      }
    >
      <EditForm
        store={store}
        label="Terms and PAN wording"
        saved={{ terms: c.terms ?? '', consent: c.consentText ?? '' }}
        names={{ terms: 'Terms and conditions', consent: 'PAN wording' }}
        done="Saved."
        send={({ latest: { campaign }, values, changed }) =>
          setupApi.updateCampaign(campaign.id, {
            version: campaign.version,
            ...(changed.has('terms') ? { terms: values.terms.trim() || null } : {}),
            ...(changed.has('consent') ? { consentText: values.consent.trim() || null } : {}),
          })
        }
        fields={(d) => (
          <>
            <TextField label="Terms and conditions" rows={8} value={d.values.terms} onChange={(v) => d.set('terms', v)} maxLength={20_000} disabled={stopped} help="Needed before the campaign can be switched on." />
            <TextField
              label="PAN wording (optional)"
              rows={3}
              value={d.values.consent}
              onChange={(v) => d.set('consent', v)}
              maxLength={2_000}
              disabled={stopped}
              help={`Shown as the last paragraph of the terms. Have your own wording approved before a real event. If left empty, this is used: “${STANDARD_PAN_WORDING}”`}
            />
          </>
        )}
      />
    </Section>
  );
}

/** The order is fixed by the server: api/src/spin/play/spin-messenger.service.ts. */
const TEMPLATES: [TemplateKey, string, string][] = [
  ['otp', 'One-time password (OTP)', 'MSG91 template ID of the SMS. Needed to switch on.'],
  ['claimSubmitted', 'Claim submitted (WhatsApp)', 'MSG91 template name. Needed to switch on. It must hold 3 values, in this order: {{1}} outlet name, {{2}} gift name, {{3}} campaign name.'],
  ['sentBack', 'Details sent back (WhatsApp)', 'MSG91 template name. It must hold 4 values, in this order: {{1}} outlet name, {{2}} gift name, {{3}} campaign name, {{4}} the reason.'],
  ['dispatched', 'Gift sent (WhatsApp)', 'MSG91 template name. It must hold 5 values, in this order: {{1}} outlet name, {{2}} gift name, {{3}} campaign name, {{4}} courier, {{5}} tracking number (a dash when there is none).'],
];
/** Not needed to switch on, but without them outlets are not told. */
const UNTOLD: [TemplateKey, string][] = [
  ['sentBack', 'Outlets get no message when their details are sent back, so they may not know they must correct them before the campaign stops.'],
  ['dispatched', 'Outlets get no message when their gift is sent.'],
];

export function MessagesForm({ store }: { store: Store }) {
  const c = store.data.campaign;
  const saved = Object.fromEntries(TEMPLATES.map(([k]) => [k, c.templates[k] ?? ''])) as Record<TemplateKey, string>;
  const untold = UNTOLD.filter(([k]) => !saved[k].trim());
  return (
    <Section id="messages" title="Message templates" intro="The templates must already be approved in MSG91. This screen cannot check that they exist there.">
      {untold.length > 0 && (
        <Notice>
          {untold.map(([k, text]) => (
            <p key={k}>
              <strong>{TEMPLATES.find(([t]) => t === k)![1]}</strong> has no template. {text}
            </p>
          ))}
          <p>You can still save and run the campaign.</p>
        </Notice>
      )}
      <EditForm
        store={store}
        label="Message templates"
        saved={saved}
        names={Object.fromEntries(TEMPLATES.map(([k, label]) => [k, label]))}
        done="The templates are saved."
        send={({ latest: { campaign }, values, changed }) =>
          setupApi.updateCampaign(campaign.id, { version: campaign.version, templates: Object.fromEntries([...changed].map((k) => [k, values[k].trim() || null])) })
        }
        fields={(d) => (
          <div className="grid gap-4 sm:grid-cols-2">
            {TEMPLATES.map(([k, label, help]) => (
              <TextField key={k} label={label} value={d.values[k]} onChange={(v) => d.set(k, v)} maxLength={200} help={help} />
            ))}
          </div>
        )}
      />
    </Section>
  );
}
