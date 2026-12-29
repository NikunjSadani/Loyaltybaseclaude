'use client';

/** What the CA answered about tax on the gifts. No gift can be sent until it is recorded; it may be changed later. */
import React from 'react';
import Link from 'next/link';
import { formatISTDateTime } from '@/lib/ist-date';
import { LINK } from '../../results/_components/results-ui';
import type { RecordStore } from '../_lib/hooks';
import { paths, setupApi, type Detail } from '../_lib/setup-api';
import { EditForm } from './edit-form';
import { Notice, Section, TextField } from './setup-ui';

export const TAX_QUESTION = 'Record this only after your CA has answered. Gifts can be sent once it is recorded. Nothing is posted to the TDS registers yet.';

export function TaxPanel({ store }: { store: RecordStore<Detail> }) {
  const { id, tax } = store.data.campaign;
  return (
    <Section id="tax" title="Tax decision" intro="What your CA answered about tax on the gifts of this campaign. It is kept as a record: no tax is worked out from it.">
      {tax ? (
        <div className="text-sm text-gray-700">
          <p className="break-words">
            Recorded{tax.recordedByName && ` by ${tax.recordedByName}`} on {formatISTDateTime(tax.recordedAt)}.
          </p>
          <Link href={paths.history(id, 'group=SETUP')} className={`${LINK} inline-flex min-h-11 items-center`}>
            See earlier answers in the history
          </Link>
        </div>
      ) : (
        <Notice>Not recorded yet. No gift of this campaign can be sent until it is.</Notice>
      )}
      <EditForm
        store={store}
        label="Tax decision"
        saved={{ treatment: tax?.treatment ?? '', note: tax?.note ?? '' }}
        names={{ treatment: 'What the CA answered', note: 'Note' }}
        bringTo
        done="The tax decision is recorded."
        submitText={tax ? 'Change the decision' : 'Record the decision'}
        validate={(v) => ({ treatment: !v.treatment.trim() && 'Type what your CA answered.', note: !v.note.trim() && 'Type a note, for example who answered and when.' })}
        confirm={(_, typed) => ({
          title: tax ? 'Change the tax decision?' : 'Record the tax decision?',
          confirmText: tax ? 'Yes, change it' : 'Yes, record it',
          description: tax ? `${TAX_QUESTION} The change counts for gifts sent from now on.` : TAX_QUESTION,
          body: (
            <dl className="space-y-2 rounded-lg border border-gray-200 p-3 text-gray-900">
              <div>
                <dt className="text-xs text-gray-600">What the CA answered</dt>
                <dd className="break-words font-semibold">{typed.treatment.trim()}</dd>
              </div>
              <div>
                <dt className="text-xs text-gray-600">Note</dt>
                <dd className="whitespace-pre-line break-words">{typed.note.trim()}</dd>
              </div>
            </dl>
          ),
        })}
        send={async ({ latest, values, confirmed }) =>
          // The question always comes first, whatever the API would answer to a call without it.
          confirmed
            ? setupApi.recordTax(latest, { treatment: values.treatment.trim(), note: values.note.trim(), confirm: true })
            : { ok: false, failure: { kind: 'confirm', confirm: 'confirm', message: TAX_QUESTION, warnings: [] } }
        }
        fields={(d, errors) => (
          <>
            <TextField
              label="What the CA answered"
              required
              value={d.values.treatment}
              onChange={(v) => d.set('treatment', v)}
              error={errors.treatment}
              maxLength={200}
              help="In one line, for example the section of the law and who pays the tax."
            />
            <TextField label="Note" required rows={3} value={d.values.note} onChange={(v) => d.set('note', v)} error={errors.note} maxLength={2_000} help="For example who answered, when, and any conditions." />
          </>
        )}
      />
    </Section>
  );
}
