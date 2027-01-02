/* ─── Open / download a KYC document (shared) ─────────────────────────────────────
   The backend inlines private KYC documents as `data:` URLs (K12), and modern browsers BLOCK opening a `data:` URL
   as a top-level tab (a blank page). These helpers convert it to a `blob:` URL first. A document's mime is
   client-supplied at upload, so only known-safe types render; anything else is opened as octet-stream (downloaded,
   never executed in our origin). Moved out of the sales KYC detail page so every surface uses ONE implementation.
─────────────────────────────────────────────────────────────────────────────── */

/** Mimes safe to RENDER in a top-level tab. */
export const SAFE_RENDER_MIMES = new Set([
  'image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp', 'application/pdf',
]);

/** A KYC document's inlined `data:` URL → a `blob:` URL + its (safe) mime, or null. The caller revokes the URL. */
export function dataUrlToBlob(viewUrl: string): { url: string; mime: string } | null {
  if (!viewUrl.startsWith('data:')) return null;
  try {
    const comma = viewUrl.indexOf(',');
    const rawMime = viewUrl.slice(5, viewUrl.indexOf(';')).toLowerCase();
    const mime = SAFE_RENDER_MIMES.has(rawMime) ? rawMime : 'application/octet-stream';
    const bin = atob(viewUrl.slice(comma + 1));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { url: URL.createObjectURL(new Blob([bytes], { type: mime })), mime };
  } catch {
    return null;
  }
}

/** Open a KYC document in a new tab (`data:` → `blob:`; otherwise http(s) or a same-origin path only). */
export function openDocument(viewUrl: string): void {
  if (!viewUrl) return;
  if (viewUrl.startsWith('data:')) {
    const b = dataUrlToBlob(viewUrl);
    if (b) {
      window.open(b.url, '_blank', 'noopener,noreferrer');
      setTimeout(() => URL.revokeObjectURL(b.url), 60_000); // let the tab load, then free
    }
    return;
  }
  // Never javascript:/other schemes.
  if (/^https?:\/\//i.test(viewUrl) || /^\/(?!\/)/.test(viewUrl)) window.open(viewUrl, '_blank', 'noopener,noreferrer');
}

/** Download a KYC document under `fileName` (`data:` → `blob:` so the browser saves the real bytes). */
export function downloadDocument(viewUrl: string, fileName: string): void {
  if (!viewUrl) return;
  let href = viewUrl;
  let revoke: string | null = null;
  if (viewUrl.startsWith('data:')) {
    const b = dataUrlToBlob(viewUrl);
    if (!b) return;
    href = b.url;
    revoke = b.url;
  } else if (!/^https?:\/\//i.test(viewUrl) && !/^\/(?!\/)/.test(viewUrl)) {
    return;
  }
  const a = document.createElement('a');
  a.href = href;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  if (revoke) setTimeout(() => URL.revokeObjectURL(revoke as string), 60_000);
}
