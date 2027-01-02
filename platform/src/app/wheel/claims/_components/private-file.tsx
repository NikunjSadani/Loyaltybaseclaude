'use client';

/**
 * One private file of a claim: a PAN photo, another image, a proof of delivery or a replaced file. The server records every
 * view before it gives a link, so nothing is asked for until a person opens the file, or opens a claim that is waiting to be
 * checked (`openAtOnce`). The file is read into memory, so a refusal can be explained, and is closed after two minutes.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ErrorBox } from '../../../scratch/_components/scratch-shared';
import { failureText } from '../../setup/_components/setup-ui';
import { claimsApi } from '../_lib/claims-api';

/** Counted here from the request, as this device's clock may be wrong. */
export const FILE_VIEW_MS = 120_000;
const IMAGES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

type Shown = { step: 'closed' } | { step: 'loading' } | { step: 'open'; src: string; type: string; fileName: string } | { step: 'expired' } | { step: 'error'; message: string };

async function fetchFile(campaignId: string, winId: string, fileId: string): Promise<{ blob: Blob; fileName: string } | { error: string }> {
  const link = await claimsApi.fileLink(campaignId, winId, fileId);
  if (!link.ok) return { error: failureText(link.failure) };
  try {
    const res = await fetch(link.data.url, { cache: 'no-store' });
    // The name carries the ending (.heic), without which the computer cannot open a download.
    if (res.ok) return { blob: await res.blob(), fileName: /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'wheel-file' };
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    return { error: body?.error || `The file could not be loaded (error ${res.status}).` };
  } catch {
    return { error: 'The file could not be loaded. Check your connection and try again.' };
  }
}

export function PrivateFile({ campaignId, winId, fileId, name, openAtOnce = false, onSeen }: { campaignId: string; winId: string; fileId: string; name: string; openAtOnce?: boolean; onSeen?: () => void }) {
  const [shown, setShown] = useState<Shown>({ step: openAtOnce ? 'loading' : 'closed' });
  const src = useRef<string | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Raised when the file is closed or asked for again: an older answer is then dropped. */
  const asked = useRef(0);

  const drop = useCallback(() => {
    asked.current++;
    clearTimeout(timer.current);
    if (src.current) URL.revokeObjectURL(src.current);
    src.current = undefined;
  }, []);
  const load = useCallback(async () => {
    drop();
    const mine = asked.current;
    const start = Date.now();
    const file = await fetchFile(campaignId, winId, fileId);
    if (mine !== asked.current) return;
    if ('error' in file) return setShown({ step: 'error', message: file.error });
    const left = start + FILE_VIEW_MS - Date.now();
    if (left <= 0) return setShown({ step: 'expired' });
    src.current = URL.createObjectURL(file.blob);
    timer.current = setTimeout(() => {
      drop();
      setShown({ step: 'expired' });
    }, left);
    setShown({ step: 'open', src: src.current, type: file.blob.type.split(';')[0], fileName: file.fileName });
  }, [campaignId, winId, fileId, drop]);

  // Only the first value counts: once the details are checked the photo stays as it is.
  const atOnce = useRef(openAtOnce);
  useEffect(() => {
    // One tick later, so a page that is mounted twice (React's development check) is recorded as one view.
    const start = atOnce.current ? setTimeout(() => void load(), 0) : undefined;
    return () => {
      clearTimeout(start);
      drop();
    };
  }, [load, drop]);

  const open = shown.step === 'open';
  const press = () => {
    if (open) {
      drop();
      setShown({ step: 'closed' });
    } else {
      setShown({ step: 'loading' });
      void load();
    }
  };
  return (
    <div className="space-y-2">
      {open &&
        (IMAGES.includes(shown.type) ? (
          <a href={shown.src} target="_blank" rel="noreferrer" title="Open in a new tab" className="block">
            {/* eslint-disable-next-line @next/next/no-img-element -- a private file held in memory; next/image cannot serve it */}
            <img
              src={shown.src}
              alt={name}
              className="max-h-[60vh] max-w-full rounded-lg border border-gray-200 bg-gray-50 object-contain"
              onLoad={onSeen}
              onError={() => {
                drop();
                setShown({ step: 'error', message: 'The file could not be shown as a picture. It may be damaged.' });
              }}
            />
          </a>
        ) : shown.type === 'application/pdf' ? (
          <>
            <iframe src={shown.src} title={name} onLoad={(e) => e.currentTarget.offsetParent && onSeen?.()} className="hidden h-[60vh] w-full rounded-lg border border-gray-200 md:block" />
            <a href={shown.src} target="_blank" rel="noreferrer" onClick={onSeen} className="inline-flex min-h-11 items-center text-sm font-medium underline">
              Open the PDF in a new tab
            </a>
          </>
        ) : (
          <a href={shown.src} download={shown.fileName} onClick={onSeen} className="inline-flex min-h-11 items-center text-sm font-medium underline">
            This file cannot be shown here. Download it
          </a>
        ))}
      <div role="status">{shown.step === 'expired' && <p className="text-sm text-amber-900">The two minutes are over, so the file was closed.</p>}</div>
      {shown.step === 'error' && <ErrorBox message={`Couldn't open "${name}": ${shown.message}`} />}
      {/* One button for every step, so the keyboard focus never moves. */}
      <Button type="button" variant="outline" className="min-h-11 bg-white" loading={shown.step === 'loading'} aria-label={open ? `Hide: ${name}` : `Show: ${name}`} onClick={press}>
        {open ? 'Hide' : shown.step === 'loading' ? 'Opening…' : shown.step === 'closed' ? 'Show' : 'Show again'}
      </Button>
    </div>
  );
}
