'use client';

/**
 * The winner's PAN card photo (Gifsy admin only: the API sends `hasPanPhoto` to nobody else). Nothing is requested until
 * the button is pressed, because the server records every view. The photo is read into memory rather than put in an <img>
 * address, so a refusal can be explained; it is removed from the screen when its two-minute link would have ended.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api-client';
import { ErrorBox } from '../../../scratch/_components/scratch-shared';
import { failureText, panPhotoLinkUrl } from '../_lib/results-api';

/** Same as PAN_PHOTO_LINK_SECONDS in the API. Counted here from the request, as this device's clock may be wrong. */
export const PAN_PHOTO_VIEW_MS = 120_000;
const IMAGES = ['image/jpeg', 'image/png', 'image/webp'];
const PDF = 'application/pdf';
const UNREACHABLE = 'The photo could not be loaded. Check your connection and try again.';

type View = { step: 'closed' } | { step: 'loading' } | { step: 'open'; src: string; type: string } | { step: 'expired' } | { step: 'error'; message: string };

async function fetchPhoto(campaignId: string, winId: string): Promise<{ blob: Blob } | { error: string }> {
  const link = await api.post<{ url: string }>(panPhotoLinkUrl(campaignId, winId), {});
  if (!link.success) return { error: failureText(link) };
  if (!link.data?.url) return { error: 'The server sent an empty reply. Please try again.' };
  try {
    const res = await fetch(link.data.url, { cache: 'no-store' });
    if (res.ok) return { blob: await res.blob() };
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    return { error: body?.error || `The photo could not be loaded (error ${res.status}).` };
  } catch {
    return { error: UNREACHABLE };
  }
}

export function PanPhoto({ campaignId, winId, name }: { campaignId: string; winId: string; name: string }) {
  const [view, setView] = useState<View>({ step: 'closed' });
  const mounted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const src = useRef<string | undefined>(undefined);

  const drop = () => {
    clearTimeout(timer.current);
    if (src.current) URL.revokeObjectURL(src.current);
    src.current = undefined;
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      drop();
    };
  }, []);

  const show = async () => {
    drop();
    setView({ step: 'loading' });
    const asked = Date.now();
    const photo = await fetchPhoto(campaignId, winId);
    if (!mounted.current) return;
    if ('error' in photo) return setView({ step: 'error', message: photo.error });
    const left = asked + PAN_PHOTO_VIEW_MS - Date.now();
    if (left <= 0) return setView({ step: 'expired' });
    src.current = URL.createObjectURL(photo.blob);
    timer.current = setTimeout(() => {
      drop();
      setView({ step: 'expired' });
    }, left);
    setView({ step: 'open', src: src.current, type: photo.blob.type.split(';')[0] });
  };
  const hide = () => {
    drop();
    setView({ step: 'closed' });
  };

  const open = view.step === 'open';
  return (
    <div className="space-y-3">
      {/* One button for every step, so the keyboard focus never moves. */}
      <Button variant="outline" className="min-h-11" loading={view.step === 'loading'} onClick={() => (open ? hide() : void show())}>
        {open ? 'Hide PAN photo' : view.step === 'loading' ? 'Opening the photo…' : view.step === 'closed' ? 'Show PAN photo' : 'Show PAN photo again'}
      </Button>
      <p className="text-xs text-gray-600">Each time you open the photo, your name and the time are recorded. It stays open for up to two minutes.</p>
      <div role="status">{view.step === 'expired' && <p className="text-sm text-amber-900">The two minutes are over, so the photo was closed.</p>}</div>
      {view.step === 'error' && <ErrorBox message={`Couldn't open the PAN photo: ${view.message}`} />}
      {open &&
        (IMAGES.includes(view.type) ? (
          // eslint-disable-next-line @next/next/no-img-element -- a private photo held in memory; next/image cannot serve it
          <img
            src={view.src}
            alt={`PAN card photo of ${name}`}
            className="max-h-[70vh] max-w-full rounded-lg border border-gray-200"
            onError={() => {
              drop();
              setView({ step: 'error', message: 'The file could not be shown as a picture. It may be damaged.' });
            }}
          />
        ) : view.type === PDF ? (
          <a href={view.src} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center text-sm font-medium underline">
            Open the PAN card PDF in a new tab
          </a>
        ) : (
          <a href={view.src} download="pan-photo" className="inline-flex min-h-11 items-center text-sm font-medium underline">
            This file cannot be shown here. Download it
          </a>
        ))}
    </div>
  );
}
