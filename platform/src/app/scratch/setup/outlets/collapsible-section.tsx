'use client';

/**
 * One closed-by-default line of the outlet upload page (owner 2026-12-23: thousands of rows made the page hard to
 * navigate). The title — with its count — is ALWAYS visible, so closing a section never hides that rows were not
 * applied. `action` (e.g. Download) sits beside the toggle, not inside it, and works while the section is closed.
 */
import React, { useId, useState } from 'react';
import { ChevronRight } from 'lucide-react';

export type SectionTone = 'danger' | 'warning' | 'plain';

const TONES: Record<SectionTone, { box: string; title: string }> = {
  danger: { box: 'border-red-200 bg-red-50', title: 'text-red-800' },
  warning: { box: 'border-amber-200 bg-amber-50', title: 'text-amber-800' },
  plain: { box: 'border-gray-200 bg-white', title: 'text-gray-900' },
};

export function CollapsibleSection({
  title,
  hint,
  tone = 'plain',
  action,
  testId,
  children,
}: {
  title: React.ReactNode;
  /** Small second line under the title — visible while closed. */
  hint?: React.ReactNode;
  tone?: SectionTone;
  action?: React.ReactNode;
  testId?: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const t = TONES[tone];
  return (
    <section className={`rounded-lg border ${t.box}`} data-testid={testId}>
      <div className="flex items-center gap-2 pr-3">
        <h3 className="min-w-0 flex-1">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen((o) => !o)}
            className="flex min-h-[44px] w-full items-center gap-2 rounded-lg px-3 py-2 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
          >
            <ChevronRight className={`h-4 w-4 shrink-0 text-gray-600 transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden="true" />
            <span className="min-w-0">
              <span className={`block text-sm font-semibold ${t.title}`}>{title}</span>
              {hint && <span className="block text-xs font-normal text-gray-600">{hint}</span>}
            </span>
          </button>
        </h3>
        {action}
      </div>
      <div id={id} hidden={!open} className="rounded-b-lg border-t border-gray-200 bg-white p-3">
        {open && children}
      </div>
    </section>
  );
}

/** A long table in its own scroll box (keyboard-scrollable), so an open section never pushes the page far down. */
export function ScrollBox({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div role="region" aria-label={label} tabIndex={0} className="max-h-96 overflow-auto">
      {children}
    </div>
  );
}
