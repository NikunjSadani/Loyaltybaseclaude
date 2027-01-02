'use client';

/** Downloads the rows of an upload that were not saved, each with its reason, ready to correct and upload again. */
import React from 'react';
import { Button } from '@/components/ui/button';
import { downloadServerXlsx } from '@/lib/scratch/history';
import { ErrorBox } from '../../../scratch/_components/scratch-shared';
import { useBusy } from '../_lib/hooks';
import { rejectedRowsUrl } from '../_lib/setup-api';
import { DoneNote, useMessage, useNewAction } from './setup-ui';

/** `of` names the upload for screen readers where several buttons look alike. */
export function RejectedRows({ campaignId, uploadId, of }: { campaignId: string; uploadId: string; of?: string }) {
  const { busy, run } = useBusy();
  const [error, setError] = useMessage<string>();
  const [saved, setSaved] = useMessage<string>();
  const begin = useNewAction();
  const download = async () => {
    begin();
    setError(null);
    setSaved(null);
    const r = await run(() => downloadServerXlsx(rejectedRowsUrl(campaignId, uploadId), 'wheel-rejected-rows.xlsx'));
    if (!r) return;
    if (r.ok) setSaved(r.filename);
    else setError(r.message);
  };
  return (
    <div className="space-y-2 text-left">
      <Button type="button" variant="outline" className="min-h-11 bg-white" loading={busy} aria-label={of && `Download rejected rows of ${of}`} onClick={() => void download()}>
        {busy ? 'Preparing the file…' : 'Download rejected rows'}
      </Button>
      {error && <ErrorBox message={`Couldn't download the rejected rows: ${error}`} onRetry={() => void download()} />}
      {saved && <DoneNote>Saved {saved}. Correct the rows and upload the file again.</DoneNote>}
    </div>
  );
}
