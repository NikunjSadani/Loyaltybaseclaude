'use client';

/** Downloads an Excel file of the delivery API. A failure is shown with "try again"; a saved file is named. */
import React from 'react';
import { Button } from '@/components/ui/button';
import { downloadBlob } from '@/lib/download';
import { errorMessageOf, filenameFrom } from '@/lib/scratch/history';
import { ErrorBox } from '../../../scratch/_components/scratch-shared';
import { DoneNote, useMessage, useNewAction } from '../../setup/_components/setup-ui';
import { useBusy } from '../../setup/_lib/hooks';

type Answer = { saved: string } | { empty: string } | { error: string };

/** These downloads are REFUSED for one reason only: there is nothing to put in the file. That is an answer, not a failure. */
async function fetchFile(url: string, fallbackName: string): Promise<Answer> {
  try {
    const res = await fetch(url);
    if (!res.ok || (res.headers.get('content-type') ?? '').includes('application/json')) {
      const body = (await res.json().catch(() => null)) as { details?: { code?: string } } | null;
      const text = errorMessageOf(body, res.ok ? 500 : res.status);
      return res.status === 422 && body?.details?.code === 'REFUSED' ? { empty: text } : { error: text };
    }
    const saved = filenameFrom(res.headers.get('content-disposition'), fallbackName);
    downloadBlob(await res.blob(), saved);
    return { saved };
  } catch {
    return { error: "Couldn't reach the server. Check your connection and try again." };
  }
}

export function DownloadButton({ url, fallbackName, label, then }: { url: string; fallbackName: string; label: string; then?: string }) {
  const { busy, run } = useBusy();
  const [answer, setAnswer] = useMessage<Answer>();
  const begin = useNewAction();
  const download = async () => {
    begin();
    const r = await run(() => fetchFile(url, fallbackName));
    if (r) setAnswer(r);
  };
  return (
    <div className="space-y-2 text-left">
      <Button type="button" variant="outline" className="min-h-11 bg-white" loading={busy} onClick={() => void download()}>
        {busy ? 'Preparing the file…' : label}
      </Button>
      {answer && 'error' in answer && <ErrorBox message={`Couldn't download the file: ${answer.error}`} onRetry={() => void download()} />}
      <div role="status">{answer && 'empty' in answer && <p className="text-sm font-medium text-gray-900">{answer.empty}</p>}</div>
      {answer && 'saved' in answer && (
        <DoneNote>
          Saved {answer.saved}. {then}
        </DoneNote>
      )}
    </div>
  );
}
