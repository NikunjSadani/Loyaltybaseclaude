'use client';

/** /wheel/claims/[campaignId]/delivery — many gifts at once: download the list, fill it in, upload it, look at the preview, save. */
import React, { useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { formatISTDateTime } from '@/lib/ist-date';
import { ErrorBox, Loading } from '../../../../scratch/_components/scratch-shared';
import { LINK, TableBox } from '../../../results/_components/results-ui';
import { count, plural } from '../../../results/_lib/results-text';
import { FailureBox, failureText, Section, STACK, STACK_CELL, useErrors, useMessage, useNewAction, useUnsaved } from '../../../setup/_components/setup-ui';
import { useBusy, useFetch } from '../../../setup/_lib/hooks';
import type { Failure } from '../../../setup/_lib/setup-api';
import { ClaimsHeader, FileField } from '../../_components/claims-ui';
import { DownloadButton } from '../../_components/download-button';
import { claimPaths, claimsApi, xlsxUrls, type UploadType } from '../../_lib/claims-api';
import { TYPE_TEXT, UPLOAD_STATUS } from '../../_lib/upload-text';

export default function DeliveryPage() {
  const { campaignId } = useParams<{ campaignId: string }>();
  // The shortest call that knows the campaign and how many gifts are waiting.
  const { load, retry } = useFetch(campaignId, () => claimsApi.queue(campaignId, 'view=TO_SEND&pageSize=1'));
  const data = load.status === 'ready' ? load.data : undefined;
  return (
    <div className="space-y-5">
      <ClaimsHeader campaignId={campaignId} tab="Send many at once" campaign={data?.campaign} />
      {load.status === 'error' && <ErrorBox message={`Couldn't load the campaign, so the numbers of waiting gifts are not known: ${failureText(load.failure)}`} onRetry={retry} />}
      <FileSteps
        campaignId={campaignId}
        type="DISPATCH"
        title="1. Record gifts that were sent"
        waiting={data && `${plural(data.counts.TO_SEND, 'gift')} to send now.`}
        button="Download the gifts to send"
        fallbackName="wheel-to-send.xlsx"
        fill="Fill in the courier, the tracking number and the date for each gift you have sent. Rows you leave empty are not changed."      />
      <FileSteps
        campaignId={campaignId}
        type="OUTCOME"
        title="2. Record outcomes"
        waiting={data && `${plural(data.counts.ON_THE_WAY, 'parcel')} under "On the way" now. The file can hold more: it also has parcels whose details must be checked again, and those are counted under "To check".`}
        button="Download the parcels on the way"
        fallbackName="wheel-on-the-way.xlsx"
        fill="Fill in the outcome and its date, and a note if the delivery failed. The client can read the Note of a failed parcel. Rows you leave empty are not changed."
      />
      <Uploads campaignId={campaignId} />
    </div>
  );
}

const MAX_BYTES = 10 * 1024 * 1024;

function FileSteps({ campaignId, type, title, waiting, button, fallbackName, fill }: { campaignId: string; type: UploadType; title: string; waiting?: string; button: string; fallbackName: string; fill: string }) {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [failure, setFailure] = useMessage<Failure>();
  const { formRef, errors, check } = useErrors();
  const { busy, run } = useBusy();
  /** The preview was made; its page is opening. */
  const [opening, setOpening] = useState(false);
  const begin = useNewAction();
  // Stays on while the preview opens: turning it off goes one step back in the browser, which would cancel the page change.
  useUnsaved(!!file);

  const submit = async () => {
    begin();
    if (opening || !check({ file: !file ? 'Choose the Excel file.' : file.size > MAX_BYTES && 'This file is larger than 10 MB. Split it into smaller files.' }) || !file) return;
    const r = await run(() => claimsApi.uploadFile(campaignId, type, file));
    if (!r) return;
    if (!r.ok) return setFailure(r.failure);
    setOpening(true);
    router.push(claimPaths.upload(campaignId, r.data.id));
  };
  return (
    <Section title={title} intro={waiting}>
      <DownloadButton url={xlsxUrls[type](campaignId)} fallbackName={fallbackName} label={button} then="It holds names and addresses: keep it safe." />
      <p className="text-sm text-gray-700">{fill} Do not change or remove the other columns{type === 'OUTCOME' && ', above all "Claim ID" and "Parcel number"'}. One file holds up to 5,000 rows, oldest first.</p>
      <form
        ref={formRef}
        noValidate
        aria-label={`Upload: ${TYPE_TEXT[type]}`}
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <FileField label="The filled Excel file" accept=".xlsx,.xls" files={file ? [file] : []} onChange={([f]) => setFile(f ?? null)} error={errors.file} disabled={busy || opening} />
        <FailureBox
          title={failure?.kind === 'unknown' ? 'No answer from the server' : 'No preview was made'}
          failure={failure?.kind === 'unknown' ? { kind: 'unknown', message: `${failure.message} No claim was changed. Try again; if a preview was made after all, it is under Previous uploads.` } : failure}
        />
        <Button type="submit" variant="primary" className="min-h-11" loading={busy || opening}>
          Check the file
        </Button>
        <p className="text-xs text-gray-600">Nothing is saved yet: you see a preview first.</p>
      </form>
    </Section>
  );
}

function Uploads({ campaignId }: { campaignId: string }) {
  const { load, retry } = useFetch(campaignId, () => claimsApi.uploads(campaignId));
  return (
    <Section title="Previous uploads">
      {load.status === 'loading' && <Loading label="Loading uploads…" />}
      {load.status === 'error' && <ErrorBox message={`Couldn't load the uploads: ${failureText(load.failure)}`} onRetry={retry} />}
      {load.status === 'ready' &&
        (load.data.items.length === 0 ? (
          <p className="text-sm text-gray-600">No uploads yet.</p>
        ) : (
          <TableBox label="Previous uploads">
            <table {...STACK.table}>
              <caption className="sr-only">Previous uploads</caption>
              <thead {...STACK.head}>
                <tr role="row" className="border-b border-gray-200 text-left text-xs font-medium text-gray-600">
                  {['Upload', 'Status', 'Rows in the file', 'Saved', 'Rejected'].map((h) => (
                    <th key={h} scope="col" className="px-3 py-2">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody {...STACK.body}>
                {load.data.items.map((u) => (
                  <tr key={u.id} {...STACK.row}>
                    <th scope="row" role="rowheader" className={`${STACK_CELL} font-normal`}>
                      <Link href={claimPaths.upload(campaignId, u.id)} className={`${LINK} inline-block break-all py-2 md:py-1`}>
                        {u.fileName ?? 'Excel file'}
                      </Link>
                      <span className="block text-xs text-gray-600">
                        {TYPE_TEXT[u.type]}, {formatISTDateTime(u.createdAt)}
                        {u.uploadedByName && ` by ${u.uploadedByName}`}
                      </span>
                    </th>
                    <td role="cell" data-label="Status" className={`${STACK_CELL} ${u.status === 'SAVING' ? 'font-semibold text-amber-800' : ''}`}>
                      {UPLOAD_STATUS[u.status] ?? u.status}
                    </td>
                    <td role="cell" data-label="Rows in the file" className={`${STACK_CELL} tabular-nums`}>{count(u.rowsInFile)}</td>
                    <td role="cell" data-label="Saved" className={`${STACK_CELL} tabular-nums`}>{count(u.saved)}</td>
                    <td role="cell" data-label="Rejected" className={`${STACK_CELL} tabular-nums`}>{count(u.rejected)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableBox>
        ))}
    </Section>
  );
}
