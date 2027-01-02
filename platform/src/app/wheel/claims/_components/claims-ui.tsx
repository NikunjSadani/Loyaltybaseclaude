'use client';

/** Shared pieces of the claims screens: the campaign's frame, the tax notice, and date and file fields. */
import React, { useEffect, useId, useRef } from 'react';
import Link from 'next/link';
import { cn } from '@/lib/utils';
import { LINK, StateBadge } from '../../results/_components/results-ui';
import { summaryPath } from '../../results/_lib/results-api';
import { FILE_INPUT, Notice } from '../../setup/_components/setup-ui';
import { paths } from '../../setup/_lib/setup-api';
import { claimPaths, type QueueCampaign } from '../_lib/claims-api';

export function ClaimsHeader({ campaignId, tab, campaign }: { campaignId: string; tab: 'Claims' | 'Send many at once'; campaign?: QueueCampaign }) {
  const tabs = [
    ['Claims', claimPaths.queue(campaignId)],
    ['Send many at once', claimPaths.delivery(campaignId)],
  ] as const;
  return (
    <div className="space-y-4">
      <div>
        <Link href="/wheel/claims" className={cn(LINK, 'inline-flex min-h-11 items-center text-sm')}>
          ← All campaigns
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="min-w-0 break-words text-xl font-semibold text-gray-900">{campaign?.name ?? 'Claims'}</h1>
          {campaign && <StateBadge state={campaign.state} closedAt={campaign.closedAt} />}
        </div>
        <div className="flex flex-wrap gap-x-4 text-sm">
          <Link href={summaryPath(campaignId)} className={cn(LINK, 'inline-flex min-h-9 items-center')}>
            See the results
          </Link>
          <Link href={paths.campaign(campaignId)} className={cn(LINK, 'inline-flex min-h-9 items-center')}>
            Campaign setup
          </Link>
        </div>
      </div>
      <nav aria-label="Claims screens" className="flex flex-wrap gap-x-1 border-b border-gray-200">
        {tabs.map(([name, href]) => (
          <Link
            key={name}
            href={href}
            aria-current={name === tab ? 'page' : undefined}
            className={cn('flex min-h-11 items-center border-b-2 px-3 text-sm', name === tab ? 'border-[var(--brand-primary)] font-semibold text-gray-900' : 'border-transparent text-gray-600 hover:text-gray-900')}
          >
            {name}
          </Link>
        ))}
      </nav>
      {campaign && !campaign.taxRecorded && <TaxNotice campaignId={campaignId} />}
    </div>
  );
}

export function TaxNotice({ campaignId }: { campaignId: string }) {
  return (
    <Notice>
      <p className="font-semibold">No gift of this campaign can be sent yet.</p>
      <p>
        The tax decision is not recorded. Claims can already be checked.{' '}
        <Link href={`${paths.campaign(campaignId)}#tax`} className="font-medium underline">
          Record it in the campaign&apos;s setup
        </Link>
      </p>
    </Notice>
  );
}

interface FieldProps {
  label: string;
  error?: string;
  help?: React.ReactNode;
  disabled?: boolean;
}
function Field({ label, error, help, children }: FieldProps & { children: (ids: { id: string; describedBy?: string }) => React.ReactNode }) {
  const id = useId();
  return (
    <div className="min-w-0 space-y-1">
      <label htmlFor={id} className="block text-sm font-medium text-gray-700">
        {label}
      </label>
      {children({ id, describedBy: [error && `${id}-error`, help && `${id}-help`].filter(Boolean).join(' ') || undefined })}
      {error && (
        <p id={`${id}-error`} className="text-xs font-medium text-red-700">
          {error}
        </p>
      )}
      {help && (
        <p id={`${id}-help`} className="text-xs text-gray-600">
          {help}
        </p>
      )}
    </div>
  );
}

/** A calendar day in India, "2027-01-31". */
export function DateField({ value, onChange, min, max, ...p }: FieldProps & { value: string; onChange: (v: string) => void; min?: string; max?: string }) {
  return (
    <Field {...p}>
      {({ id, describedBy }) => (
        <input
          id={id}
          type="date"
          required
          value={value}
          min={min}
          max={max}
          disabled={p.disabled}
          aria-invalid={p.error ? true : undefined}
          aria-describedby={describedBy}
          onChange={(e) => onChange(e.target.value)}
          className={cn('min-h-11 w-full rounded-lg border bg-white px-3 py-2 text-sm text-gray-900', p.error ? 'border-red-400' : 'border-gray-300')}
        />
      )}
    </Field>
  );
}
export const dayError = (day: string, min: string, max: string, minWhat: string): string | false =>
  !/^\d{4}-\d\d-\d\d$/.test(day) ? 'Choose a date.' : day > max ? 'The date cannot be in the future.' : day < min && `The date cannot be before ${minWhat}.`;

/** The browser's own file field. `files` empty = clear what it shows too, for example after saving. */
export function FileField({ files, onChange, accept, multiple, ...p }: FieldProps & { files: File[]; onChange: (files: File[]) => void; accept: string; multiple?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (files.length === 0 && ref.current) ref.current.value = '';
  }, [files.length]);
  return (
    <Field {...p}>
      {({ id, describedBy }) => (
        <input
          ref={ref}
          id={id}
          type="file"
          accept={accept}
          multiple={multiple}
          disabled={p.disabled}
          aria-invalid={p.error ? true : undefined}
          aria-describedby={describedBy}
          onChange={(e) => onChange([...(e.target.files ?? [])])}
          className={FILE_INPUT}
        />
      )}
    </Field>
  );
}
const MAX_BYTES = 5 * 1024 * 1024;
export const fileError = (files: File[], what = 'This file'): string | false => files.some((f) => f.size > MAX_BYTES) && `${what} is larger than 5 MB. Choose a smaller one.`;
