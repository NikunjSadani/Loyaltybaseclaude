/**
 * camera-help-guide.ts — finds the tenant's in-app Help & videos guide "Allow camera access" (HELP-VIDEOS.md § 3,
 * SALES guide #3) at RUNTIME, so the blocked-camera guide can offer "Watch how (video)" only where that guide really
 * exists for this tenant + role and has a video. No build-time config.
 *
 * Per device: a tenant may keep two versions — "Allow camera access (iPhone)" and "Allow camera access (Android)" (or
 * an untagged "Allow camera access"). iPhone/iPad gets the iPhone one; everyone else the other; with only one, everyone
 * gets that one.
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

/** The iPhone version of the guide ("Allow camera access (iPhone)") — iPhone and iPad share it. */
export function isIphoneCameraHelpTitle(title: string | undefined | null): boolean {
  return isCameraHelpTitle(title) && /\b(iphone|ipad|ios)\b/i.test(title ?? '');
}

/**
 * Which camera guide's video to play for a device. iPhone / iPad → prefer the iPhone guide; every other device →
 * prefer a guide WITHOUT "iPhone" in its title (e.g. "Allow camera access (Android)" or plain "Allow camera access").
 * If only one of the two exists, it is used for everyone (a video for the wrong phone still beats no video).
 */
export function pickCameraHelpGuide<G extends { title: string }>(guides: G[], os: 'android' | 'iphone' | 'computer'): G | null {
  if (!guides.length) return null;
  const iphone = guides.find((g) => isIphoneCameraHelpTitle(g.title));
  const other = guides.find((g) => !isIphoneCameraHelpTitle(g.title));
  return (os === 'iphone' ? iphone ?? other : other ?? iphone) ?? null;
}

/** Which app's Help & videos the page belongs to, from its path. */
export function helpAppForPath(pathname: string | undefined | null): 'sales' | 'partner' | null {
  const p = pathname ?? '';
  if (p === '/sales' || p.startsWith('/sales/')) return 'sales';
  if (p === '/partner' || p.startsWith('/partner/')) return 'partner';
  return null;
}

/**
 * Every camera help guide WITH a video for the current page's app (in the tenant's order), or [] (none / flag off /
 * not signed in / error). The caller picks one per device with `pickCameraHelpGuide`.
 */
export async function findCameraHelpGuides(pathname: string | undefined | null): Promise<CameraHelpGuide[]> {
  const app = helpAppForPath(pathname);
  if (!app) return [];
  try {
    const r = await api.get<{ topics?: TopicRow[] }>(`/api/${app}/help-topics`, { background: true });
    if (!r.success) return [];
    const topics = Array.isArray(r.data?.topics) ? r.data.topics : [];
    return topics
      .filter((t) => t && typeof t.id === 'string' && isCameraHelpTitle(t.title) && typeof t.videoUrl === 'string' && t.videoUrl)
      .map((t) => ({ id: t.id as string, title: t.title ?? '', videoUrl: t.videoUrl as string, href: `/${app}/help/${t.id}` }));
  } catch {
    return [];
  }
}

/** The camera help guide (with a video) for this app AND device, or null. */
export async function findCameraHelpGuide(
  pathname: string | undefined | null,
  os: 'android' | 'iphone' | 'computer' = 'android',
): Promise<CameraHelpGuide | null> {
  return pickCameraHelpGuide(await findCameraHelpGuides(pathname), os);
}
