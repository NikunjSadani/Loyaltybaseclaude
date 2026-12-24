'use client';

/**
 * BrandWordmark — a client's uploaded COLOUR wordmark (Brand Assets → "Wordmark (colour)"), for light surfaces.
 * ⚠️ PLATFORM-WIDE (scratch screens of every client; owner-approved 2026-12-24): a client without one gets `fallback`,
 * i.e. exactly what the screen showed before. An image that fails to load also falls back, so nobody ever sees a
 * broken-image icon — including one that failed before React attached (server-rendered page on a slow phone).
 */
import { useCallback, useState } from 'react';

export function BrandWordmark({
  src,
  alt,
  className,
  plateClassName,
  fallback = null,
}: {
  src: string | null | undefined;
  alt: string;
  className?: string;
  /** Wrapper drawn only together with the image (e.g. the white plate on the outlet page). */
  plateClassName?: string;
  fallback?: React.ReactNode;
}) {
  // Remember WHICH url failed, so a newly uploaded logo is tried again.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const url = src?.trim() || null;
  const checkEarlyFailure = useCallback(
    (img: HTMLImageElement | null) => {
      if (img && url && img.complete && img.naturalWidth === 0 && img.currentSrc) setFailedSrc(url);
    },
    [url],
  );
  if (!url || failedSrc === url) return <>{fallback}</>;
  // eslint-disable-next-line @next/next/no-img-element -- per-tenant uploaded asset with an unknown size
  const img = <img ref={checkEarlyFailure} src={url} alt={alt} className={className} onError={() => setFailedSrc(url)} />;
  return plateClassName ? <div className={plateClassName}>{img}</div> : img;
}
