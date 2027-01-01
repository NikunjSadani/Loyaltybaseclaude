'use client';

/**
 * The visibility campaign card the rep sees (VISIBILITY-CAMPAIGNS-DESIGN.md "Scope + capture": "outlets grouped by
 * campaign with the instructions/images card"). Shown ONLY on a visibility campaigns tenant — the sales payloads carry
 * a campaign only when the switch is on, so every other tenant (Bajaj) never renders this.
 *
 * `compact` (the list's group header): name + months, instructions folded behind "Show instructions".
 * Full (the capture sheet): name + months, instructions and reference images always shown.
 */
import React, { useId, useState } from 'react';
import { ChevronDown, Flag } from 'lucide-react';
import { campaignImageUrl, type SalesCampaignCard as Campaign } from '@/lib/visibility-campaign-capture';
import { formatCampaignCount, formatCampaignMonthRange } from '@/lib/visibility-campaigns-shared';

export function SalesCampaignCard({
  campaign,
  compact = false,
  outletCount,
  testId,
}: {
  campaign: Campaign;
  compact?: boolean;
  /** The list header: how many of the rep's outlets are in this campaign. */
  outletCount?: number;
  testId?: string;
}) {
  const [open, setOpen] = useState(!compact);
  const panelId = useId();
  const images = Array.isArray(campaign.sampleImages) ? campaign.sampleImages : [];
  const instructions = campaign.instructions?.trim() ? campaign.instructions.trim() : null;
  const hasDetail = !!instructions || images.length > 0;

  return (
    <section
      data-testid={testId ?? `campaign-card-${campaign.id}`}
      aria-label={`Campaign: ${campaign.name}`}
      className="rounded-xl border border-[var(--brand-primary)]/20 bg-[var(--brand-primary)]/5 px-3.5 py-3"
    >
      <div className="flex items-start gap-2">
        <Flag className="h-4 w-4 mt-0.5 shrink-0 text-[var(--brand-primary)]" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-semibold uppercase tracking-widest text-[var(--brand-primary)]">Campaign</p>
          <p className="text-sm font-bold text-gray-900 break-words">{campaign.name}</p>
          <p className="text-[11px] text-gray-500">
            {formatCampaignMonthRange(campaign.startMonth, campaign.endMonth)}
            {typeof outletCount === 'number' ? ` · ${formatCampaignCount(outletCount)} outlet${outletCount === 1 ? '' : 's'}` : ''}
          </p>
        </div>
      </div>

      {compact && hasDetail && (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-controls={panelId}
          className="mt-2 inline-flex items-center gap-1 min-h-[32px] text-[12px] font-semibold text-[var(--brand-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] rounded"
        >
          <ChevronDown className={`h-3.5 w-3.5 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
          {open ? 'Hide instructions' : 'Show instructions'}
        </button>
      )}

      {hasDetail && (
        <div id={panelId} hidden={!open} className="mt-2 space-y-2">
          {instructions && (
            <p data-testid="campaign-instructions" className="text-xs text-gray-700 whitespace-pre-line break-words">
              {instructions}
            </p>
          )}
          {images.length > 0 && (
            <div>
              <p className="text-[11px] font-semibold text-gray-600 mb-1">How it should look</p>
              <ul className="flex flex-wrap gap-2" aria-label="Reference images">
                {images.map((img, i) => (
                  <li key={img.key}>
                    <a
                      href={campaignImageUrl(img)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="block rounded-lg overflow-hidden border border-gray-200 bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]"
                      aria-label={`Open reference image ${i + 1} of ${images.length} for ${campaign.name}`}
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element -- auth-gated same-origin media stream */}
                      <img
                        src={campaignImageUrl(img)}
                        alt={`Reference image ${i + 1} for ${campaign.name}`}
                        loading="lazy"
                        className="h-20 w-20 object-cover"
                      />
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export default SalesCampaignCard;
