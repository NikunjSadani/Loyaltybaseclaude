/**
 * Campaign-service copy that the Phase 1 contract (campaigns.contract.ts) does not carry yet. Pure. Lane B (Phase 2)
 * added these; the integrator may fold them into the contract — until then the FE should show the server's message.
 * Every refusal is explicit (no silent pass-through).
 */
import { formatCampaignMonth, formatCampaignMonthRange } from './campaigns.contract';

/** A GIFSY_ADMIN who has not assumed a client (campaigns always belong to one client). */
export const CAMPAIGN_ASSUME_FIRST_MESSAGE =
  'Open a client first ("Work in client") — visibility campaigns belong to one client. Nothing was changed.';
/** Anyone but a CLIENT_ADMIN of the tenant or an assumed GIFSY_ADMIN. */
export const CAMPAIGN_ROLE_REFUSED_MESSAGE = "Only a Gifsy admin or the client's head office can manage visibility campaigns.";

export function campaignNameTakenMessage(name: string): string {
  return `A campaign named "${name}" already exists for this client. Choose another name.`;
}

/** Campaign create needs the tenant's published photo form (the campaign form starts as a copy of it). */
export const CAMPAIGN_TENANT_FORM_MISSING_MESSAGE =
  'This client has no published visibility photo form yet. A Gifsy admin must publish it first (Admin → Visibility → Form) — every new campaign starts with a copy of it. Nothing was created.';

export const CAMPAIGN_SAMPLE_IMAGE_INVALID_MESSAGE =
  'A reference image is not valid for this client. Upload the image again.';

export const CAMPAIGN_FORM_DRAFT_UNCHANGED_MESSAGE =
  'The draft is the same as the published form — there is nothing new to publish.';

/** Un-archive of a campaign whose start month is already past (its outlets would owe captures for months nobody was asked). */
export function campaignUnarchiveStartPassedMessage(startMonth: string): string {
  return `This campaign was due to start in ${formatCampaignMonth(startMonth)}, which has passed. Create a new campaign instead. Nothing was changed.`;
}
export const CAMPAIGN_NOT_ARCHIVED_MESSAGE = 'This campaign is not archived.';

/** Remove-outlets: some selected outlets are not (any longer) in the campaign. */
export function campaignRemoveNotMembersMessage(n: number): string {
  const what = n === 1 ? '1 of the selected outlets is' : `${n} of the selected outlets are`;
  return `${what} not in this campaign any more. Nothing was changed. Refresh the list and try again.`;
}
/** Remove-outlet outcomes (lead rule 2026-12-31): which of the three things happened to each outlet. */
export type CampaignRemoveOutcome = 'ENDS_AFTER_THIS_MONTH' | 'ENDED_LAST_MONTH' | 'REMOVED';
export const CAMPAIGN_REMOVE_OUTCOME_MESSAGE: Record<CampaignRemoveOutcome, string> = {
  ENDS_AFTER_THIS_MONTH: 'Removed from next month — a photo was already taken this month.',
  ENDED_LAST_MONTH: 'Removed from this month — its photos from earlier months stay in the campaign.',
  REMOVED: 'Removed from the campaign.',
};
export const CAMPAIGN_REMOVE_NONE_SELECTED_MESSAGE = 'Select at least one outlet to remove.';
/** Remove-outlets body with both a selection and "all matching" (or neither) — U3. */
export const CAMPAIGN_REMOVE_BODY_INVALID_MESSAGE =
  'Send either the selected outlets or "all matching outlets" with the number you saw — not both. Nothing was changed.';
/** "Remove all matching": the number the admin confirmed no longer matches (the list changed meanwhile) — U3. */
export function campaignRemoveMatchingChangedMessage(now: number): string {
  const n = now.toLocaleString('en-IN');
  return `The list changed — ${n} outlet${now === 1 ? '' : 's'} now match. Nothing was removed; check the list and try again.`;
}
/** "Remove all matching" over the 10,000 ceiling — U3. */
export function campaignRemoveMatchingTooManyMessage(total: number): string {
  return `${total.toLocaleString('en-IN')} outlets match — at most 10,000 can be removed at once. Narrow the search. Nothing was removed.`;
}
/** S12: a campaign form photo field's sample image that is not one of this client's reference (guide) images. */
export const CAMPAIGN_FORM_SAMPLE_IMAGE_INVALID_MESSAGE =
  'A sample image on this form is not a reference image of this client. Upload the sample image again on the campaign form. Nothing was saved.';

export function campaignAlreadyEndsThisMonthMessage(month: string): string {
  return `This campaign already ends after ${formatCampaignMonth(month)}. Nothing was changed.`;
}
export function campaignOutletsTooManyMatchMessage(total: number): string {
  return `${total} outlets match this filter — at most 10000 can be added at once. Narrow the filter.`;
}

/** Filter preview matched nothing (any live outlet of the client may join a campaign — additive model). */
export const CAMPAIGN_FILTER_NO_MATCH_MESSAGE = "No active outlets of this client match this filter. Nothing to preview.";
export const CAMPAIGN_UPLOAD_EMPTY_MESSAGE = 'The file has no outlet codes under the "Outlet code" column.';
export const CAMPAIGN_UPLOAD_UNREADABLE_MESSAGE = 'This file could not be read. Upload an Excel (.xlsx) file with a column named "Outlet code".';
export const CAMPAIGN_UPLOAD_ROW_NO_CODE_MESSAGE = 'This row has no outlet code.';
export const CAMPAIGN_DUPLICATE_IN_FILE_MESSAGE = 'This outlet code appears more than once in the file — only its first row is used.';
export const CAMPAIGN_UNKNOWN_CODE_MESSAGE = 'No outlet with this code exists for this client.';
export function campaignAlreadyInMessage(fromMonth: string, toMonth: string): string {
  return `This outlet is already in this campaign for ${formatCampaignMonthRange(fromMonth, toMonth)}.`;
}
/** Re-adding an outlet whose earlier membership (with captures) ended before a gap — see the service note. */
export function campaignReAddAfterGapMessage(fromMonth: string, toMonth: string): string {
  return (
    `This outlet was in this campaign for ${formatCampaignMonthRange(fromMonth, toMonth)} and was taken out after it ` +
    'was captured. It can only be put back in the month it was taken out.'
  );
}
