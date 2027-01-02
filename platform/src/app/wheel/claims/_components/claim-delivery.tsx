'use client';

/** The gift, its parcels, and the delivery steps: send, record the outcome, correct the tracking, undo, returned or lost. */
import React, { useRef, useState } from 'react';
import { formatISTDate, istDateKey } from '@/lib/ist-date';
import { deliveryText, failedParcelText, parcelText, rupees } from '../../results/_lib/results-text';
import { Notice, RadioField, Section, TextField } from '../../setup/_components/setup-ui';
import { claimsApi, type ClaimDetail, type Dispatch } from '../_lib/claims-api';
import { ActionBar, ClaimForm, Line, Lines, reasonError, type ActionButton, type PartProps } from './claim-parts';
import { DateField, dayError, fileError, FileField } from './claims-ui';

type Key = 'send' | 'outcome' | 'parcel' | 'undo' | 'track';

const latestOf = (c: ClaimDetail): Dispatch | undefined => c.dispatches.reduce<Dispatch | undefined>((a, b) => (a && a.attemptNo > b.attemptNo ? a : b), undefined);

/** The steps that belong to where the gift is now. Whether each is possible is the API's answer. */
function actionsOf(c: ClaimDetail): ActionButton<Key>[] {
  const { allowed: a } = c;
  const last = latestOf(c);
  const track: ActionButton<Key>[] = last ? [{ key: 'track', label: 'Correct the courier or tracking number', allowed: a.editParcel }] : [];
  const undo: ActionButton<Key> = { key: 'undo', label: 'Undo the outcome', allowed: a.undoOutcome };
  switch (c.fulfilmentStatus) {
    case 'NOT_SENT':
      return [{ key: 'send', label: 'Record that the gift was sent', allowed: a.dispatch }];
    case 'DISPATCHED':
      return [{ key: 'outcome', label: 'Record the outcome', allowed: a.markDelivered.ok ? a.markDelivered : a.markFailed }, ...track];
    case 'FAILED':
      return last?.failedParcel
        ? [{ key: 'send', label: 'Record that the gift was sent again', allowed: a.resend }, ...track]
        : [{ key: 'parcel', label: 'Parcel came back or is lost', allowed: a.markReturned.ok ? a.markReturned : a.markLost }, undo, ...track];
    default:
      return [undo, ...track];
  }
}

export function DeliverySection(form: PartProps) {
  const { store, desk } = form;
  const { open } = desk;
  const c = store.data;
  const last = latestOf(c);
  return (
    <Section title="Gift and delivery">
      <Lines>
        <Line label="Gift">{c.giftName ?? 'Not chosen'}</Line>
        {c.giftValuePaise !== null && <Line label="Gift value">{rupees(c.giftValuePaise)}</Line>}
        <Line label="Delivery">{deliveryText(c)}</Line>
      </Lines>
      {c.dispatches.length > 0 && (
        <ol aria-label="Parcels" className="space-y-3">
          {[...c.dispatches].sort((x, y) => y.attemptNo - x.attemptNo).map((d) => (
            <li key={d.id} className="rounded-lg border border-gray-200 p-3">
              <Parcel d={d} />
            </li>
          ))}
        </ol>
      )}
      <ActionBar label="Actions for the delivery" actions={actionsOf(c)} open={open} busy={store.busy} onPress={desk.press} />
      {open === 'send' && <SendForm {...form} />}
      {open === 'outcome' && <OutcomeForm {...form} last={last} />}
      {open === 'parcel' && <ParcelForm {...form} />}
      {open === 'undo' && <UndoForm {...form} />}
      {open === 'track' && last && <TrackForm {...form} last={last} />}
    </Section>
  );
}

const placeOf = (d: Dispatch) => [d.recipientAddress, d.recipientCity, d.recipientState, d.recipientPincode].filter(Boolean).join(', ');

function Parcel({ d }: { d: Dispatch }) {
  return (
    <Lines>
      <Line label={`Parcel ${d.attemptNo}`}>
        {parcelText(d.outcome)}
        {d.outcomeAt && ` on ${formatISTDate(d.outcomeAt)}`}
      </Line>
      <Line label="Sent on">{formatISTDate(d.dispatchedAt)}</Line>
      <Line label="Courier">{d.courier}</Line>
      <Line label="Tracking number">{d.trackingNumber}</Line>
      <Line label="Sent to">
        {d.recipientName}, {d.recipientMobile}
        <span className="block">{placeOf(d)}</span>
      </Line>
      {d.outcome === 'FAILED' && <Line label="Where the parcel is">{d.failedParcel ? failedParcelText(d.failedParcel) : 'Not known yet'}</Line>}
      {d.outcomeNote && <Line label="Note">{d.outcomeNote}</Line>}
      {d.isReplacement && <Line label="Gift unit">Another unit, because the one before was lost</Line>}
    </Lines>
  );
}

const today = () => istDateKey(new Date());

/** Only https and localhost have randomUUID. */
const newKey = () => (typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''));

function SendForm({ campaignId, store, ...rest }: PartProps) {
  const c = store.data;
  const again = c.fulfilmentStatus === 'FAILED';
  const failedAt = again ? latestOf(c)?.outcomeAt : null;
  const failedLater = !!failedAt && istDateKey(failedAt) > istDateKey(c.wonAt);
  const min = failedLater ? istDateKey(failedAt) : istDateKey(c.wonAt);
  /** The same for every try of this form, so a repeat after a lost answer cannot send the gift twice. */
  const requestKey = useRef<string | null>(null);
  const place = [c.address, c.city, c.state, c.pincode].filter(Boolean).join(', ');
  return (
    <ClaimForm
      {...rest}
      store={store}
      label={again ? 'Record that the gift was sent again' : 'Record that the gift was sent'}
      allowed={again ? c.allowed.resend : c.allowed.dispatch}
      doneText="The parcel is recorded as sent."
      submitText="Save as sent"
      intro={
        <>
          <p className="break-words text-sm text-gray-700">
            {c.giftName} goes to <strong>{c.claimantName}</strong>, {c.mobile || 'no usable mobile'}, {place}.
          </p>
          <Notice>
            <p className="font-semibold">A parcel cannot be removed after you save it. Only its courier and tracking number can be corrected.</p>
            {c.mobileProblem !== null ? (
              <p className="break-words">The outlet gets NO message: {c.mobileProblem} Tell it another way.</p>
            ) : (
              <p>The outlet is told at once, with the courier and tracking number, if that message is set up.</p>
            )}
          </Notice>
          {again && latestOf(c)?.failedParcel === 'LOST' && <Notice>The first parcel was lost, so this uses another unit of the gift.</Notice>}
        </>
      }
      saved={{ courier: '', trackingNumber: '', on: today() }}
      names={{ courier: 'Courier', trackingNumber: 'Tracking number', on: 'Sent on' }}
      validate={(v) => ({ courier: !v.courier.trim() && 'Type the courier.', on: dayError(v.on, min, today(), failedLater ? 'the day the last parcel failed' : 'the day of the win') })}
      send={({ latest, values: v }) =>
        claimsApi.dispatch(campaignId, latest.winId, {
          version: latest.version,
          requestKey: (requestKey.current ??= newKey()),
          courier: v.courier.trim(),
          ...(v.trackingNumber.trim() ? { trackingNumber: v.trackingNumber.trim() } : {}),
          dispatchedOn: v.on,
        })
      }
      fields={(d, errors) => (
        <div className="grid gap-4 sm:grid-cols-3">
          <TextField label="Courier" required maxLength={100} value={d.values.courier} onChange={(v) => d.set('courier', v)} error={errors.courier} />
          <TextField label="Tracking number" maxLength={100} value={d.values.trackingNumber} onChange={(v) => d.set('trackingNumber', v)} help={c.mobileProblem !== null ? 'Can be added later.' : 'Can be added later, but the outlet gets no second message.'} />
          <DateField label="Sent on" min={min} max={today()} value={d.values.on} onChange={(v) => d.set('on', v)} error={errors.on} />
        </div>
      )}
    />
  );
}

function OutcomeForm({ campaignId, store, last, ...rest }: PartProps & { last?: Dispatch }) {
  const { allowed } = store.data;
  const [proof, setProof] = useState<File[]>([]);
  const min = last ? istDateKey(last.dispatchedAt) : '';
  return (
    <ClaimForm
      {...rest}
      store={store}
      label="Record the outcome"
      allowed={allowed.markDelivered.ok ? allowed.markDelivered : allowed.markFailed}
      doneText={(after) => (after.fulfilmentStatus === 'DELIVERED' ? 'The gift is recorded as delivered.' : 'The delivery is recorded as failed.')}
      submitText="Save the outcome"
      saved={{ outcome: '', on: today(), note: '', proof: '' }}
      names={{ outcome: 'Outcome', on: 'Date', note: 'Note', proof: 'Proof' }}
      validate={(v) => ({
        outcome: !v.outcome && 'Choose the outcome.',
        on: dayError(v.on, min, today(), 'the day it was sent'),
        note: v.outcome === 'FAILED' && !v.note.trim() && 'Say why the delivery failed.',
        proof: !!v.proof && (proof.length > 3 ? 'Choose at most 3 files.' : fileError(proof, 'One of the files')),
      })}
      send={({ latest, values: v }) =>
        claimsApi.outcome(
          campaignId,
          latest.winId,
          { version: latest.version, outcome: v.outcome === 'DELIVERED' ? 'DELIVERED' : 'FAILED', outcomeOn: v.on, ...(v.note.trim() ? { note: v.note.trim() } : {}) },
          v.proof ? proof : [],
        )
      }
      fields={(d, errors) => (
        <>
          <RadioField
            legend="Outcome"
            value={d.values.outcome}
            onChange={(v) => d.set('outcome', v)}
            error={errors.outcome}
            options={[
              ['DELIVERED', 'The gift was delivered'],
              ['FAILED', 'The delivery failed'],
            ]}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <DateField label="Outcome date" min={min} max={today()} value={d.values.on} onChange={(v) => d.set('on', v)} error={errors.on} />
            <TextField label={d.values.outcome === 'FAILED' ? 'Why did it fail?' : 'Note (optional)'} required={d.values.outcome === 'FAILED'} maxLength={500} value={d.values.note} onChange={(v) => d.set('note', v)} error={errors.note} help={d.values.outcome === 'FAILED' ? 'The client can read this reason.' : undefined} />
          </div>
          <FileField
            label="Proof (optional)"
            multiple
            accept="image/jpeg,image/png,image/webp,image/heic,.heic,application/pdf"
            files={d.values.proof ? proof : []}
            onChange={(files) => {
              setProof(files);
              d.set('proof', files.map((f) => f.name).join(', '));
            }}
            error={errors.proof}
            disabled={store.busy}
            help="Up to 3 pictures or PDFs, 5 MB each."
          />
        </>
      )}
    />
  );
}

function ParcelForm({ campaignId, store, ...rest }: PartProps) {
  const { allowed } = store.data;
  return (
    <ClaimForm
      {...rest}
      store={store}
      label="Parcel came back or is lost"
      allowed={allowed.markReturned.ok ? allowed.markReturned : allowed.markLost}
      doneText="It is recorded where the parcel is."
      submitText="Save"
      intro={<Notice>This cannot be undone.</Notice>}
      saved={{ failedParcel: '' }}
      names={{ failedParcel: 'Where the parcel is' }}
      confirm={(_, v) => ({
        title: v.failedParcel === 'LOST' ? 'Record this parcel as lost?' : 'Record that this parcel came back?',
        confirmText: v.failedParcel === 'LOST' ? 'Yes, it is lost' : 'Yes, it came back',
        destructive: true,
        description: `${v.failedParcel === 'LOST' ? 'Sending the gift again then uses another unit from the stock.' : 'Gifsy has the gift again, and the same unit can be sent again.'} This cannot be undone.`,
      })}
      send={async ({ latest, values, confirmed }) =>
        // The API does not ask, so this screen always does.
        confirmed
          ? claimsApi.parcel(campaignId, latest.winId, { version: latest.version, failedParcel: values.failedParcel === 'LOST' ? 'LOST' : 'RETURNED' })
          : { ok: false, failure: { kind: 'confirm', confirm: 'confirm', message: '', warnings: [] } }
      }
      fields={(d) => (
        <RadioField
          legend="Where is the parcel?"
          value={d.values.failedParcel}
          onChange={(v) => d.set('failedParcel', v)}
          options={[
            ['RETURNED', 'It came back to Gifsy. The same unit can be sent again.'],
            ['LOST', 'It is lost. Sending again uses another unit of the gift.'],
          ]}
        />
      )}
    />
  );
}

function UndoForm({ campaignId, store, ...rest }: PartProps) {
  return (
    <ClaimForm
      {...rest}
      store={store}
      label="Undo the outcome"
      allowed={store.data.allowed.undoOutcome}
      doneText="The outcome is undone. The parcel is on its way again."
      submitText="Undo the outcome"
      intro={<p className="text-sm text-gray-700">Use this when the outcome was recorded by mistake. The parcel then counts as on its way.</p>}
      saved={{ reason: '' }}
      names={{ reason: 'Reason' }}
      validate={(v) => ({ reason: reasonError(v) })}
      send={({ latest, values }) => claimsApi.undoOutcome(campaignId, latest.winId, { version: latest.version, reason: values.reason.trim() })}
      fields={(d, errors) => <TextField label="Why is it undone?" required maxLength={500} value={d.values.reason} onChange={(v) => d.set('reason', v)} error={errors.reason} />}
    />
  );
}

function TrackForm({ campaignId, store, last, ...rest }: PartProps & { last: Dispatch }) {
  return (
    <ClaimForm
      {...rest}
      store={store}
      label="Correct the courier or tracking number"
      allowed={store.data.allowed.editParcel}
      doneText="The parcel is corrected."
      submitText="Save the correction"
      intro={<p className="text-sm text-gray-700">For parcel {last.attemptNo}, sent on {formatISTDate(last.dispatchedAt)}. The outlet gets no new message.</p>}
      saved={{ courier: last.courier ?? '', trackingNumber: last.trackingNumber ?? '', reason: '' }}
      names={{ courier: 'Courier', trackingNumber: 'Tracking number', reason: 'Reason' }}
      validate={(v, changed) => ({ courier: !v.courier.trim() && 'Type the courier.', reason: reasonError(v, changed.size === 1) })}
      send={({ latest, values: v, changed }) =>
        claimsApi.correctParcel(campaignId, latest.winId, last.id, {
          version: latest.version,
          reason: v.reason.trim(),
          ...(changed.has('courier') ? { courier: v.courier.trim() } : {}),
          ...(changed.has('trackingNumber') ? { trackingNumber: v.trackingNumber.trim() } : {}),
        })
      }
      fields={(d, errors) => (
        <div className="grid gap-4 sm:grid-cols-3">
          <TextField label="Courier" required maxLength={100} value={d.values.courier} onChange={(v) => d.set('courier', v)} error={errors.courier} />
          <TextField label="Tracking number" maxLength={100} value={d.values.trackingNumber} onChange={(v) => d.set('trackingNumber', v)} />
          <TextField label="Reason for the correction" required maxLength={500} value={d.values.reason} onChange={(v) => d.set('reason', v)} error={errors.reason} />
        </div>
      )}
    />
  );
}
