'use client';

/**
 * Spin the Wheel — the wheel half of the landing check (SPIN-WHEEL-MODULE-PLAN §14.6). The request itself, its retries
 * and the strict check on the two scratch values live in lib/scratch-landing.tsx.
 */

import React, { createContext, useContext } from 'react';
import Link from 'next/link';
import { Info } from 'lucide-react';
import { logout } from '@/lib/auth-client';
import { WHEEL_PORTAL_PATH } from '@/app/wheel/wheel-paths';

export { WHEEL_PORTAL_PATH };

export interface WheelLandingFlags {
  spinWheel: boolean;
  spinOnly: boolean;
}

/** Missing or non-boolean = off. An API that does not know the wheel yet must never block the page. Pure. */
export function parseWheelLanding(raw: unknown): WheelLandingFlags {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return { spinWheel: r.spinWheel === true, spinOnly: r.spinOnly === true };
}

/** True inside the scratch portal of a client that also has the wheel: Home then shows a "Spin the Wheel" tile. */
export const WheelTileContext = createContext(false);
export const useWheelTile = () => useContext(WheelTileContext);

/** True while the admin layout renders one of the /admin pages a wheel-only client's admin may open. */
export const WheelOnlyAdminPageContext = createContext(false);
export const useWheelOnlyAdminPage = () => useContext(WheelOnlyAdminPageContext);

/** The way back to the wheel portal on the /admin pages a wheel-only client's admin may open. */
export function BackToWheel() {
  return (
    <div className="mb-4 print:hidden">
      <Link
        href={WHEEL_PORTAL_PATH}
        data-testid="back-to-wheel"
        className="inline-flex items-center gap-1 text-sm font-medium text-[var(--brand-primary)] hover:underline"
      >
        ← Back to Spin the Wheel
      </Link>
    </div>
  );
}

/** Shown while someone is being sent to /wheel (never the page underneath). */
export function WheelRedirecting() {
  return (
    <div className="px-4 py-16 text-center text-sm text-gray-500" role="status" data-testid="wheel-redirecting">
      Opening Spin the Wheel…
    </div>
  );
}

/**
 * For a login that has no other portal to go to (a zonal admin, or a wheel-only client's staff with the wheel off).
 * Sign-out is the only way on, so there is no "home" link that would lead back here.
 */
export function NothingSwitchedOn({ clientName }: { clientName: string }) {
  return (
    <div className="flex items-center justify-center px-4 py-16" data-testid="nothing-switched-on">
      <div role="alert" className="max-w-md w-full bg-white border border-gray-200 rounded-2xl p-6 text-center">
        <Info className="w-6 h-6 text-gray-400 mx-auto mb-3" aria-hidden="true" />
        <h2 className="text-base font-semibold text-gray-900">Nothing is switched on for {clientName}</h2>
        <p className="text-sm text-gray-600 mt-2">
          There is nothing for your login to open right now. Please contact your head office or your Gifsy account manager.
        </p>
        <button
          type="button"
          onClick={() => void logout()}
          className="mt-5 min-h-11 px-4 py-2 text-sm font-medium border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50"
        >
          Sign out
        </button>
      </div>
    </div>
  );
}
