/** Delivery uploads in plain words. */
import { plural } from '../../results/_lib/results-text';
import type { DeliveryUpload, RowStatus, UploadStatus, UploadType } from './claims-api';

export const TYPE_TEXT: Record<UploadType, string> = { DISPATCH: 'Gifts sent', OUTCOME: 'Delivery results' };
export const UPLOAD_STATUS: Record<UploadStatus, string> = {
  PREVIEWED: 'Waiting: not saved yet',
  SAVING: 'Not finished: only some rows are saved',
  CONFIRMED: 'Saved',
  DISCARDED: 'Discarded: nothing saved',
};
export const ROW_TEXT: Record<RowStatus, string> = { READY: 'Ready to save', NOT_FILLED: 'Not filled in', REJECTED: 'Rejected', SAVED: 'Saved', NOT_SAVED: 'Could not be saved' };

export const badRows = (u: Pick<DeliveryUpload, 'counts'>): number => u.counts.REJECTED + u.counts.NOT_SAVED;
/** "3 gifts as sent" */
export const whatText = (type: UploadType, n: number): string => (type === 'DISPATCH' ? `${plural(n, 'gift')} as sent` : plural(n, 'delivery result'));
