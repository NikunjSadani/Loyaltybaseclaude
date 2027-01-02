'use client';

/** The winner's details beside the PAN photo, and what Gifsy can do with them: check, send back, edit, cancel. */
import React, { useId, useState } from 'react';
import { formatISTDate, formatISTDateTime } from '@/lib/ist-date';
import { cn } from '@/lib/utils';
import { claimText, sourceText } from '../../results/_lib/results-text';
import { ConfirmDialog, Notice, Section, SelectField, TextField, useSave } from '../../setup/_components/setup-ui';
import { claimsApi, type ClaimDetail, type ClaimEdit, type DetailField } from '../_lib/claims-api';
import { ActionBar, ClaimForm, doneOf, Line, Lines, reasonError, type ActionButton, type PartProps } from './claim-parts';
import { fileError, FileField } from './claims-ui';
import { PrivateFile } from './private-file';

type Key = 'check' | 'sendBack' | 'confirm' | 'edit' | 'cancel';

export function CheckSection({ campaignId, store, onDone, desk }: PartProps) {
  const c = store.data;
  /** The PAN photo that was really shown or downloaded since this claim was opened. */
  const [seen, setSeen] = useState<string | null>(null);
  const [unseen, setUnseen] = useState(false);
  const checking = useSave(store, { bringTo: true });
  const pan = c.files.find((f) => f.kind === 'PAN');
  const removed = `PAN details were deleted on ${formatISTDate(c.panRemovedAt)}`;
  const place = [c.address, c.city, c.state, c.pincode].filter(Boolean).join(', ');

  const check = async () => {
    setUnseen(false);
    const text = 'The details are marked as checked.';
    const r = await checking.save((latest) => claimsApi.check(campaignId, latest.winId, latest.version), () => ({ text: null })); // said at the top of the page
    if (!r?.ok) return;
    desk.close();
    onDone(doneOf(text, c, r.data));
  };
  const actions: ActionButton<Key>[] = [
    { key: 'check', label: 'Details are correct', allowed: !c.allowed.check.ok || !desk.unsaved ? c.allowed.check : { ok: false, reasons: [`Save or discard what you typed in "${desk.unsaved}" first.`] }, primary: true, off: checking.unsure },
    { key: 'sendBack', label: 'Send back to the outlet', allowed: c.allowed.sendBack },
    ...(c.allowed.confirmUnchanged?.ok ? [{ key: 'confirm', label: 'Details are right as they are', allowed: c.allowed.confirmUnchanged } as const] : []),
    { key: 'edit', label: 'Edit the details', allowed: c.allowed.edit },
    { key: 'cancel', label: 'Cancel this claim', allowed: c.allowed.cancel },
  ];
  const form = { campaignId, store, onDone, desk };

  return (
    <Section title="Winner's details" intro={c.allowed.check.ok ? 'Compare the name and the PAN number with the photo.' : undefined}>
      {c.missing.length > 0 && c.claimStatus !== 'WON' && c.claimStatus !== 'FORFEITED' && c.claimStatus !== 'CANCELLED' && (
        <Notice>
          <p className="font-semibold">Still missing: {c.missing.join(', ')}.</p>
        </Notice>
      )}
      {c.sentBackReason && (
        <p className="break-words text-sm text-gray-700">
          Sent back{c.sentBackAt && ` on ${formatISTDateTime(c.sentBackAt)}`}. Reason: {c.sentBackReason}
        </p>
      )}
      <div className="grid gap-5 md:grid-cols-2">
        <Lines className="content-start sm:grid-cols-1 lg:grid-cols-1">
          <Line label="Name" big>
            {c.claimantName}
          </Line>
          <Line label="PAN number" big>
            {c.panNumber ?? (c.panRemovedAt && removed)}
          </Line>
          <Line label="Address">{place}</Line>
          <Line label="Who gave the details">
            {c.detailsSource && `${sourceText(c.detailsSource)}${c.detailsEnteredByName ? ` (${c.detailsEnteredByName})` : ''}`}
          </Line>
          {c.panSource && <Line label="Where the PAN came from">{sourceText(c.panSource)}</Line>}
          {c.checkedAt && (
            <Line label="Checked">
              {formatISTDateTime(c.checkedAt)}
              {c.checkedByName && ` by ${c.checkedByName}`}
            </Line>
          )}
        </Lines>
        <div className="min-w-0 space-y-2">
          <p className="text-xs text-gray-600">PAN card photo</p>
          {pan ? (
            <>
              <PrivateFile key={pan.fileId} campaignId={campaignId} winId={c.winId} fileId={pan.fileId} name="PAN card photo" openAtOnce={c.allowed.check.ok} onSeen={() => setSeen(pan.fileId)} />
              <p className="text-xs text-gray-600">Each time the photo opens, your name and the time are recorded. For a claim waiting to be checked it opens by itself.</p>
            </>
          ) : (
            <p className="text-sm text-gray-600">{c.panRemovedAt ? removed : 'Not given'}</p>
          )}
        </div>
      </div>
      {c.termsAgreedAt ? (
        <details className="text-sm text-gray-700">
          <summary className="min-h-9 cursor-pointer py-1 font-medium">Terms agreed to on {formatISTDateTime(c.termsAgreedAt)}</summary>
          <p className="mt-1 max-h-60 overflow-y-auto whitespace-pre-line break-words rounded-lg border border-gray-200 p-3">{c.termsText || 'The outlet agreed to an earlier version of the terms, so the text is not shown here.'}</p>
        </details>
      ) : (
        <p className="text-sm text-gray-600">No agreement to the terms is recorded on this claim yet.</p>
      )}
      {checking.outcome}
      <ActionBar label="Actions for the details" actions={actions} open={desk.open} busy={store.busy} onPress={(key, label) => (key !== 'check' ? desk.press(key, label) : pan && seen !== pan.fileId ? setUnseen(true) : void check())} />
      {desk.open === 'sendBack' && <SendBackForm {...form} />}
      {desk.open === 'confirm' && <ConfirmForm {...form} />}
      {desk.open === 'edit' && <DetailsForm {...form} />}
      {desk.open === 'cancel' && <CancelForm {...form} />}
      {unseen && (
        <ConfirmDialog
          title="You have not seen the PAN photo"
          description="It was not shown or downloaded since you opened this claim. Mark the details as correct anyway?"
          confirmText="Yes, they are correct"
          busy={store.busy}
          onConfirm={() => void check()}
          onCancel={() => setUnseen(false)}
        />
      )}
    </Section>
  );
}

function SendBackForm({ campaignId, store, ...rest }: PartProps) {
  const { mobileProblem } = store.data;
  return (
    <ClaimForm
      {...rest}
      store={store}
      label="Send back to the outlet"
      allowed={store.data.allowed.sendBack}
      doneText="The details are sent back to the outlet."
      submitText="Send back"
      intro={
        mobileProblem !== null ? (
          <Notice>
            <p className="font-semibold">The outlet cannot sign in, so it cannot correct anything and gets no message.</p>
            <p className="break-words">{mobileProblem}</p>
            <p>Do not send it back. Ask the outlet for the right details and enter them here with &quot;Edit the details&quot;.</p>
          </Notice>
        ) : (
          <p className="text-sm text-gray-700">
            The outlet can correct its details until the campaign stops. It gets a message with your reason if that message is set up, so write what is wrong in simple words. Do not write the PAN number.
          </p>
        )
      }
      saved={{ reason: '' }}
      names={{ reason: 'Reason' }}
      validate={(v) => ({ reason: !v.reason.trim() && 'Tell the outlet what to correct.' })}
      send={({ latest, values }) => claimsApi.sendBack(campaignId, latest.winId, { version: latest.version, reason: values.reason.trim() })}
      fields={(d, errors) => <TextField label="What must the outlet correct?" required rows={3} maxLength={500} value={d.values.reason} onChange={(v) => d.set('reason', v)} error={errors.reason} />}
    />
  );
}

/** Sent back by mistake, or the outlet says that nothing is wrong. */
function ConfirmForm({ campaignId, store, ...rest }: PartProps) {
  return (
    <ClaimForm
      {...rest}
      store={store}
      label="Details are right as they are"
      allowed={store.data.allowed.confirmUnchanged}
      doneText="The details stay as they are. The claim can be checked now."
      submitText="Confirm the details"
      intro={<p className="text-sm text-gray-700">Use this when nothing has to be corrected after all. No detail is changed, and the outlet no longer has to do anything.</p>}
      saved={{ reason: '' }}
      names={{ reason: 'Reason' }}
      validate={(v) => ({ reason: reasonError(v) })}
      send={({ latest, values }) => claimsApi.edit(campaignId, latest.winId, { version: latest.version, reason: values.reason.trim(), confirmUnchanged: 'true' })}
      fields={(d, errors) => <TextField label="Why is nothing to be corrected?" required maxLength={500} value={d.values.reason} onChange={(v) => d.set('reason', v)} error={errors.reason} />}
    />
  );
}

function CancelForm({ campaignId, store, ...rest }: PartProps) {
  const { outletName, giftName } = store.data;
  return (
    <ClaimForm
      {...rest}
      store={store}
      label="Cancel this claim"
      allowed={store.data.allowed.cancel}
      doneText="The claim is cancelled. Its gift is free again."
      submitText="Cancel this claim"
      intro={<p className="text-sm text-gray-700">The outlet does not get its gift, and the gift can be given to another winner. This cannot be undone.</p>}
      saved={{ reason: '' }}
      names={{ reason: 'Reason' }}
      validate={(v) => ({ reason: reasonError(v) })}
      confirm={(f) => ({ title: `Cancel the claim of ${outletName}?`, confirmText: 'Yes, cancel the claim', destructive: true, description: f.message, body: giftName && <p>Gift: {giftName}</p> })}
      send={({ latest, values, confirmed }) => claimsApi.cancel(campaignId, latest.winId, { version: latest.version, reason: values.reason.trim(), ...(confirmed ? { confirm: true } : {}) })}
      fields={(d, errors) => <TextField label="Why is it cancelled?" required maxLength={500} value={d.values.reason} onChange={(v) => d.set('reason', v)} error={errors.reason} />}
    />
  );
}

const TEXT_FIELDS: DetailField[] = ['claimantName', 'address', 'city', 'state', 'pincode', 'panNumber'];
const NAMES = { claimantName: 'Name', address: 'Address', city: 'City', state: 'State', pincode: 'Pincode', panNumber: 'PAN number', panPhoto: 'PAN card photo', otherImage: 'Other image', otherImageLabel: 'What it shows', removeOtherImage: 'Image to remove', useKycPan: 'The approved PAN from Loyaltybase', reason: 'Reason' };
const PHOTO = 'image/jpeg,image/png,image/webp,image/heic,.heic';
const cleanPan = (s: string) => s.replace(/\s/g, '').toUpperCase();

function DetailsForm({ campaignId, store, ...rest }: PartProps) {
  const c = store.data;
  // The draft holds the files' names, so "undo", "unsaved" and "saved" work the same for them.
  const kycHelp = useId();
  const [panFile, setPanFile] = useState<File | null>(null);
  const [otherFile, setOtherFile] = useState<File | null>(null);
  const others = c.files.filter((f) => f.kind === 'OTHER');
  const files = (name: string, file: File | null) => (name && file ? [file] : []);
  return (
    <ClaimForm
      {...rest}
      store={store}
      label="Edit the details"
      allowed={c.allowed.edit}
      doneText={(after: ClaimDetail) => (after.claimStatus === c.claimStatus ? 'The details are saved.' : `The details are saved. The claim is now: ${claimText(after.claimStatus)}.`)}
      submitText="Save the details"
      intro={
        <ul className="list-disc space-y-1 pl-5 text-sm text-gray-700">
          {(c.claimStatus === 'CHOSEN' || c.claimStatus === 'SENT_BACK') && <li>Once the name, address, PAN number and PAN photo are all there, the claim counts as submitted.</li>}
          {c.claimStatus === 'CHECKED' && <li>After a change of the name, the PAN number or an image, the details must be checked again.</li>}
          {c.fulfilmentStatus !== 'NOT_SENT' && <li>A parcel was already sent. A new address is only used if the gift is sent again.</li>}
          {(c.panSource === 'KYC' || c.detailsSource === 'KYC') && <li>This changes only this claim, not the outlet&apos;s KYC in Loyaltybase.</li>}
        </ul>
      }
      saved={{
        claimantName: c.claimantName ?? '',
        address: c.address ?? '',
        city: c.city ?? '',
        state: c.state ?? '',
        pincode: c.pincode ?? '',
        panNumber: c.panNumber ?? '',
        panPhoto: '',
        otherImage: '',
        otherImageLabel: '',
        removeOtherImage: '',
        useKycPan: '',
        reason: '',
      }}
      names={NAMES}
      validate={(v, changed) => ({
        pincode: !!v.pincode.trim() && !/^[1-9]\d{5}$/.test(v.pincode.trim()) && 'The pincode must have 6 digits.',
        panNumber: !!v.panNumber.trim() && !/^[A-Z]{5}\d{4}[A-Z]$/.test(cleanPan(v.panNumber)) && 'The PAN number must look like ABCDE1234F.',
        panPhoto: fileError(files(v.panPhoto, panFile), 'This photo'),
        otherImage: v.otherImage ? fileError(files(v.otherImage, otherFile), 'This image') : !!v.otherImageLabel.trim() && 'Choose the image.',
        otherImageLabel: !!v.otherImage && !v.otherImageLabel.trim() && 'Say what the image shows.',
        reason: reasonError(v, changed.size === 1),
      })}
      send={({ latest, values: v, changed }) => {
        const body: ClaimEdit = { version: latest.version, reason: v.reason.trim() };
        const kyc = v.useKycPan === 'true';
        if (kyc) body.useKycPan = 'true';
        for (const name of TEXT_FIELDS) if (changed.has(name) && !(kyc && name === 'panNumber')) body[name] = name === 'panNumber' ? cleanPan(v[name]) : v[name].trim();
        if (v.panPhoto && panFile && !kyc) body.panPhoto = panFile;
        if (v.otherImage && otherFile) Object.assign(body, { otherImage: otherFile, otherImageLabel: v.otherImageLabel.trim() });
        if (v.removeOtherImage) body.removeOtherImage = v.removeOtherImage;
        return claimsApi.edit(campaignId, latest.winId, body);
      }}
      fields={(d, errors) => {
        const field = (name: keyof typeof NAMES, more: Partial<React.ComponentProps<typeof TextField>> = {}) => (
          <TextField label={NAMES[name]} value={d.values[name]} onChange={(v) => d.set(name, v)} error={errors[name]} disabled={store.busy} {...more} />
        );
        const kyc = d.values.useKycPan === 'true';
        const hasPan = !!c.panNumber || c.files.some((f) => f.kind === 'PAN');
        return (
          <>
            {(c.kycPan || kyc) && (
              <div className="space-y-1">
                <label className="flex min-h-11 items-start gap-2 py-2 text-sm font-medium text-gray-900">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={kyc}
                    disabled={store.busy}
                    aria-describedby={kycHelp}
                    onChange={(e) => {
                      d.set('useKycPan', e.target.checked ? 'true' : '');
                      if (!e.target.checked) return;
                      // A typed number or chosen photo would not be sent, so it does not stay on screen either.
                      d.set('panNumber', c.panNumber ?? '');
                      d.set('panPhoto', '');
                      setPanFile(null);
                    }}
                  />
                  {hasPan ? 'Replace the PAN number and photo of this claim with the PAN approved in Loyaltybase' : 'Use the PAN already approved in Loyaltybase'}
                </label>
                <p id={kycHelp} className="text-xs text-gray-600">
                  {hasPan ? 'When you save, the approved number and photo take the place of the present ones.' : 'Copies the approved PAN number and photo to this claim when you save.'} It never changes the outlet&apos;s KYC record.
                </p>
              </div>
            )}
            <div className="grid gap-4 sm:grid-cols-2">
              {field('claimantName', { maxLength: 120 })}
              {field('panNumber', { maxLength: 14, disabled: store.busy || kyc })}
              {field('address', { maxLength: 500, rows: 2, className: 'sm:col-span-2' })}
              {field('city', { maxLength: 100 })}
              {field('state', { maxLength: 100 })}
              {field('pincode', { maxLength: 6, inputMode: 'numeric' })}
            </div>
            <FileField
              label="New PAN card photo"
              accept={PHOTO}
              files={files(d.values.panPhoto, panFile)}
              onChange={([f]) => {
                setPanFile(f ?? null);
                d.set('panPhoto', f?.name ?? '');
              }}
              error={errors.panPhoto}
              disabled={store.busy || kyc}
              help="Optional. JPG, PNG, WEBP or HEIC, up to 5 MB. The photo it replaces is kept in the history."
            />
            <div className="grid gap-4 sm:grid-cols-2">
              <FileField
                label="Add another image"
                accept={PHOTO}
                files={files(d.values.otherImage, otherFile)}
                onChange={([f]) => {
                  setOtherFile(f ?? null);
                  d.set('otherImage', f?.name ?? '');
                }}
                error={errors.otherImage}
                disabled={store.busy}
                help="Optional, up to 5 for one claim, 5 MB each."
              />
              {field('otherImageLabel', { maxLength: 60, help: 'For example: address proof.' })}
            </div>
            {others.length > 0 && (
              <SelectField label="Remove another image" empty="None" value={d.values.removeOtherImage} onChange={(v) => d.set('removeOtherImage', v)} options={others.map((f) => [f.fileId, `${f.label ?? 'Other image'}${f.addedAt ? `, added ${formatISTDateTime(f.addedAt)}` : ''}`])} disabled={store.busy} />
            )}
            {field('reason', { label: 'Reason for the change', required: true, maxLength: 500, help: 'Kept in the history.' })}
          </>
        );
      }}
    />
  );
}

/** Every file of the claim but the PAN photo in use. */
export function OtherFiles({ campaignId, claim: c }: { campaignId: string; claim: ClaimDetail }) {
  const rest = c.files.filter((f, i) => f.kind !== 'PAN' || i !== c.files.findIndex((x) => x.kind === 'PAN'));
  if (rest.length === 0) return null;
  return (
    <Section title="Other files" intro="Each time a file opens, your name and the time are recorded.">
      <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {rest.map((f) => (
          <li key={f.fileId} className={cn('min-w-0 space-y-2 rounded-lg border border-gray-200 p-3', f.kind === 'OLD' && 'bg-gray-50')}>
            <p className="break-words text-sm font-medium text-gray-900">{f.label ?? 'File'}</p>
            <p className="text-xs text-gray-600">
              {f.kind === 'OLD' ? 'No longer used. Kept for the history' : f.kind === 'PROOF' ? 'Proof of the outcome' : 'Image on this claim'}
              {f.addedAt && `, ${(f.kind === 'PROOF' ? formatISTDate : formatISTDateTime)(f.addedAt)}`}
            </p>
            <PrivateFile campaignId={campaignId} winId={c.winId} fileId={f.fileId} name={f.label ?? 'File'} />
          </li>
        ))}
      </ul>
    </Section>
  );
}
