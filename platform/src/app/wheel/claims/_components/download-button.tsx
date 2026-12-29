'use client';

/** Downloads an Excel file of the delivery API. A failure is shown with "try again"; a saved file is named. */
import React from 'react';
import { Button } from '@/components/ui/button';
import { downloadServerXlsx } from '@/lib/scratch/history';
import { ErrorBox } from '../../../scratch/_components/scratch-shared';
import { DoneNote, useMessage, useNewAction } from '../../setup/_components/setup-ui';
import { useBusy } from '../../setup/_lib/hooks';

export function DownloadButton({ url, fallbackName, label, then }: { url: string; fallbackName: string; label: string; then?: string }) {
  const { busy, run } = useBusy();
  const [error, setError] = useMessage<string>();
  const [saved, setSaved] = useMessage<string>();
  const begin = useNewAction();
  const download = async () => {
    begin();
    const r = await run(() => downloadServerXlsx(url, fallbackName));
    if (r?.ok) setSaved(r.filename);
    else if (r) setError(r.message);
  };
  return (
    <div className="space-y-2 text-left">
      <Button type="button" variant="outline" className="min-h-11 bg-white" loading={busy} onClick={() => void download()}>
        {busy ? 'Preparing the file…' : label}
      </Button>
      {error && <ErrorBox message={`Couldn't download the file: ${error}`} onRetry={() => void download()} />}
      {saved && (
        <DoneNote>
          Saved {saved}. {then}
        </DoneNote>
      )}
    </div>
  );
}
