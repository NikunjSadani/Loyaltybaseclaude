'use client';

/**
 * Create / edit a campaign's details: name, start + end month (WHOLE months, end inclusive), rep instructions and up to
 * 3 reference images. Every rule is the server's; its refusal (incl. a 409 overlap — refused whole, the clashing
 * outlets + campaigns named) is shown in its own words. On edit only CHANGED keys are sent (absent = unchanged).
 */

import { useEffect, useRef, useState } from 'react';
import { ImagePlus, Loader2, Save, X } from 'lucide-react';
import { isIdentityChanged } from '@/lib/page-identity';
import { currentIstMonth } from '@/lib/visibility-report';
import { toBrowserPath } from '@/lib/visibility-campaigns-shared';
import {
  visibilityCampaignsApi, type CampaignDto, type CampaignInput, type CampaignWriteFailure,
} from '@/lib/visibility-campaigns';
import { RefusalNote } from './campaign-ui';

const MAX_IMAGES = 3;
const NAME_MAX = 120;
const INSTRUCTIONS_MAX = 2000;

interface Img { key: string; url: string }

export function CampaignEditor({
  campaign, onSaved, onCancel, onDirtyChange,
}: {
  /** Absent = create. */
  campaign?: CampaignDto;
  onSaved: (c: CampaignDto) => void;
  onCancel?: () => void;
  /** Told whether the fields differ from what is saved (or an image upload is in flight); false again on unmount. */
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const isEdit = !!campaign;
  const cur = currentIstMonth();
  const readOnly =
    campaign?.status === 'ENDED'
      ? 'This campaign has ended — it can no longer be changed.'
      : campaign?.status === 'ARCHIVED'
        ? 'This campaign is archived — un-archive it first to change it.'
        : null;
  const startLocked = isEdit && campaign!.status !== 'SCHEDULED';

  const [name, setName] = useState(campaign?.name ?? '');
  const [startMonth, setStartMonth] = useState(campaign?.startMonth ?? cur);
  const [endMonth, setEndMonth] = useState(campaign?.endMonth ?? cur);
  const [instructions, setInstructions] = useState(campaign?.instructions ?? '');
  const [images, setImages] = useState<Img[]>(
    (campaign?.sampleImageKeys ?? []).map((key, i) => ({ key, url: toBrowserPath(campaign!.sampleImageUrls[i] ?? '') })),
  );
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<CampaignWriteFailure | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const disabled = saving || !!readOnly;

  const upload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (fileRef.current) fileRef.current.value = '';
    if (!file || uploading) return;
    setUploading(true);
    setUploadError(null);
    const r = await visibilityCampaignsApi.uploadSampleImage(file);
    setUploading(false);
    if (r.success && r.data?.key) setImages((xs) => [...xs, { key: r.data.key, url: toBrowserPath(r.data.viewUrl) }]);
    else if (!r.success) setUploadError(r.error);
  };

  const buildInput = (): CampaignInput => {
    const trimmedInstr = instructions.trim();
    const keys = images.map((i) => i.key);
    if (!campaign) {
      return { name: name.trim(), startMonth, endMonth, instructions: trimmedInstr || null, sampleImageKeys: keys };
    }
    const out: CampaignInput = {};
    if (name.trim() !== campaign.name) out.name = name.trim();
    if (!startLocked && startMonth !== campaign.startMonth) out.startMonth = startMonth;
    if (endMonth !== campaign.endMonth) out.endMonth = endMonth;
    if ((trimmedInstr || null) !== (campaign.instructions ?? null)) out.instructions = trimmedInstr || null;
    if (keys.join('|') !== campaign.sampleImageKeys.join('|')) out.sampleImageKeys = keys;
    return out;
  };

  // Unsaved edits: an edit → any changed key; a new campaign → anything typed / picked beyond the defaults.
  const dirty = !readOnly && (uploading || (campaign
    ? Object.keys(buildInput()).length > 0
    : !!name.trim() || !!instructions.trim() || images.length > 0 || startMonth !== cur || endMonth !== cur));
  const dirtyRef = useRef(onDirtyChange);
  dirtyRef.current = onDirtyChange;
  useEffect(() => { dirtyRef.current?.(dirty); }, [dirty]);
  useEffect(() => () => { dirtyRef.current?.(false); }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (disabled) return;
    setRefusal(null);
    setSaved(null);
    const input = buildInput();
    if (isEdit && Object.keys(input).length === 0) { setSaved('Nothing changed.'); return; }
    setSaving(true);
    const r = campaign ? await visibilityCampaignsApi.update(campaign.id, input) : await visibilityCampaignsApi.create(input);
    setSaving(false);
    if (r.success) {
      // The caller shows "saved" (an edit re-keys this form with the server's values).
      onSaved(r.data.campaign);
    } else if (!isIdentityChanged(r)) {
      setRefusal(r);
    }
  };

  return (
    <form onSubmit={submit} className="bg-white border border-gray-200 rounded-xl p-4 space-y-4" data-testid="campaign-editor" noValidate>
      {readOnly && (
        <p role="status" className="text-xs text-gray-600 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">{readOnly}</p>
      )}
      <div>
        <label htmlFor="vc-name" className="block text-xs font-medium text-gray-700 mb-1">Campaign name</label>
        <input id="vc-name" type="text" value={name} onChange={(e) => setName(e.target.value)} disabled={disabled}
          maxLength={NAME_MAX + 20}
          className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm disabled:bg-gray-50" />
        <p className="text-[10px] text-gray-400 mt-0.5">{name.trim().length} / {NAME_MAX}</p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label htmlFor="vc-start" className="block text-xs font-medium text-gray-700 mb-1">Start month</label>
          <input id="vc-start" type="month" value={startMonth} min={startLocked ? undefined : cur}
            onChange={(e) => setStartMonth(e.target.value)} disabled={disabled || startLocked}
            aria-describedby={startLocked ? 'vc-start-locked' : undefined}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm disabled:bg-gray-50" />
          {startLocked && !readOnly && (
            <p id="vc-start-locked" className="text-[10px] text-gray-500 mt-0.5">This campaign has started — its start month can no longer change.</p>
          )}
        </div>
        <div>
          <label htmlFor="vc-end" className="block text-xs font-medium text-gray-700 mb-1">End month (included)</label>
          <input id="vc-end" type="month" value={endMonth} min={startMonth > cur ? startMonth : cur}
            onChange={(e) => setEndMonth(e.target.value)} disabled={disabled}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm disabled:bg-gray-50" />
        </div>
      </div>
      <p className="text-[11px] text-gray-500 -mt-2">
        Campaigns run in whole months. Reps capture each campaign outlet once a month from the start month to the end month.
      </p>

      <div>
        <label htmlFor="vc-instr" className="block text-xs font-medium text-gray-700 mb-1">Instructions for reps (optional)</label>
        <textarea id="vc-instr" value={instructions} onChange={(e) => setInstructions(e.target.value)} disabled={disabled}
          rows={4} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm disabled:bg-gray-50" />
        <p className="text-[10px] text-gray-400 mt-0.5">{instructions.trim().length} / {INSTRUCTIONS_MAX}</p>
      </div>

      <div>
        <p className="text-xs font-medium text-gray-700 mb-1">Reference images (optional, up to {MAX_IMAGES})</p>
        <div className="flex flex-wrap items-center gap-2">
          {images.map((img, i) => (
            <div key={img.key} className="relative">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={img.url} alt={`Reference image ${i + 1}`} className="w-20 h-20 object-cover rounded-lg border border-gray-200 bg-gray-50" />
              {!disabled && (
                <button type="button" onClick={() => setImages((xs) => xs.filter((x) => x.key !== img.key))}
                  aria-label={`Remove reference image ${i + 1}`}
                  className="absolute -top-1.5 -right-1.5 bg-white border border-gray-300 rounded-full p-0.5 text-red-500">
                  <X className="w-3 h-3" aria-hidden />
                </button>
              )}
            </div>
          ))}
          {images.length < MAX_IMAGES && !disabled && (
            <label className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border border-dashed border-gray-300 rounded-lg text-gray-600 hover:border-[var(--brand-primary)] cursor-pointer">
              {uploading ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden /> : <ImagePlus className="w-3.5 h-3.5" aria-hidden />}
              {uploading ? 'Uploading…' : 'Add image'}
              <input ref={fileRef} type="file" accept="image/*" className="sr-only" onChange={upload} disabled={uploading}
                aria-label="Upload reference image" />
            </label>
          )}
        </div>
        {uploadError && <p role="alert" className="text-[11px] text-red-600 mt-1">{uploadError}</p>}
      </div>

      {refusal && <RefusalNote error={refusal.error} clashes={refusal.clashes} totalClashes={refusal.totalClashes} />}
      {saved && <p role="status" className="text-xs text-green-700">{saved}</p>}

      {!readOnly && (
        <div className="flex justify-end gap-2">
          {onCancel && (
            <button type="button" onClick={onCancel} disabled={saving}
              className="px-4 py-2 text-sm border border-gray-300 rounded-lg text-gray-700 disabled:opacity-50">Cancel</button>
          )}
          <button type="submit" disabled={saving || uploading}
            className="flex items-center gap-2 px-5 py-2 text-sm font-medium bg-[var(--brand-primary)] text-white rounded-lg hover:bg-[var(--brand-primary-dark)] disabled:opacity-60">
            {saving ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden /> : <Save className="w-4 h-4" aria-hidden />}
            {saving ? 'Saving…' : isEdit ? 'Save changes' : 'Create campaign'}
          </button>
        </div>
      )}
    </form>
  );
}
