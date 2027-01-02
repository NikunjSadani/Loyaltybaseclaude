'use client';

/**
 * A campaign's own photo form (owner 2026-12-31): edited in the EXISTING VisibilityFormBuilder through its `source`
 * prop — save draft → Publish (a new campaign-form version; reps then capture against it). The form started as a copy
 * of the client's form (`copiedFromTenantVersion`). Ended / archived campaigns: read-only (the server refuses too).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Upload } from 'lucide-react';
import { isIdentityChanged } from '@/lib/page-identity';
import { useGifsySettings } from '@/lib/gifsy-settings';
import { VisibilityFormBuilder, type VisibilityFormBuilderSource } from '@/components/admin/VisibilityFormBuilder';
import {
  visibilityCampaignsApi, type CampaignDto, type CampaignFormResponse, type CampaignWriteFailure,
} from '@/lib/visibility-campaigns';
import { useAdminSession } from '@/lib/admin-session';
import { RefusalNote, formatWhen } from './campaign-ui';

/** The geo-fence warning's way out, by who is editing (only a Gifsy admin can open the Visibility Config tab). */
export function campaignFenceOffHint(role: string | null | undefined): string {
  return role === 'GIFSY_ADMIN'
    ? 'turn the geo-fence off on the Visibility Config tab (Gifsy only)'
    : 'ask Gifsy to turn the geo-fence off for this client';
}

export function CampaignFormPanel({
  campaign, onPublished, onDirtyChange,
}: { campaign: CampaignDto; onPublished: () => void; onDirtyChange?: (dirty: boolean) => void }) {
  const settings = useGifsySettings();
  const geoFenceEnabled = settings.visibilityConfig?.geoFence?.enabled === true;
  // The geo-fence switch lives on the Gifsy-only Visibility Config tab — a client admin cannot reach it.
  const role = useAdminSession().role;
  const geoFenceOffHint = campaignFenceOffHint(role);
  const [form, setForm] = useState<CampaignFormResponse | null>(null);
  const [dirty, setDirty] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishRefusal, setPublishRefusal] = useState<CampaignWriteFailure | null>(null);
  const [published, setPublished] = useState<string | null>(null);
  // Remount the builder after a publish so it reloads the server's draft (the new baseline).
  const [builderKey, setBuilderKey] = useState(0);

  const readOnlyReason =
    campaign.status === 'ENDED'
      ? 'This campaign has ended — its photo form can no longer be changed.'
      : campaign.status === 'ARCHIVED'
        ? 'This campaign is archived — un-archive it first to change its photo form.'
        : null;

  const refreshMeta = useCallback(async () => {
    const r = await visibilityCampaignsApi.getForm(campaign.id);
    if (r.success) setForm(r.data);
  }, [campaign.id]);

  const source = useMemo<VisibilityFormBuilderSource>(() => ({
    async load() {
      const r = await visibilityCampaignsApi.getForm(campaign.id);
      if (!r.success) {
        return { success: false as const, error: isIdentityChanged(r) ? '' : (r.error || "Couldn't load this campaign's photo form.") };
      }
      setForm(r.data);
      return { success: true as const, schema: r.data?.draft?.formSchema ?? r.data?.published?.formSchema ?? null };
    },
    async save(schema) {
      const r = await visibilityCampaignsApi.saveFormDraft(campaign.id, schema);
      if (!r.success) return { success: false as const, error: r.error };
      setForm(r.data);
      return { success: true as const };
    },
    async uploadMedia(file) {
      const r = await visibilityCampaignsApi.uploadSampleImage(file);
      if (!r.success) return { success: false as const, error: r.error };
      return { success: true as const, key: r.data.key };
    },
    geoFenceEnabled,
    geoFenceOffHint,
    saveLabel: 'Save draft',
    savedText: 'Draft saved. Reps still use the published version until you publish.',
    readOnlyReason,
    onDirtyChange: setDirty,
    onSaved: () => { setPublished(null); setPublishRefusal(null); },
  }), [campaign.id, geoFenceEnabled, geoFenceOffHint, readOnlyReason]);

  useEffect(() => { setPublished(null); setPublishRefusal(null); }, [campaign.id]);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  // Leaving the panel drops its unsaved edits with it — tell the caller there is nothing unsaved any more.
  const dirtyCb = useRef(onDirtyChange);
  dirtyCb.current = onDirtyChange;
  useEffect(() => () => { dirtyCb.current?.(false); }, []);

  const publish = async () => {
    if (publishing || dirty || readOnlyReason) return;
    setPublishing(true);
    setPublishRefusal(null);
    setPublished(null);
    const r = await visibilityCampaignsApi.publishForm(campaign.id);
    setPublishing(false);
    if (r.success) {
      setForm(r.data);
      setPublished(`Published as version ${r.data.published?.version ?? '?'}. Reps capture with this version from now on.`);
      setBuilderKey((k) => k + 1);
      onPublished();
    } else if (!isIdentityChanged(r)) {
      setPublishRefusal(r);
    } else {
      void refreshMeta();
    }
  };

  return (
    <div className="space-y-3" data-testid="campaign-form-panel">
      <div className="bg-white border border-gray-200 rounded-xl p-4 flex flex-wrap items-start justify-between gap-3">
        <div className="text-xs text-gray-600 space-y-0.5">
          <p className="text-sm font-semibold text-gray-800">Photo form for this campaign</p>
          <p data-testid="campaign-form-published">
            {form?.published
              ? <>Published: version {form.published.version}{form.published.publishedBy?.name ? ` by ${form.published.publishedBy.name}` : ''} · {formatWhen(form.published.publishedAt)}</>
              : <span className="text-red-600">Not published — reps cannot capture this campaign until it is.</span>}
          </p>
          {form?.copiedFromTenantVersion != null && (
            <p className="text-gray-500">Started as a copy of the client&apos;s photo form (version {form.copiedFromTenantVersion}). Changes here affect only this campaign.</p>
          )}
          {form?.draft && (
            <p className="text-gray-500">Draft last saved{form.draft.savedBy?.name ? ` by ${form.draft.savedBy.name}` : ''} · {formatWhen(form.draft.savedAt)}</p>
          )}
        </div>
        {!readOnlyReason && (
          <div className="flex flex-col items-end gap-1">
            <button type="button" onClick={() => void publish()} disabled={publishing || dirty}
              aria-describedby={dirty ? 'vc-publish-dirty' : undefined}
              className="flex items-center gap-1.5 px-4 py-2 text-sm font-medium bg-[var(--brand-primary)] text-white rounded-lg disabled:opacity-50">
              {publishing ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden /> : <Upload className="w-4 h-4" aria-hidden />}
              {publishing ? 'Publishing…' : 'Publish'}
            </button>
            {dirty && <p id="vc-publish-dirty" className="text-[11px] text-amber-700">Save the draft first — Publish uses the saved draft.</p>}
          </div>
        )}
      </div>
      {publishRefusal && <RefusalNote error={publishRefusal.error} testId="publish-refusal" />}
      {published && <p role="status" className="text-xs text-green-700">{published}</p>}

      <VisibilityFormBuilder key={builderKey} source={source} />
    </div>
  );
}
