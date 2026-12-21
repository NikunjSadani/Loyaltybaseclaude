'use client';

import React, { useState, useMemo, useEffect } from 'react';
import { Trophy, Medal, TrendingUp, TrendingDown, Minus, Users } from 'lucide-react';
import { Spinner } from '@/components/ui/spinner';
import { SALES_TARGET_POPULATION } from '@/lib/sales-team';

/* ─── Types ──────────────────────────────────────────────────────────────────── */

interface SalesEntry {
  userId:         string;   // opaque stable key for the list (not displayed)
  name:           string;
  /** Direct manager's name (owner 2026-12-16); '' = none / vacant → the line is hidden. */
  reportsTo?:     string;
  /** null = nothing to score — `status` NO_TARGET ("—") / NO_DATA ("No sales yet"); ranked last (round-7 #3). */
  achievementPct: number | null;
  status?: 'OK' | 'NO_TARGET' | 'NO_DATA';
  /** Caller's row: exact % gap to the rep above (ceil 0.1); null = tied / top. */
  gapToNextPct?: number | null;
  activeOutlets:  number;
  change:         number;   // rank vs last month (+ve = moved up)
  isMe?:          boolean;
}

interface LeaderboardTab {
  id:   string;
  name: string;
}

/* (leaderboard data loaded from /api/sales/leaderboard — tabs = caller's reporting chain) */

/* ─── Helpers ────────────────────────────────────────────────────────────────── */

function RankMedal({ rank }: { rank: number }) {
  if (rank === 1) return <Trophy className="h-4 w-4 text-yellow-500" />;
  if (rank === 2) return <Medal  className="h-4 w-4 text-gray-400"   />;
  if (rank === 3) return <Medal  className="h-4 w-4 text-amber-600"  />;
  return <span className="text-sm font-bold tabular-nums text-gray-500 w-4 text-center inline-block">{rank}</span>;
}

function ChangeChip({ change }: { change: number }) {
  if (change === 0) return <Minus className="h-3 w-3 text-gray-400" />;
  if (change > 0)   return (
    <span className="flex items-center gap-0.5 text-emerald-600 text-[11px] font-bold tabular-nums">
      <TrendingUp className="h-3 w-3" />+{change}
    </span>
  );
  return (
    <span className="flex items-center gap-0.5 text-red-500 text-[11px] font-bold tabular-nums">
      <TrendingDown className="h-3 w-3" />{change}
    </span>
  );
}

function pctColor(p: number) {
  return p >= 100 ? 'text-emerald-600' : p >= 85 ? 'text-amber-600' : 'text-red-500';
}
function pctBg(p: number) {
  return p >= 100 ? 'bg-emerald-50 text-emerald-700' : p >= 85 ? 'bg-amber-50 text-amber-700' : 'bg-red-50 text-red-500';
}

/* ─── Page ───────────────────────────────────────────────────────────────────── */

/** A rep's % — "—" with no target, "No sales yet" with targets but no data (round-7 #3); never a stated 0%. */
function pctText(e: { achievementPct: number | null; status?: string }): string {
  if (e.achievementPct !== null) return `${e.achievementPct}%`;
  return e.status === 'NO_DATA' ? 'No sales yet' : '—';
}

/** "Reports to: <direct manager>" — null when there is no manager or the position is vacant (never a placeholder). */
function reportsToText(e: { reportsTo?: string }): string | null {
  const n = e.reportsTo?.trim();
  // Mirrors the API's isVacantDisplayName (belt-and-braces): "(vacant) CODE", "Vacant", "VACANT - North" → hidden.
  if (!n || /^\(?\s*vacant\s*\)?(?:$|[\s\-–—:(/,.])/i.test(n)) return null;
  return `Reports to: ${n}`;
}

export default function SalesLeaderboardPage() {
  // `scope` is the tab id to request. null = first load → fetch with no scope param,
  // and the server resolves the default tab (the immediate manager).
  const [scope,         setScope]         = useState<string | null>(null);
  const [tabs,          setTabs]          = useState<LeaderboardTab[]>([]);
  const [selectedTabId, setSelectedTabId] = useState<string>('');
  const [entries,       setEntries]       = useState<SalesEntry[]>([]);
  const [loading,       setLoading]       = useState(false);

  useEffect(() => {
    // `cancelled` guards against an out-of-order response: a fast A→B tab switch fires two fetches;
    // if A resolves after B, A's stale body must NOT overwrite B's board (the cleanup flips it).
    let cancelled = false;
    setLoading(true);
    const qs = scope ? `?scope=${encodeURIComponent(scope)}` : '';
    fetch(`/api/sales/leaderboard${qs}`)
      .then((r) => r.json())
      .then((body) => {
        if (cancelled) return;
        if (body.success) {
          const data = body.data ?? {};
          setTabs(data.tabs ?? []);
          setSelectedTabId(data.selectedTabId ?? '');
          setEntries(data.entries ?? []);
        }
      })
      .catch(() => {})
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [scope]);

  // Clicking a tab: mark it active immediately and refetch its cohort.
  const selectTab = (tabId: string) => {
    setSelectedTabId(tabId);
    setScope(tabId);
  };

  const selectedTab = tabs.find((t) => t.id === selectedTabId);
  const scopeName   = selectedTab?.name ?? '';

  const ranked = useMemo(
    () => entries.map((e, i) => ({ ...e, rank: i + 1 })),
    [entries],
  );

  const myEntry   = ranked.find((e) => e.isMe);
  const nextEntry = myEntry && myEntry.rank > 1 ? ranked[myEntry.rank - 2] : null;
  // The API's EXACT gap (ceil to 0.1, so gaining it really reaches #N) — never a difference of floored %s,
  // which read "+0%" / hid real gaps (round-4 #7). Older payload without the field → the old difference.
  const ptsGap    = nextEntry
    ? (myEntry!.gapToNextPct !== undefined
      ? myEntry!.gapToNextPct
      : nextEntry.achievementPct !== null && myEntry!.achievementPct !== null ? nextEntry.achievementPct - myEntry!.achievementPct : null)
    : null;

  return (
    <div className="space-y-4 fade-in">

      {/* Header */}
      <div>
        <h1 className="text-2xl font-black text-gray-900 tracking-tight">Leaderboard</h1>
        <p className="text-xs font-medium text-gray-500 mt-0.5">
          {scopeName} peers · {myEntry?.name ?? ''}
          {loading && <span className="ml-2 text-gray-300">loading…</span>}
        </p>
        {/* Owner 2026-12-15: ranks count the SAME outlets as every other sales target view. */}
        <p className="text-[11px] text-gray-400 mt-0.5" data-testid="leaderboard-population">Ranked on {SALES_TARGET_POPULATION}</p>
      </div>

      {/* ── Scope filter pills (dynamic: caller's reporting chain, 1–3 tabs) ── */}
      {tabs.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {tabs.map((t) => (
            <button
              key={t.id}
              onClick={() => selectTab(t.id)}
              className={`flex-1 min-w-[6rem] py-2 px-2 rounded-xl text-xs font-semibold border transition-all truncate ${
                selectedTabId === t.id
                  ? 'bg-[#1A1A2E] text-white border-[#1A1A2E]'
                  : 'bg-white text-gray-500 border-gray-200 hover:border-gray-300'
              }`}
            >
              {t.name}
            </button>
          ))}
        </div>
      )}

      {/* My rank hero */}
      {myEntry ? (
        <div className="rounded-2xl p-4 text-white flex items-center gap-4"
          style={{ background: 'linear-gradient(135deg, #1A1A2E 0%, #16213E 60%, #0f3460 100%)' }}>
          <div className="w-14 h-14 bg-white/10 rounded-xl flex flex-col items-center justify-center flex-shrink-0">
            <Trophy className="h-5 w-5 text-amber-300" />
            <p className="text-2xl font-black leading-none mt-0.5 tabular-nums">#{myEntry.rank}</p>
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-base font-bold leading-tight break-words line-clamp-2">{myEntry?.name ?? ''}</p>
            {reportsToText(myEntry) && <p className="text-xs text-white/50 break-words line-clamp-2" data-testid="lb-hero-reports-to">{reportsToText(myEntry)}</p>}
            <div className="flex items-center gap-2 mt-1.5">
              <ChangeChip change={myEntry.change} />
              <span className="text-[11px] text-white/40">vs last month</span>
            </div>
            {ptsGap !== null && ptsGap > 0 && (
              <p className="text-xs text-amber-300 font-semibold mt-1 tabular-nums">
                +{ptsGap.toLocaleString('en-IN', { maximumFractionDigits: 1 })}% to reach #{myEntry.rank - 1}
              </p>
            )}
          </div>
          {/* Staging 2026-12-21 (375 px): a null value ("No sales yet") rendered at text-3xl ate the row and
              squeezed the name box to ~20 px ("Vas.."). Non-numeric values render small + capped width so the
              name / Reports-to keep their space whatever the value text is. */}
          <div className="text-right flex-shrink-0 max-w-[6.5rem]" data-testid="lb-hero-value">
            <p className={myEntry.achievementPct === null
              ? 'text-sm font-bold leading-tight text-white/60 break-words'
              : `text-3xl font-black tabular-nums ${myEntry.achievementPct >= 100 ? 'text-emerald-300' : 'text-white'}`}>
              {pctText(myEntry)}
            </p>
            <p className="text-[11px] text-white/40">achievement</p>
          </div>
        </div>
      ) : (
        <div className="rounded-2xl p-4 text-white"
          style={{ background: 'linear-gradient(135deg, #1A1A2E 0%, #0f3460 100%)' }}>
          <div className="flex items-center gap-3">
            <Users className="h-6 w-6 text-white/40" />
            <div>
              <p className="text-sm font-bold">National Overview</p>
              <p className="text-xs text-white/50">National overview · {scopeName} peers</p>
            </div>
          </div>
        </div>
      )}

      {/* Top 3 podium */}
      {ranked.length >= 3 && (
        <div className="grid grid-cols-3 gap-2">
          {ranked.slice(0, 3).map((entry) => (
            <div key={entry.rank}
              className={`min-w-0 bg-white rounded-xl border px-2 py-3 text-center ${
                entry.rank === 1 ? 'border-yellow-200 bg-yellow-50/40' : 'border-gray-100'
              } ${entry.isMe ? 'ring-2 ring-[var(--brand-primary)]/30' : ''}`}
            >
              <div className="flex justify-center mb-1"><RankMedal rank={entry.rank} /></div>
              {/* Owner 2026-12-16 (375 px): the full name WRAPS (≤2 lines, break-words) — never a one-line
                  ellipsis that cut short names to "V..". Territory likewise wraps, and is omitted when blank. */}
              <p data-testid={`lb-podium-name-${entry.userId}`}
                className={`text-[11px] font-bold leading-tight break-words line-clamp-2 ${entry.isMe ? 'text-[var(--brand-primary)]' : 'text-gray-800'}`}
                title={entry.name}>
                {entry.name}
              </p>
              {reportsToText(entry) && (
                <p className="text-[10px] leading-tight text-gray-400 break-words line-clamp-2 mt-0.5" title={reportsToText(entry)!}
                  data-testid={`lb-podium-reports-to-${entry.userId}`}>{reportsToText(entry)}</p>
              )}
              <p className={`font-black tabular-nums mt-1 leading-tight ${entry.achievementPct === null ? 'text-[11px] text-gray-400' : `text-sm ${pctColor(entry.achievementPct)}`}`}>
                {pctText(entry)}
              </p>
            </div>
          ))}
        </div>
      )}

      {/* Full rankings */}
      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
        {/* Table header */}
        <div className="px-4 py-2.5 border-b border-gray-100 flex items-center justify-between bg-gray-50/60">
          {/* "· Reports to" only when at least one row shows a manager line (audit 2026-12-16) — never a dead heading. */}
          <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-400" data-testid="lb-table-name-header">
            {ranked.some((e) => reportsToText(e) !== null) ? 'Name · Reports to' : 'Name'}
          </p>
          <div className="flex items-center gap-6 text-[11px] font-semibold uppercase tracking-wide text-gray-400">
            <span className="hidden sm:block">Outlets</span>
            <span>Achiev.</span>
            <span title="Rank change vs last month">Δ Last Mo.</span>
          </div>
        </div>

        <div className="divide-y divide-gray-50">
          {loading && ranked.length === 0 && (
            <div className="flex items-center justify-center py-12"><Spinner size="lg" /></div>
          )}
          {!loading && ranked.length === 0 && (
            <p className="text-sm text-gray-400 text-center py-8">No leaderboard data available</p>
          )}
          {ranked.map((entry) => (
            <div key={entry.userId}
              className={`flex items-center gap-3 px-4 py-3 ${
                entry.isMe ? 'bg-emerald-50/60 border-l-2 border-l-[var(--brand-primary)]' : 'hover:bg-gray-50'
              }`}
            >
              {/* Rank */}
              <div className="w-5 flex items-center justify-center flex-shrink-0">
                <RankMedal rank={entry.rank} />
              </div>

              {/* Name + direct manager */}
              <div className="flex-1 min-w-0">
                <p data-testid={`lb-name-${entry.userId}`} className={`text-sm font-semibold leading-tight break-words ${entry.isMe ? 'text-[var(--brand-primary)]' : 'text-gray-900'}`}>
                  {entry.name}
                  {entry.isMe && (
                    <span className="ml-1.5 inline-block whitespace-nowrap text-[10px] font-semibold text-emerald-600 bg-emerald-100 rounded-full px-1.5 py-0.5">You</span>
                  )}
                </p>
                {reportsToText(entry) && (
                  <p className="text-[11px] text-gray-400 leading-tight break-words line-clamp-2 mt-0.5" data-testid={`lb-reports-to-${entry.userId}`}>
                    {reportsToText(entry)}
                  </p>
                )}
              </div>

              {/* Metrics */}
              <div className="flex items-center gap-4 flex-shrink-0">
                <div className="text-right hidden sm:block">
                  <p className="text-xs font-semibold tabular-nums text-gray-700">{entry.activeOutlets.toLocaleString('en-IN')}</p>
                  <p className="text-[10px] text-gray-400">outlets</p>
                </div>
                <div className="text-right">
                  <span className={`text-xs font-bold tabular-nums px-2 py-0.5 rounded-full ${entry.achievementPct === null ? 'bg-gray-100 text-gray-500' : pctBg(entry.achievementPct)}`} data-testid={`lb-pct-${entry.userId}`}>
                    {pctText(entry)}
                  </span>
                </div>
                <div className="w-10 flex justify-center">
                  <ChangeChip change={entry.change} />
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Legend */}
      <div className="flex items-center gap-4 justify-center">
        <div className="flex items-center gap-1.5 text-[11px] text-gray-400">
          <span className="w-2 h-2 rounded-full bg-emerald-500 inline-block" />≥100% target
        </div>
        <div className="flex items-center gap-1.5 text-[11px] text-gray-400">
          <span className="w-2 h-2 rounded-full bg-amber-400 inline-block" />≥85%
        </div>
        <div className="flex items-center gap-1.5 text-[11px] text-gray-400">
          <span className="w-2 h-2 rounded-full bg-red-400 inline-block" />&lt;85%
        </div>
      </div>

      <p className="text-[11px] text-gray-400 text-center pb-2">
        Ranked by sales target achievement · Δ rank = change vs last month · Resets 1 Jun
      </p>
    </div>
  );
}
