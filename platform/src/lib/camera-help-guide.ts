/**
 * camera-help-guide.ts — finds the tenant's in-app Help & videos guide "Allow camera access" (HELP-VIDEOS.md § 3,
 * SALES guide #3) at RUNTIME, so the blocked-camera guide can offer "Watch how (video)" only where that guide really
 * exists for this tenant + role and has a video. No build-time config.
 *
 * Audience follows the app the page is in: /sales/** → GET /api/sales/help-topics, /partner/** → /api/partner/help-topics.
 * Anywhere else (e.g. the public scratch microsite — no login) → no lookup, no link. The `helpVideos` flag OFF answers
 * 404 → no link. One request, made only when a camera has actually been refused (never on a normal page load), and
 * tagged background (an automatic lookup, not a person's action).
 */
import { api } from '@/lib/api-client';

export interface CameraHelpGuide {
  id: string;
  title: string;
  /** Short-lived signed stream URL from the list response (played inline — no navigation, so no form is lost). */
  videoUrl: string;
  /** The guide's own page, for reference. */
  href: string;
}

interface TopicRow {
  id?: string;
  title?: string;
  videoUrl?: string | null;
}

/** "Allow camera access" (and close variants such as "Camera access" / "Allow the camera"). */
export function isCameraHelpTitle(title: string | undefined | null): boolean {
  const t = (title ?? '').toLowerCase();
  return /\bcamera\b/.test(t) && /\b(allow|access|permission)\b/.test(t);
}

/** Which app's Help & videos the page belongs to, from its path. */
export function helpAppForPath(pathname: string | undefined | null): 'sales' | 'partner' | null {
  const p = pathname ?? '';
  if (p === '/sales' || p.startsWith('/sales/')) return 'sales';
  if (p === '/partner' || p.startsWith('/partner/')) return 'partner';
  return null;
}

/** The camera help guide with a video for the current page's app, or null (none / flag off / not signed in / error). */
export async function findCameraHelpGuide(pathname: string | undefined | null): Promise<CameraHelpGuide | null> {
  const app = helpAppForPath(pathname);
  if (!app) return null;
  try {
    const r = await api.get<{ topics?: TopicRow[] }>(`/api/${app}/help-topics`, { background: true });
    if (!r.success) return null;
    const topics = Array.isArray(r.data?.topics) ? r.data.topics : [];
    const hit = topics.find((t) => t && typeof t.id === 'string' && isCameraHelpTitle(t.title) && typeof t.videoUrl === 'string' && t.videoUrl);
    if (!hit) return null;
    return { id: hit.id as string, title: hit.title ?? '', videoUrl: hit.videoUrl as string, href: `/${app}/help/${hit.id}` };
  } catch {
    return null;
  }
}
