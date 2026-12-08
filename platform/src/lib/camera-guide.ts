/**
 * camera-guide.ts — the step-by-step "camera is blocked" guide shown by EVERY in-app camera (shared camera-capture,
 * KYC owner/board photo, KYC + partner-rewards UPI QR, scheme photo + scheme UPI QR fields, scratch UPI step) when
 * getUserMedia is refused (NotAllowedError / SecurityError). Owner-approved 2026-12-07 as PLATFORM-WIDE. Pure helpers,
 * no React.
 *
 * Reps don't know a camera can be blocked at TWO levels, so the guide always shows both:
 *   Level 1 — the PHONE must let the browser use the camera (OS app permission / Android quick-settings switch);
 *   Level 2 — the BROWSER must let this website use the camera (site permission).
 *
 * Device detection is NOT re-implemented: the OS comes from the location gate's `currentLocationPlatform()`
 * and the Android browser from the notification guide's `detectAndroidBrowser()`. The only new UA reads are
 * which iPhone browser it is (Chrome on iOS = "CriOS") and whether it's an app's built-in browser (WebView / Facebook /
 * Instagram), which often can't use the camera at all.
 *
 * What the page can and cannot tell (stated honestly in the copy): the Permissions API (where the browser has it for
 * 'camera') reports the SITE permission only:
 *   'denied'  → this website is blocked (site level);
 *   'granted' → the site is allowed, yet the camera was refused → the phone is most likely blocking the browser;
 *   'prompt'  → nothing decided yet — usually the permission pop-up was closed → "tap Retry camera, choose Allow";
 *   unknown   → (no API: older Safari, Firefox) we say nothing more than "blocked", no "most likely" badge.
 *
 * NEVER lead with "reload the page": the KYC and scheme forms keep no draft, so a reload wipes the rep's work. Retry
 * camera always comes first; a reload is offered only as the last resort, with that warning.
 */
import { currentLocationPlatform, type LocationPlatform } from '@/lib/location-gate';
import { detectAndroidBrowser } from '@/lib/pwa/notification-guide';

// ─── One error classification for every in-app camera (so the cameras don't drift) ───

/**
 * 'denied'   — NotAllowedError / SecurityError (or a dismissed prompt): permission → the step-by-step guide;
 * 'busy'     — NotReadableError / TrackStartError / AbortError: another app or photo holds the camera (or Android's
 *              quick-settings "Camera access" switch is off);
 * 'notfound' — NotFoundError / OverconstrainedError, or no camera API at all (insecure context / old WebView).
 */
export type CameraErrorKind = 'denied' | 'busy' | 'notfound';

/**
 * Short, honest messages for the non-permission failures (no permission steps for these). `busy` is the Android
 * wording — only Android has the quick-settings “Camera access” switch; iPhone / computer get `busyNoSwitch`.
 * Pick with `cameraErrorMessage(kind, os)`.
 */
export const CAMERA_ERROR_MESSAGES = {
  busy:
    'The camera is in use by another photo or app, or the phone’s “Camera access” switch in quick settings is off — ' +
    'close the other app or turn Camera access on (pull down from the top of the screen), then retry.',
  busyNoSwitch: 'The camera is in use by another photo or app — close the other app (for example a video call), then retry.',
  notfound: 'No camera is available on this device or browser.',
} as const;

/** The short message for a non-permission camera failure on this device. */
export function cameraErrorMessage(kind: Exclude<CameraErrorKind, 'denied'>, os: CameraGuideOs): string {
  if (kind === 'busy') return os === 'android' ? CAMERA_ERROR_MESSAGES.busy : CAMERA_ERROR_MESSAGES.busyNoSwitch;
  return CAMERA_ERROR_MESSAGES.notfound;
}

/** Does this page have a camera API at all (secure context + mediaDevices.getUserMedia)? */
export function hasCameraApi(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function';
}

/** Map a getUserMedia rejection to what we tell the rep. Unknown errors with a camera API count as 'denied'. */
export function classifyCameraError(err: unknown): CameraErrorKind {
  const name = (err as { name?: string } | null)?.name;
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return 'busy';
  if (
    name === 'NotFoundError' ||
    name === 'DevicesNotFoundError' ||
    name === 'OverconstrainedError' ||
    name === 'ConstraintNotSatisfiedError'
  ) {
    return 'notfound';
  }
  if (!hasCameraApi()) return 'notfound';
  return 'denied';
}

// ─── Focus only follows a user action ─────────────────────────────────────────

/**
 * A camera error panel moves focus to its guide ONLY when that field's camera was just requested by a tap (open / retry
 * / retake) — never when a panel merely (re)mounts (e.g. a sheet re-render, another field's error). Each surface calls
 * `markCameraUserAction(<its testIdPrefix>)` in its tap handler; the guide consumes the mark when it mounts. A mark
 * expires after USER_ACTION_TTL_MS, so a tap whose camera opened fine can't make a much later re-mount grab focus.
 */
const USER_ACTION_TTL_MS = 30_000;
const pendingUserActions = new Map<string, number>();
export function markCameraUserAction(id: string): void {
  pendingUserActions.set(id, Date.now());
}
export function consumeCameraUserAction(id: string): boolean {
  const at = pendingUserActions.get(id);
  pendingUserActions.delete(id);
  return at !== undefined && Date.now() - at <= USER_ACTION_TTL_MS;
}

// ─── Which guide ──────────────────────────────────────────────────────────────

/** Which device's steps to show. */
export type CameraGuideOs = 'android' | 'iphone' | 'computer';
/** Which browser's steps to show (menus differ). */
export type CameraGuideBrowser = 'chrome' | 'safari' | 'samsung' | 'other';
/** Where the block most likely is — see the header. */
export type CameraBlockHint = 'site' | 'device' | 'prompt' | 'unknown';

export interface CameraGuideEnv {
  os: CameraGuideOs;
  browser: CameraGuideBrowser;
  /** Opened from the home-screen icon (installed app). */
  installed: boolean;
  /** An app's built-in browser (Android WebView, Facebook, Instagram) — often can't use the camera at all. */
  inApp: boolean;
}

export interface CameraGuideLevel {
  level: 'phone' | 'site';
  heading: string;
  steps: string[];
  /** True when the permission check points at this level (only for a definite 'site' / 'device' answer). */
  likely: boolean;
}

export interface CameraGuide {
  title: string;
  intro: string;
  /** Shown before the two levels (in-app browsers: "Open this page in Chrome first"). */
  preface?: { heading: string; steps: string[] };
  levels: CameraGuideLevel[];
  footnote?: string;
  /** The reload option — last, with the explicit "unsaved details will be lost" warning. */
  lastResort: string;
}

const IN_APP_UA = /; wv\)|FBAN\/|FBAV\/|Instagram/;

/** The OS + browser for the guide, from a user agent + the location gate's platform. Pure. */
export function detectCameraGuideEnv(userAgent: string, platform: LocationPlatform): CameraGuideEnv {
  const ua = userAgent || '';
  const inApp = IN_APP_UA.test(ua);
  if (platform === 'ios-safari' || platform === 'ios-app') {
    // Every iPhone browser is WebKit; Chrome says "CriOS", Firefox "FxiOS", Edge "EdgiOS". A home-screen app is Safari.
    const browser: CameraGuideBrowser =
      platform === 'ios-app' ? 'safari' : /CriOS\//.test(ua) ? 'chrome' : /FxiOS\/|EdgiOS\/|OPiOS\/|GSA\//.test(ua) || inApp ? 'other' : 'safari';
    return { os: 'iphone', browser, installed: platform === 'ios-app', inApp: inApp && platform !== 'ios-app' };
  }
  if (platform === 'android') {
    return { os: 'android', browser: detectAndroidBrowser(ua), installed: false, inApp };
  }
  const browser: CameraGuideBrowser = /Edg\//.test(ua) ? 'other' : /Chrome\/\d/.test(ua) ? 'chrome' : /Safari\//.test(ua) ? 'safari' : 'other';
  return { os: 'computer', browser, installed: false, inApp: false };
}

/** The current page's guide environment (browser only; safe on the server). */
export function currentCameraGuideEnv(): CameraGuideEnv {
  if (typeof navigator === 'undefined') return { os: 'computer', browser: 'other', installed: false, inApp: false };
  const platform = currentLocationPlatform();
  const env = detectCameraGuideEnv(navigator.userAgent, platform);
  if (platform === 'android') {
    try {
      env.installed = typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)')?.matches === true;
    } catch {
      env.installed = false;
    }
  }
  return env;
}

/**
 * The SITE camera permission via the Permissions API → a hint. Feature-detected: Firefox / older Safari throw or
 * lack 'camera' → 'unknown'. Never rejects. 'prompt' is NOT treated like 'granted' (a closed pop-up is the usual cause).
 */
export async function readCameraBlockHint(): Promise<CameraBlockHint> {
  try {
    if (typeof navigator === 'undefined' || !navigator.permissions?.query) return 'unknown';
    const status = await navigator.permissions.query({ name: 'camera' as PermissionName });
    const state = status?.state;
    if (state === 'denied') return 'site';
    if (state === 'granted') return 'device';
    if (state === 'prompt') return 'prompt';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

const RETRY_THEN_ALLOW = 'Then tap Retry camera — if a question pops up, choose Allow.';

/** Steps for a given OS (the rep can switch OS in the guide, so browser falls back to that OS's default). */
function levelsFor(env: CameraGuideEnv): { phone: CameraGuideLevel; site: CameraGuideLevel; footnote?: string } {
  const { os, browser, installed } = env;
  if (os === 'android') {
    const b = browser === 'samsung' ? 'samsung' : browser === 'other' ? 'other' : 'chrome';
    const appName = b === 'chrome' ? 'Chrome' : b === 'samsung' ? 'Samsung Internet' : 'your browser';
    const site =
      b === 'samsung'
        ? [
            'In Samsung Internet, tap ≡ (menu) → Settings → look for “Sites and downloads” or “Site permissions” → Camera.',
            'Find this site and set it to Allow.',
          ]
        : b === 'other'
          ? ['Open your browser’s menu → Settings → look for Site settings (or Site permissions) → Camera.', 'Find this site and set it to Allow.']
          : [
              'Tap the icon at the left of the address bar (the sliders or padlock) → Permissions → Camera → Allow.',
              'Or: Chrome menu ⋮ → Settings → Site settings → Camera → tap this site → Allow.',
            ];
    return {
      phone: {
        level: 'phone',
        heading: `Let the phone allow ${appName} to use the camera`,
        steps: [
          `Open the phone Settings → Apps → ${appName} → Permissions → Camera → choose “Allow only while using the app”.`,
          'Android 12 or newer: pull down from the top of the screen (quick settings) and make sure “Camera access” is on.',
        ],
        likely: false,
      },
      site: { level: 'site', heading: `Let ${appName} allow this website to use the camera`, steps: site, likely: false },
      footnote:
        b === 'chrome' || installed
          ? `If you added the app to your home screen, the same ${appName} settings apply.`
          : undefined,
    };
  }
  if (os === 'iphone') {
    const chrome = browser === 'chrome' && !installed;
    const other = browser === 'other' && !installed;
    const appName = chrome ? 'Chrome' : other ? 'your browser' : 'Safari';
    const phoneSteps = chrome
      ? ['Open the iPhone Settings app → Apps → Chrome (older iPhones: Settings → Chrome).', 'Turn Camera on.']
      : other
        ? ['Open the iPhone Settings app → Apps → your browser.', 'Turn Camera on.']
        : [
            'Open the iPhone Settings app → Apps → Safari (older iPhones: Settings → Safari).',
            'Tap Camera → Allow (or Ask).',
          ];
    // The home-screen app has no address bar ("aA") — its site setting IS Safari's Camera setting.
    const siteSteps = installed
      ? [
          'The home-screen app uses Safari’s settings: Settings app → Apps → Safari → Camera → Allow.',
          'Come back and tap Retry camera — if a question pops up, choose Allow.',
          'Still blocked? Close the app fully (swipe it away) and open it again — anything you haven’t submitted will be lost.',
        ]
      : chrome
        ? [
            'In Chrome, tap the icon at the left of the address bar → look for Permissions → turn Camera on (if it’s listed).',
            RETRY_THEN_ALLOW,
          ]
        : other
          ? ['In your browser, look for the website settings for this page → Camera → Allow.', RETRY_THEN_ALLOW]
          : [
              'In Safari, tap “aA” in the address bar (on newer iPhones it may be the ••• button) → look for Website Settings → Camera → Allow.',
              RETRY_THEN_ALLOW,
            ];
    return {
      phone: { level: 'phone', heading: `Let the iPhone allow ${appName} to use the camera`, steps: phoneSteps, likely: false },
      site: { level: 'site', heading: `Let ${appName} allow this website to use the camera`, steps: siteSteps, likely: false },
    };
  }
  return {
    phone: {
      level: 'phone',
      heading: 'Let the computer allow the browser to use the camera',
      steps: [
        'Windows: Settings → Privacy & security → Camera → turn on camera access and allow your browser.',
        'Mac (Chrome, Edge or Firefox): System Settings → Privacy & Security → Camera → turn on your browser.',
      ],
      likely: false,
    },
    site: {
      level: 'site',
      heading: 'Let the browser allow this website to use the camera',
      steps: [
        'Click the icon at the left of the address bar (a padlock or sliders) → Camera → Allow.',
        'Safari on a Mac: Safari menu → Settings → Websites → Camera → this site → Allow.',
        'Then click Retry camera.',
      ],
      likely: false,
    },
  };
}

/**
 * The guide for an OS/browser and what the permission check found. Both levels are always included.
 * `actionLabel` = the surface's own button that opens the camera ("Tap to open camera", "Scan QR Code", …).
 */
export function cameraGuide(env: CameraGuideEnv, hint: CameraBlockHint, actionLabel = 'Open camera'): CameraGuide {
  const { phone, site, footnote } = levelsFor(env);
  phone.likely = hint === 'device';
  site.likely = hint === 'site';
  const device = env.os === 'iphone' ? 'iPhone' : env.os === 'android' ? 'phone' : 'computer';
  const title =
    hint === 'site'
      ? 'This website is blocked from the camera'
      : hint === 'device'
        ? `Your ${device} may be blocking the browser from the camera`
        : hint === 'prompt'
          ? 'The camera hasn’t been allowed yet'
          : 'Camera is blocked';
  const intro =
    hint === 'site'
      ? 'Your browser has blocked the camera for this website. Allow it (step 2), then tap Retry camera.'
      : hint === 'device'
        ? `This website is allowed, so the ${device} is most likely stopping the browser from using the camera. Check step 1, then tap Retry camera.`
        : hint === 'prompt'
          ? 'Tap Retry camera and choose Allow when asked — the permission pop-up was probably closed. If no question appears, check the two steps below.'
          : 'The camera can be blocked in two places — check both, then tap Retry camera.';
  const preface = env.inApp
    ? {
        heading: `Open this page in ${env.os === 'iphone' ? 'Safari' : 'Chrome'} first`,
        steps: [
          'You’re in an app’s built-in browser (for example WhatsApp, Facebook or Instagram), which often can’t use the camera.',
          `Tap ⋮ or ••• (top corner) → “Open in ${env.os === 'iphone' ? 'Safari' : 'Chrome'}” (or “Open in browser”), sign in if asked, and try again there.`,
        ],
      }
    : undefined;
  const lastResort = `Last resort: reload the page and tap “${actionLabel}” again. Anything you haven’t submitted on this page will be lost.`;
  return { title, intro, preface, levels: [phone, site], footnote, lastResort };
}

export const CAMERA_GUIDE_OS_LABEL: Record<CameraGuideOs, string> = {
  android: 'Android',
  iphone: 'iPhone',
  computer: 'Computer',
};

/** The env to use when the rep switches the guide to another OS (keeps the browser only when it still applies). */
export function envForOs(detected: CameraGuideEnv, os: CameraGuideOs): CameraGuideEnv {
  if (os === detected.os) return detected;
  return { os, browser: os === 'iphone' ? 'safari' : 'chrome', installed: false, inApp: false };
}
