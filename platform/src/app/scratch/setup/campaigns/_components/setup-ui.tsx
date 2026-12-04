'use client';

/**
 * Small shared pieces of the scratch setup pages (WP-W1): loud problem / warning lists and the per-campaign tab bar.
 * Built from components/ui (D24 restyle comes from the /scratch shell's `.scratch-theme`).
 */

import React from 'react';
import Link from 'next/link';
import { AlertTriangle, XCircle } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { BadgeVariant } from '@/components/ui/badge';
import type { ScratchLiveState } from '@/lib/scratch/setup';

/** One badge colour per live state — shared by the campaign list and the detail page so they never disagree. */
export function liveStateBadgeVariant(state: ScratchLiveState): BadgeVariant {
  return state === 'LIVE' ? 'success' : state === 'ENDED' ? 'locked' : 'warning';
}

export function ProblemList({ title, problems }: { title: string; problems: string[] }) {
  if (!problems.length) return null;
  return (
    <div role="alert" className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800">
      <p className="flex items-center gap-2 font-semibold">
        <XCircle className="h-4 w-4 shrink-0" aria-hidden /> {title}
      </p>
      <ul className="mt-2 list-disc space-y-1 pl-6">
        {problems.map((p, i) => (
          <li key={i}>{p}</li>
        ))}
      </ul>
    </div>
  );
}

export function WarningList({ title, warnings }: { title: string; warnings: string[] }) {
  if (!warnings.length) return null;
  return (
    <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
      <p className="flex items-center gap-2 font-semibold">
        <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden /> {title}
      </p>
      <ul className="mt-2 list-disc space-y-1 pl-6">
        {warnings.map((w, i) => (
          <li key={i}>{w}</li>
        ))}
      </ul>
    </div>
  );
}

export function SuccessNote({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <p role="status" className="rounded-lg border border-green-300 bg-green-50 p-3 text-sm text-green-800">
      {text}
    </p>
  );
}

const TABS = [
  { key: 'details', label: 'Details & switch', href: (id: string) => `/scratch/setup/campaigns/${encodeURIComponent(id)}` },
  { key: 'clubs', label: 'Clubs & bands', href: (id: string) => `/scratch/setup/clubs/${encodeURIComponent(id)}` },
  { key: 'templates', label: 'Templates & look', href: (id: string) => `/scratch/setup/templates/${encodeURIComponent(id)}` },
  { key: 'cards', label: 'Cards', href: (id: string) => `/scratch/setup/cards/${encodeURIComponent(id)}` },
  // Keeps the campaign: the outlets page reads ?campaign= and opens on it.
  { key: 'outlets', label: 'Outlets', href: (id: string) => `/scratch/setup/outlets?campaign=${encodeURIComponent(id)}` },
] as const;

export function CampaignTabs({ campaignId, active }: { campaignId: string; active: 'details' | 'clubs' | 'templates' | 'cards' }) {
  return (
    <nav aria-label="Campaign setup" className="flex flex-wrap gap-2 border-b border-gray-200 pb-2">
      <Link href="/scratch/setup/campaigns" className="rounded-md px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-100">
        ← All campaigns
      </Link>
      {TABS.map((t) => (
        <Link
          key={t.key}
          href={t.href(campaignId)}
          aria-current={t.key === active ? 'page' : undefined}
          className={cn(
            'rounded-md px-3 py-1.5 text-sm',
            t.key === active ? 'bg-[var(--brand-primary)] text-white' : 'text-gray-700 hover:bg-gray-100',
          )}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
