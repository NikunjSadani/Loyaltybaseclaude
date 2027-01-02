/**
 * Types shared by the Spin-the-Wheel screens (docs/plans/SPIN-WHEEL-MODULE-PLAN.md §5).
 * The screens are presentational: data and callbacks come in, nothing is fetched here. Win chances, caps, stock and
 * "this spin could not win" are server-only facts and must never be added to these types.
 */

export type SpinResult = 'win' | 'lose';

export interface SpinHistoryEntry {
  spinNumber: number;
  result: SpinResult;
}

/** What the server decided for one spin. */
export interface SpinOutcome {
  result: SpinResult;
  /** Spins left after this one, as counted by the server. */
  spinsRemaining: number;
  /** 1 = the outlet's first spin. Left out, the history numbers on from the entries it was given. */
  spinNumber?: number;
}

export interface SpinRequest {
  /**
   * Identifies one logical spin. When a spin fails and the outlet taps again, the SAME key is sent, so a spin whose
   * reply was lost is answered with its original result instead of using up another spin.
   */
  requestKey: string;
}

export interface SpinGift {
  id: string;
  name: string;
  /** Image address (absolute, or a path on this site), or an emoji. Empty shows a gift emoji. */
  imageUrl?: string | null;
}

export interface SpinBrandColors {
  primary: string;
  /** Middle stop of the main button gradient. */
  primaryMid: string;
  accent: string;
  /** Text and icons placed on `primary`. */
  onPrimary: string;
  text: string;
  mutedText: string;
  muted: string;
  border: string;
  surface: string;
}

export interface SpinBrand {
  logoUrl?: string | null;
  /** Read out for the logo, e.g. the client's name. */
  logoAlt?: string;
  /** A picture behind every screen, under a wash of the main colour. Not found = the plain colours. */
  backgroundUrl?: string | null;
  /** Any colour left out uses the original wheel's colour. */
  colors?: Partial<SpinBrandColors>;
}

/** Every value is a CSS colour (or gradient where noted). */
export interface SpinTierPalette {
  /** Crown (gold look) or award / trophy (platinum look). */
  icon: 'crown' | 'award';
  /** Wheel page: bottom-right colour of the background. */
  pageEnd: string;
  glowA: string;
  glowB: string;
  /** Colour of the floating sparkles on the wheel page, or null for none. */
  sparkle: string | null;
  badgeFrom: string;
  badgeTo: string;
  badgeText: string;
  badgeBorder: string;
  spinsText: string;
  panelFrom: string;
  panelVia: string;
  panelTo: string;
  panelBorder: string;
  iconFrom: string;
  iconVia: string;
  iconTo: string;
  accentText: string;
  winWord: string;
  pointer: string;
  /** "r,g,b": the glow is animated between opacities, so it cannot be a CSS variable. */
  wheelGlowRgb: string;
  wheelBorder: string;
  prizeFill: string;
  prizeText: string;
  segmentStroke: string;
  /** CSS background (gradient). */
  button: string;
  buttonHover: string;
  buttonText: string;
  /** Gift page. CSS background (gradient). */
  giftPage: string;
  giftGlow: string;
  giftSparkle: string;
  giftHeading: string;
  /** CSS background (gradient). */
  giftIconBackground: string;
  giftIcon: string;
  giftRing: string;
  giftCheck: string;
  giftButtonText: string;
}

export interface SpinTierLook {
  /** Shown in capitals, followed by "Tier". */
  name: string;
  palette: SpinTierPalette;
}

export interface ClaimAddress {
  addressLine1: string;
  addressLine2: string;
  city: string;
  state: string;
  pincode: string;
}

export interface ClaimDetails extends ClaimAddress {
  fullName: string;
  /** Exactly 10 digits, or null when the form was told not to ask for it. */
  phone: string | null;
  /** Null when it was not asked for, or an optional one was left empty. The same goes for the photo. */
  pan: string | null;
  panPhoto: File | null;
}

export type ClaimPrefill = Partial<ClaimAddress & { fullName: string; phone: string; pan: string }>;

export interface DeliverySummary {
  name: string;
  /** Left out, the line is not shown. */
  phone?: string;
  address: string;
}

/**
 * - `no-spins`: shows "No Spins Left"
 * - `not-active`: shows "Event Not Active"
 * - `claim-ready`: goes on to the gift page
 * - `not-listed`, `rate-limited`, `network`: sign-in messages
 * - `page-shown`: the parent has put a full page in the screen's place, which says it all; the screen says nothing
 * - `other`: shows the message as it is
 */
export type SpinErrorKind =
  | 'no-spins'
  | 'not-active'
  | 'claim-ready'
  | 'not-listed'
  | 'rate-limited'
  | 'network'
  | 'page-shown'
  | 'other';

/**
 * How a parent tells a screen why something failed. `message` is shown to the outlet, so it must be plain wording.
 * Any other error type is treated as unexpected and gets a general message, so technical text never reaches the outlet.
 */
export class SpinScreenError extends Error {
  readonly kind: SpinErrorKind;

  constructor(kind: SpinErrorKind, message = '') {
    super(message);
    this.name = 'SpinScreenError';
    this.kind = kind;
  }
}

export function errorKind(err: unknown): SpinErrorKind | null {
  return err instanceof SpinScreenError ? err.kind : null;
}

export function errorText(err: unknown, fallback: string): string {
  return (err instanceof SpinScreenError && err.message) || fallback;
}
