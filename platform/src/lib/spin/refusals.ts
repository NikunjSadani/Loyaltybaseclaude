/** Every refusal and failure → plain words with a next step, and where the outlet goes. */
import { SpinScreenError, type SpinErrorKind } from '@/components/spin';
import { codeOf, SpinApiError, type CampaignState } from './spin-api';

export type SpinAction = 'load' | 'otp' | 'verify' | 'spin' | 'gift' | 'claim';

/** Button on a full-page message. */
export type PageButton = 'retry' | 'sign-in' | 'leave';

export interface Explanation {
  title: string;
  text: string;
  /**
   * stay = say it on the current screen · refresh = say it, and show what the server now has ·
   * page = replaces the screen · login = back to the mobile number
   */
  go: 'stay' | 'refresh' | 'page' | 'login';
  button: PageButton;
}

const say = (go: Explanation['go'], title: string, text: string, button: PageButton = 'retry'): Explanation => ({ go, title, text, button });

const WORDS: Record<string, Explanation> = {
  CAMPAIGN_NOT_FOUND: say('page', 'Campaign Not Found', 'We could not find this campaign. Please check the link you were sent, or ask for it again.'),
  CAMPAIGN_PAUSED: say('page', 'Campaign Paused', 'This campaign is paused for now. Please try again later.'),
  CAMPAIGN_NOT_STARTED: say('page', 'Not Started Yet', 'This campaign has not started yet. Please come back when it opens.'),
  CAMPAIGN_STOPPED: say('page', 'Campaign Closed', 'This campaign has closed. Spinning, choosing a gift and sending details have all ended.'),
  SESSION_ENDED: say('login', 'Please sign in again', 'Your sign-in has ended. Please enter your mobile number again to continue.'),
  SIGNED_OUT: say('page', 'Please Sign In Again', 'Your sign-in has ended. Please sign in again to continue.', 'sign-in'),
  MOBILE_CHANGED: say('page', 'Mobile Number Changed', 'The mobile number of this outlet has changed. Please sign in again with the new number.', 'sign-in'),
  OUTLET_NOT_FOUND: say('page', 'Outlet Not Available', 'This outlet is not available for your mobile number. Please check your outlets again.'),
  OUTLET_FORBIDDEN: say('page', 'Outlet Not Available', 'You can no longer open this outlet. Please check your outlets again.'),
  PARTNER_ONLY: say('page', 'Partners Only', 'Only a partner login can use the wheel.', 'leave'),
  LINK_ONLY: say('page', 'Open the Campaign Link', 'Please open the wheel from the campaign link that was sent to you.', 'leave'),
  WHEEL_OFF: say('page', 'Wheel Not Available', 'Spin the Wheel is not available right now. Please contact support if you expected to see it.', 'leave'),
  SESSION_IDENTITY_CHANGED: say('stay', 'Reload the page', 'This page belongs to a different sign-in. Reload the page to continue.'),

  MOBILE_INVALID: say('stay', 'Invalid phone', 'Please enter a valid 10-digit phone number'),
  NOT_LISTED: say('stay', 'Could not send OTP', "We couldn't find your registration for this number."),
  OTP_NOT_AVAILABLE: say('stay', 'OTP not available', 'The OTP cannot be sent right now. Please contact support.'),
  VISITOR_IP_MISSING: say('stay', 'Sign-in not available', 'Sign-in is not available right now. Please try again later.'),
  OTP_NOT_SENT: say('stay', 'Could not send OTP', "Couldn't send the OTP. Please try again in a moment."),
  OTP_EXPIRED: say('stay', 'Verification failed', 'Invalid OTP'),
  OTP_WRONG: say('stay', 'Verification failed', 'Invalid OTP'),
  TOO_MANY: say('stay', 'Too many requests', 'Too many requests. Please wait a few minutes and try again.'),

  NO_SPINS: say('refresh', 'No Spins Left', 'There are no spins left for this outlet.'),
  NOT_READY: say('stay', 'Wheel not ready', 'The wheel is not ready for this outlet, and no spin was used. Please contact support.'),
  SPINS_REMAIN: say('refresh', 'Spins left', 'Please complete your remaining spins first.'),
  CHOOSE_GIFT_FIRST: say('refresh', 'Choose a gift', 'Please choose your gift first.'),
  GIFT_GONE: say('refresh', 'Gift not available', 'This gift is no longer available. Please choose another one.'),
  NO_WIN: say('refresh', 'No gift to claim', 'There is no gift to claim for this outlet.'),
  CLAIM_CLOSED: say('refresh', 'Claim closed', 'This claim is closed. Please contact support.'),
  ALREADY_SUBMITTED: say('refresh', 'Already submitted', 'Your details have already been submitted.'),
  DETAILS_CHANGED: say('refresh', 'Details changed', 'The details changed after you opened this page. Please check them and submit again.'),
  TERMS_CHANGED: say('stay', 'Terms changed', 'The Terms & Conditions have changed. Please read them and tick the box if you agree.'),
  TERMS_NOT_ACCEPTED: say('stay', 'Please agree first', 'Please agree to the Terms & Conditions first.'),
  DETAILS_MISSING: say('refresh', 'Details missing', 'Some details are still needed. Please fill them in and submit again.'),
  PAN_PHOTO_INVALID: say('stay', 'Photo not accepted', 'The PAN card photo must be a clear JPG, PNG, WEBP or HEIC picture of up to 5 MB. Please choose another photo.'),
  PHOTO_TOO_LARGE: say('stay', 'Photo too large', 'The PAN card photo is too large. Please choose one of up to 5 MB.'),
  UPLOAD_FAILED: say('stay', 'Photo not saved', 'The PAN card photo could not be saved, so nothing was submitted. Please try again.'),

  INVALID: say('stay', 'Please check', 'Something you entered was not accepted. Please check it and try again.'),
  BUSY: say('stay', 'Please try again', 'Many people are using this right now, and nothing was saved. Please try again.'),
  NOT_SAVED: say('stay', 'Please try again', 'This was not saved. Please try again.'),
  NETWORK: say('stay', 'No Connection', 'We could not reach the server. Please check your internet connection and try again.'),
  SERVER: say('stay', 'Something Went Wrong', 'Something went wrong on our side. Please try again in a moment.'),
};

/** The original wheel's words where it had the same situation, and what depends on the action. */
const ORIGINAL: Partial<Record<SpinAction, Record<string, string>>> = {
  verify: {
    NOT_LISTED: "We couldn't find your registration for this campaign.",
    TOO_MANY: 'Too many attempts. Please wait a few minutes and try again.',
    // Rolled back, so the same OTP still works.
    BUSY: 'The service is temporarily unavailable. Please tap Verify OTP again.',
    // The OTP may be used up. Nothing is read again here: the sign-in cookie comes only with a success, so this phone is
    // not signed in, and an older sign-in it may still have could belong to another mobile number.
    MAYBE_SAVED: 'We could not finish signing you in. Please tap Change phone number and send a new OTP.',
  },
  spin: {
    NETWORK: 'The service is temporarily unavailable. Please try again.',
    BUSY: 'The service is temporarily unavailable. Please try again.',
    SERVER: 'Failed to complete the spin. Please try again.',
    NOT_SAVED: 'Failed to complete the spin. Please try again.',
    SESSION_ENDED: 'Your session has expired. Please sign in again.',
    TERMS_CHANGED: 'The Terms & Conditions have changed, and no spin was used. Please read them, tick the box and tap SPIN NOW again.',
    TERMS_NOT_ACCEPTED: 'Please agree to the Terms & Conditions first. No spin was used. Tick the box and tap SPIN NOW again.',
  },
  claim: {
    TERMS_CHANGED:
      'The Terms & Conditions have changed, and nothing was sent. What you entered is still here. Please read them, tick the box and tap Submit Details again.',
    TERMS_NOT_ACCEPTED:
      'Please agree to the Terms & Conditions first. Nothing was sent, and what you entered is still here. Tick the box and tap Submit Details again.',
  },
  gift: {
    NETWORK: 'The service is temporarily unavailable. Please try again.',
    BUSY: 'The service is temporarily unavailable. Please try again.',
    SERVER: 'Failed to claim this prize. Please try again.',
    NOT_SAVED: 'Failed to claim this prize. Please try again.',
  },
};

/** A reply was lost or unclear: the outlet must know that trying again is safe. */
const UNSURE: Partial<Record<SpinAction, string>> = {
  claim: 'We could not confirm that your details were saved. Please tap Submit Details again: they cannot be sent twice.',
};

/** The same for a later refusal that says nothing about what was sent before it. */
export function stillUnsure(err: unknown): string | null {
  const code = codeOf(err);
  if (code === 'BUSY') return UNSURE.claim!;
  if (code === 'TOO_MANY') return 'We could not confirm that your details were saved. Please wait a few minutes, then tap Submit Details again: they cannot be sent twice.';
  return null;
}

/** As named by the API (api/src/spin/core/transitions.ts). */
const MISSING = ['name', 'address', 'PAN number', 'PAN card photo'];

/** Wording that uses the details sent with the refusal. */
function precise(err: unknown, action: SpinAction): string | null {
  const code = codeOf(err);
  const details = err instanceof SpinApiError ? err.details : {};
  const original = ORIGINAL[action]?.[code];
  if (original) return original;
  if (code === 'NETWORK' || code === 'SERVER') return UNSURE[action] ?? null;
  if (code === 'INVALID' && action === 'claim') return 'Some details were not accepted. Please check the name, address, pincode and PAN number.';
  if (code === 'DETAILS_MISSING' && Array.isArray(details.missing)) {
    const missing: unknown[] = details.missing;
    const names = MISSING.filter((m) => missing.includes(m));
    if (names.length) return `Still needed: ${names.join(', ')}. Please add what is missing and submit again.`;
  }
  return null;
}

export function explain(err: unknown, action: SpinAction): Explanation {
  const words = WORDS[codeOf(err)] ?? WORDS.SERVER;
  const text = precise(err, action);
  return text ? { ...words, text } : words;
}

const KINDS: Record<string, SpinErrorKind> = {
  NOT_LISTED: 'not-listed',
  TOO_MANY: 'rate-limited',
  NETWORK: 'network',
  NO_SPINS: 'no-spins',
};

/** What the current screen shows for a failure. */
export function screenError(err: unknown, action: SpinAction): SpinScreenError {
  const code = codeOf(err);
  const signIn = action === 'otp' || action === 'verify';
  const kind =
    action === 'spin' && campaignStateOf(err) ? 'not-active' : signIn && code === 'SERVER' ? 'network' : (KINDS[code] ?? 'other');
  return new SpinScreenError(kind, explain(err, action).text);
}

/** PAUSED, NOT_STARTED or STOPPED when that is why it was refused. */
export function campaignStateOf(err: unknown): Exclude<CampaignState, 'LIVE'> | null {
  const m = /^CAMPAIGN_(PAUSED|NOT_STARTED|STOPPED)$/.exec(codeOf(err));
  return m ? (m[1] as Exclude<CampaignState, 'LIVE'>) : null;
}

export const campaignWords = (state: Exclude<CampaignState, 'LIVE'>): Explanation => WORDS[`CAMPAIGN_${state}`];
