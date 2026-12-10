'use client';
/**
 * Summary — rates, per-person / per-zone tables and two charts (owner decision 2026-12-09). COUNTS ONLY, never money.
 * Data: `insights` on GET /api/scratch/campaigns/:id/dashboard (api summary-insights.ts). Scope and every hidden part
 * come from the server: a rep gets no people table, SALES get no zone table, and a login the tier (club) is hidden from
 * gets `clubs: null` — the club chart is then not drawn at all.
 *
 * Zone table: ONLY the zone recorded on each redemption (as the Zones list) — Redeemed, Scratched, Scratched %.
 * Per-person figures are the Allocate screen's Card Distribution Overview figures (Cards received = its "Allocated",
 * Redeemed = its "Redeemed"), so the two screens always agree.
 * Charts: each is a <figure> with a plain-words caption, the drawing hidden from screen readers, and the same numbers
 * in a "Show as a table" fallback. Empty states say so in words.
 */
import React, { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { pctLabel, rateLabel, type ScratchInsights, type ScratchRate, type ScratchRateFigures } from '@/lib/scratch/reports';

const inr = (n: number) => n.toLocaleString('en-IN');

/** A redeemed rate above 100 % is real (people moved between teams after receiving cards) — shown, but marked. */
export const OVER_100_NOTE = 'Over 100% means people moved between teams after receiving cards.';
const over100 = (r: Pick<ScratchRate, 'pct'> | undefined) => r?.pct != null && r.pct > 100;

/** The rate, plus "⚠" with a spoken + hover explanation when it is over 100 %. */
function RateText({ rate, text }: { rate: Pick<ScratchRate, 'pct'>; text: string }) {
  if (!over100(rate)) return <>{text}</>;
  return (
    <span title={OVER_100_NOTE} className="text-amber-800" data-testid="over-100">
      {text} <span aria-hidden="true">⚠</span>
      <span className="sr-only"> ({OVER_100_NOTE})</span>
    </span>
  );
}
const COLORS = { allocated: '#94a3b8', redeemed: '#2563eb', scratched: '#16a34a' } as const;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-12-09" → "9 Dec" (the day is already an IST calendar day — no time-zone shift here). */
export function shortDay(day: string): string {
  const [, m, d] = day.split('-').map(Number);
  return `${d} ${MONTHS[(m ?? 1) - 1] ?? ''}`.trim();
}

/**
 * `zoneName` — set for the zonal admin (ZTMSE): the table is its ZNM's direct reports + "<ZNM> — own cards" + "You —
 * own cards" (the server builds the rows; this only words the heading).
 */
export function SummaryInsights({ insights, zoneName }: { insights: ScratchInsights; zoneName?: string | null }) {
  return (
    <div className="space-y-5" data-testid="summary-insights">
      <RatesCard insights={insights} />
      {insights.people && (
        <RateTable
          testId="people-rates"
          title={zoneName ? `Your zone — reporting to ${zoneName}` : insights.people.level === 'DIRECT' ? 'Your direct reports' : 'By person'}
          description={
            zoneName
              ? `One row per person reporting to ${zoneName}, with everyone below them added in, then the cards ${zoneName} and you kept yourselves. Same figures as Allocated and Redeemed on the Allocate screen.`
              : insights.people.level === 'DIRECT'
              ? 'One row per person reporting to you, with everyone below them added in. Same figures as Allocated and Redeemed on the Allocate screen. A removed manager is replaced by the people below them; any cards they kept or redeemed themselves show on an “own cards only” row.'
              : 'One row per person at the top of the sales team, with everyone below them added in. Same figures as Allocated and Redeemed on the Allocate screen. A removed manager is replaced by the people below them; any cards they kept or redeemed themselves show on an “own cards only” row.'
          }
          firstColumn="Person"
          empty={insights.people.level === 'DIRECT' ? 'No one below you yet.' : 'No one in the sales team yet.'}
          rows={insights.people.rows.map((r) => ({
            key: r.self ? 'you-own' : r.ownOnly ? `${r.salesUserId}-own` : r.salesUserId,
            label: r.self ? 'You — own cards' : r.zoneHead ? `${r.name} — own cards` : r.name,
            // Own-card rows stay at the end whatever the sort (they complete the totals, they are not people to rank).
            pinned: r.ownOnly === true || r.self === true,
            sub: [r.employeeCode, r.levelName ?? r.levelCode].filter(Boolean).join(' · '),
            // A live zonal admin's row is own-cards-only too (the cards it gave are in its ZNM's row) — never "(removed)".
            tag: r.self || r.zoneHead ? null : r.ownOnly ? (r.removed ? '(removed) — own cards only' : 'own cards only') : r.removed ? '(removed)' : r.inactive ? '(inactive)' : null,
            f: r,
          }))}
        />
      )}
      {insights.zones && (
        <RateTable
          testId="zone-rates"
          title="By zone"
          description={`Cards redeemed and scratched under each ${insights.zones.zoneLevelLabel}. A card belongs to a zone only once it is redeemed.`}
          firstColumn="Zone"
          empty="No redemptions in any zone yet."
          columns={ZONE_COLUMNS}
          note="Zones are counted from the zone recorded when each redemption was made — the same as the Zones list."
          // "No zone" stays last whatever the sort.
          rows={insights.zones.rows.map((r) => ({ key: r.zoneKey, label: r.zoneLabel, sub: '', tag: null, f: r, pinned: r.zoneKey === 'UNZONED' }))}
        />
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        <DailyChart daily={insights.daily} allTimeCards={insights.scope.redeemed} />
        {insights.clubs && <ClubsChart clubs={insights.clubs} />}
      </div>
    </div>
  );
}

// ── Rates ─────────────────────────────────────────────────────────────────────────────────────────

function RatesCard({ insights }: { insights: ScratchInsights }) {
  const s = insights.scope;
  const base =
    insights.basis === 'BRAND'
      ? 'cards allocated out of the campaign pool'
      : insights.basis === 'TEAM'
        ? 'cards that reached you and your team'
        : 'cards you received';
  return (
    <Card>
      <CardHeader>
        <CardTitle>Rates</CardTitle>
        <CardDescription>
          Redeemed rate = cards redeemed ÷ {base}. Scratched rate = cards scratched ÷ cards redeemed.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="grid gap-3 sm:grid-cols-2" data-testid="scope-rates">
          <div className="min-w-0 rounded-lg border border-gray-200 p-3">
            <dt className="text-xs font-medium uppercase text-gray-500">Redeemed rate</dt>
            <dd className="mt-1 text-lg font-semibold text-gray-900" data-testid="redeemed-rate">
              <RateText rate={s.redeemedRate} text={rateLabel(s.redeemedRate)} />
            </dd>
          </div>
          <div className="min-w-0 rounded-lg border border-gray-200 p-3">
            <dt className="text-xs font-medium uppercase text-gray-500">Scratched rate</dt>
            <dd className="mt-1 text-lg font-semibold text-gray-900" data-testid="scratched-rate">
              <RateText rate={s.scratchedRate} text={rateLabel(s.scratchedRate)} />
            </dd>
          </div>
        </dl>
      </CardContent>
    </Card>
  );
}

// ── Sortable rate table (people / zones) ──────────────────────────────────────────────────────────

type SortKey = 'label' | 'received' | 'redeemed' | 'redeemedPct' | 'scratched' | 'scratchedPct';
/** A zone row has no received / redeemed rate — only what is redeemed carries a zone. */
type RowFigures = Pick<ScratchRateFigures, 'redeemed' | 'scratched' | 'scratchedRate'> & Partial<Pick<ScratchRateFigures, 'received' | 'redeemedRate'>>;
interface TableRow {
  /** Kept at the end, in server order, whatever the chosen sort (own-card rows, "No zone"). */
  pinned?: boolean;
  key: string;
  label: string;
  sub: string;
  tag: string | null;
  f: RowFigures;
}
type NumKey = Exclude<SortKey, 'label'>;

const COLUMN_LABEL: Record<NumKey, string> = {
  received: 'Cards received',
  redeemed: 'Redeemed',
  redeemedPct: 'Redeemed %',
  scratched: 'Scratched',
  scratchedPct: 'Scratched %',
};
const PEOPLE_COLUMNS: NumKey[] = ['received', 'redeemed', 'redeemedPct', 'scratched', 'scratchedPct'];
const ZONE_COLUMNS: NumKey[] = ['redeemed', 'scratched', 'scratchedPct'];

function cellText(r: TableRow, k: NumKey): React.ReactNode {
  switch (k) {
    case 'received':
      return inr(r.f.received ?? 0);
    case 'redeemed':
      return inr(r.f.redeemed);
    case 'scratched':
      return inr(r.f.scratched);
    case 'redeemedPct':
      return r.f.redeemedRate ? <RateText rate={r.f.redeemedRate} text={pctLabel(r.f.redeemedRate)} /> : '—';
    case 'scratchedPct':
      return <RateText rate={r.f.scratchedRate} text={pctLabel(r.f.scratchedRate)} />;
  }
}

function valueOf(r: TableRow, k: SortKey): number | string | null {
  switch (k) {
    case 'label':
      return r.label;
    case 'received':
      return r.f.received ?? null;
    case 'redeemed':
      return r.f.redeemed;
    case 'scratched':
      return r.f.scratched;
    case 'redeemedPct':
      return r.f.redeemedRate?.pct ?? null;
    case 'scratchedPct':
      return r.f.scratchedRate.pct;
  }
}

/** Sort rows; "—" (no base) always sorts last, whichever direction. Pure — exported for tests. */
export function sortRows<T extends TableRow>(rows: T[], key: SortKey, dir: 'asc' | 'desc'): T[] {
  const pinned = rows.filter((r) => r.pinned);
  const sorted = rows.filter((r) => !r.pinned).sort((a, b) => {
    const x = valueOf(a, key);
    const y = valueOf(b, key);
    if (x == null && y == null) return a.label.localeCompare(b.label);
    if (x == null) return 1;
    if (y == null) return -1;
    const c = typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number);
    return (dir === 'asc' ? c : -c) || a.label.localeCompare(b.label);
  });
  return [...sorted, ...pinned];
}

function RateTable({
  testId,
  title,
  description,
  firstColumn,
  empty,
  rows,
  columns = PEOPLE_COLUMNS,
  note,
}: {
  testId: string;
  title: string;
  description: string;
  firstColumn: string;
  empty: string;
  rows: TableRow[];
  columns?: NumKey[];
  /** One plain line under the table. */
  note?: string;
}) {
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: columns[0], dir: 'desc' });
  const sorted = useMemo(() => sortRows(rows, sort.key, sort.dir), [rows, sort]);
  const toggle = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'label' ? 'asc' : 'desc' }));
  const header = (key: SortKey, label: string, numeric: boolean) => {
    const active = sort.key === key;
    const Icon = !active ? ArrowUpDown : sort.dir === 'asc' ? ArrowUp : ArrowDown;
    return (
      <th
        key={key}
        scope="col"
        aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
        className={`px-2 py-1 font-medium whitespace-nowrap ${numeric ? 'text-right' : 'text-left'}`}
      >
        <button
          type="button"
          onClick={() => toggle(key)}
          className={`inline-flex min-h-11 items-center gap-1 rounded hover:text-gray-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-gray-400 sm:min-h-0 ${numeric ? 'flex-row-reverse' : ''}`}
        >
          {label}
          <Icon className="h-3 w-3" aria-hidden />
        </button>
      </th>
    );
  };
  return (
    <Card data-testid={testId}>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="min-w-0">
        {rows.length === 0 ? (
          <p className="text-sm text-gray-600">{empty}</p>
        ) : (
          <div className="max-w-full overflow-x-auto">
            <table className="w-full text-sm" aria-label={title}>
              <thead>
                <tr className="border-b text-xs uppercase text-gray-500">
                  {header('label', firstColumn, false)}
                  {columns.map((k) => header(k, COLUMN_LABEL[k], true))}
                </tr>
              </thead>
              <tbody>
                {sorted.map((r) => (
                  <tr key={r.key} className="border-b last:border-0" data-testid={`${testId}-row-${r.key}`}>
                    <th scope="row" className="py-2 pr-2 text-left font-normal">
                      <span className="font-medium text-gray-900">{r.label}</span>
                      {r.tag && <span className={`ml-1 text-xs font-medium ${r.tag.startsWith('(removed)') ? 'text-red-700' : 'text-amber-700'}`}>{r.tag}</span>}
                      {r.sub && <span className="block text-xs text-gray-500">{r.sub}</span>}
                    </th>
                    {columns.map((k) => (
                      <td key={k} className="px-2 py-2 text-right tabular-nums">
                        {cellText(r, k)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-2 text-xs text-gray-500">“—” = nothing to work out a rate from yet.</p>
            {rows.some((r) => over100(r.f.redeemedRate) || over100(r.f.scratchedRate)) && (
              <p className="mt-1 text-xs text-amber-800" data-testid={`${testId}-over-100-note`}>
                <span aria-hidden="true">⚠ </span>
                {OVER_100_NOTE}
              </p>
            )}
            {note && (
              <p className="mt-1 text-xs text-gray-500" data-testid={`${testId}-note`}>
                {note}
              </p>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ── Charts ────────────────────────────────────────────────────────────────────────────────────────

function ChartFigure({
  id,
  title,
  caption,
  chart,
  table,
}: {
  id: string;
  title: string;
  caption: string;
  chart: React.ReactNode;
  table: React.ReactNode;
}) {
  return (
    <figure aria-labelledby={`${id}-title`} aria-describedby={`${id}-caption`} className="m-0">
      {/* The drawing repeats the caption + the table below — hidden from screen readers to avoid reading it twice. */}
      <div aria-hidden="true" className="h-64 w-full min-w-0">
        {chart}
      </div>
      <figcaption id={`${id}-caption`} className="mt-2 text-sm text-gray-700" data-testid={`${id}-caption`}>
        {caption}
      </figcaption>
      <details className="mt-2 text-sm">
        <summary className="inline-flex min-h-11 cursor-pointer items-center text-gray-700 underline sm:min-h-0">Show as a table</summary>
        <div className="mt-2 max-w-full overflow-x-auto">{table}</div>
      </details>
      <span id={`${id}-title`} className="sr-only">
        {title}
      </span>
    </figure>
  );
}

/** "1 Sep – 29 Nov 2026" for the chart period. Pure. */
export function periodLabel(from: string | null | undefined, to: string | null | undefined): string {
  if (!from || !to) return '';
  const year = to.slice(0, 4);
  return from === to ? `${shortDay(from)} ${year}` : `${shortDay(from)}${from.slice(0, 4) !== year ? ` ${from.slice(0, 4)}` : ''} – ${shortDay(to)} ${year}`;
}

function DailyChart({ daily, allTimeCards }: { daily: ScratchInsights['daily']; allTimeCards: number }) {
  const total = daily.days.reduce((n, d) => n + d.cards, 0);
  const busiest = daily.days.reduce<(typeof daily.days)[number] | null>((b, d) => (!b || d.cards > b.cards ? d : b), null);
  const title = 'Redemptions per day';
  return (
    <Card className="min-w-0" data-testid="daily-chart">
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>
          Cards redeemed each day (India time).{' '}
          <span data-testid="daily-period">
            {daily.from
              ? `${daily.capped ? `Last ${daily.maxDays} days of the campaign` : daily.running ? 'Campaign so far' : 'Whole campaign'}: ${periodLabel(daily.from, daily.to)}.`
              : 'The campaign has not started yet.'}
          </span>
        </CardDescription>
      </CardHeader>
      <CardContent className="min-w-0">
        {total === 0 ? (
          <p className="text-sm text-gray-600" data-testid="daily-empty">
            {allTimeCards > 0 ? 'No redemptions in this period.' : 'No redemptions yet.'}
          </p>
        ) : (
          <ChartFigure
            id="daily"
            title={title}
            caption={`${inr(total)} card${total === 1 ? '' : 's'} redeemed over ${inr(daily.days.length)} day${daily.days.length === 1 ? '' : 's'}${
              busiest ? `; busiest day ${shortDay(busiest.day)} with ${inr(busiest.cards)}` : ''
            }.`}
            chart={
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={daily.days} margin={{ top: 5, right: 8, left: 0, bottom: 5 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" vertical={false} />
                  <XAxis dataKey="day" tickFormatter={shortDay} tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={{ stroke: '#e5e7eb' }} minTickGap={16} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={false} width={36} />
                  <Tooltip labelFormatter={(d) => shortDay(String(d))} formatter={(v) => [inr(Number(v)), 'Cards redeemed']} />
                  <Bar dataKey="cards" name="Cards redeemed" fill={COLORS.redeemed} radius={[3, 3, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            }
            table={
              <table className="w-full text-sm" aria-label="Redemptions per day">
                <thead>
                  <tr className="border-b text-left text-xs uppercase text-gray-500">
                    <th scope="col" className="py-1 pr-2">Day</th>
                    <th scope="col" className="px-2 py-1 text-right">Cards redeemed</th>
                    <th scope="col" className="py-1 pl-2 text-right">Redemptions</th>
                  </tr>
                </thead>
                <tbody>
                  {daily.days
                    .filter((d) => d.cards > 0 || d.redemptions > 0)
                    .map((d) => (
                      <tr key={d.day} className="border-b last:border-0">
                        <th scope="row" className="py-1 pr-2 text-left font-normal">{shortDay(d.day)}</th>
                        <td className="px-2 py-1 text-right tabular-nums">{inr(d.cards)}</td>
                        <td className="py-1 pl-2 text-right tabular-nums">{inr(d.redemptions)}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            }
          />
        )}
      </CardContent>
    </Card>
  );
}

/** Club name cut to 8 characters + "…" for the chart axis (full name in the tooltip + table). Pure. */
export function shortClub(name: string): string {
  return name.length > 9 ? `${name.slice(0, 8)}…` : name;
}

function ClubsChart({ clubs }: { clubs: NonNullable<ScratchInsights['clubs']> }) {
  const any = clubs.some((c) => c.allocated || c.redeemed || c.scratched);
  const title = 'Allocated, redeemed and scratched by club';
  const sum = (k: 'allocated' | 'redeemed' | 'scratched') => clubs.reduce((n, c) => n + c[k], 0);
  return (
    <Card className="min-w-0" data-testid="clubs-chart">
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>For each club: cards allocated, redeemed and scratched — the same scope as the rates above.</CardDescription>
      </CardHeader>
      <CardContent className="min-w-0">
        {clubs.length === 0 ? (
          <p className="text-sm text-gray-600">This campaign has no clubs yet.</p>
        ) : !any ? (
          <p className="text-sm text-gray-600" data-testid="clubs-empty">
            No cards allocated yet.
          </p>
        ) : (
          <ChartFigure
            id="clubs"
            title={title}
            caption={`Across ${clubs.length} club${clubs.length === 1 ? '' : 's'}: ${inr(sum('allocated'))} allocated, ${inr(sum('redeemed'))} redeemed, ${inr(sum('scratched'))} scratched.`}
            chart={
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={clubs} margin={{ top: 5, right: 8, left: 0, bottom: 5 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" vertical={false} />
                  {/* Phone width: long club names are cut ("Platinum…") so labels never overlap; the tooltip and the table give the full name. */}
                  <XAxis dataKey="name" tickFormatter={shortClub} tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={{ stroke: '#e5e7eb' }} interval={0} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={false} width={36} />
                  <Tooltip formatter={(v, n) => [inr(Number(v)), String(n)]} />
                  <Legend wrapperStyle={{ fontSize: 12 }} iconType="circle" iconSize={8} />
                  <Bar dataKey="allocated" name="Allocated" fill={COLORS.allocated} radius={[3, 3, 0, 0]} />
                  <Bar dataKey="redeemed" name="Redeemed" fill={COLORS.redeemed} radius={[3, 3, 0, 0]} />
                  <Bar dataKey="scratched" name="Scratched" fill={COLORS.scratched} radius={[3, 3, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            }
            table={
              <table className="w-full text-sm" aria-label="Cards by club">
                <thead>
                  <tr className="border-b text-left text-xs uppercase text-gray-500">
                    <th scope="col" className="py-1 pr-2">Club</th>
                    <th scope="col" className="px-2 py-1 text-right">Allocated</th>
                    <th scope="col" className="px-2 py-1 text-right">Redeemed</th>
                    <th scope="col" className="py-1 pl-2 text-right">Scratched</th>
                  </tr>
                </thead>
                <tbody>
                  {clubs.map((c) => (
                    <tr key={c.id} className="border-b last:border-0">
                      <th scope="row" className="py-1 pr-2 text-left font-normal">{c.name}</th>
                      <td className="px-2 py-1 text-right tabular-nums">{inr(c.allocated)}</td>
                      <td className="px-2 py-1 text-right tabular-nums">{inr(c.redeemed)}</td>
                      <td className="py-1 pl-2 text-right tabular-nums">{inr(c.scratched)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            }
          />
        )}
      </CardContent>
    </Card>
  );
}
