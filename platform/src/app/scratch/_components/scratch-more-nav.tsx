'use client';

/**
 * The phone "More" page's menu (audit 2026-12-02). The scratch layout works out the user's menu once and shares it
 * here: `more` = the entries that did not fit on the phone bottom bar (scratch-nav.ts mobileNavSplit), `all` = the
 * whole menu (so /scratch/more opened on a wide screen, or by a role whose menu fits the bar, still lists everything).
 */
import React from 'react';
import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import type { NavItem } from '@/components/layout/nav-bottom';

export interface ScratchMoreNav {
  more: NavItem[];
  all: NavItem[];
}

export const ScratchMoreNavContext = React.createContext<ScratchMoreNav>({ more: [], all: [] });

export function ScratchMoreMenu() {
  const { more, all } = React.useContext(ScratchMoreNavContext);
  const items = more.length ? more : all;
  return (
    <div className="space-y-3">
      <h1 className="text-xl font-semibold text-gray-900">More</h1>
      {items.length === 0 ? (
        <p className="text-sm text-gray-600" role="status">
          Loading your menu…
        </p>
      ) : (
        <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white" aria-label="More screens">
          {items.map(({ href, label, icon: Icon }) => (
            <li key={href}>
              <Link href={href} prefetch={false} className="flex min-h-12 items-center gap-3 px-4 py-3 text-sm text-gray-800 hover:bg-gray-50">
                <Icon className="h-5 w-5 text-gray-500" aria-hidden="true" />
                <span className="flex-1">{label}</span>
                <ChevronRight className="h-4 w-4 text-gray-400" aria-hidden="true" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
