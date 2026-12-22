import * as fs from 'fs';
import * as path from 'path';
import {
  escapeHtml, fmtInt, fmtMoney, fmtPct, fmtPct1, fmtPct1Up, fmtScore, pct1For, renderTrackerEmail, RLP_HEADERS_TAIL, NOT_BILLING_HEADERS_TAIL,
  BSC_HEADERS_TAIL, ZONE_RLP_ZERO_HEADERS_TAIL, BSC_SCORE_CAPTION,
} from './payout-tracker.email';
import type { BscLine, NotBillingLine, TrackerSummary, ZoneRlpLine } from './payout-tracker.types';
import {
  BAND_STYLE, BODY_TEXT, COLOUR_KEY_INTRO, contrast, HEADER_TEXT, SCALE2_COLORS, SCALE3_COLORS, scale2Color, scale3Color,
  SECTION_FILL, summarySection, TOTAL_FILL, VALUE_RULES, type Scale3Rule, type RagRule, ragBand, isTotalLabel,
} from './payout-tracker.format';
import { valueTone } from './payout-tracker.email';

/** A ZoneRlpLine is also a valid RlpLine (SM / Bottom ASM tables just ignore the retail ₹0 fields). */
function rlp(label: string, over: Partial<ZoneRlpLine> = {}): ZoneRlpLine {
  return {
    label, outlets: 120, outletsOver100: 48, woa: 0.4, valueTarget: 12345678, valueAch: 14444443, achPct: 1.17,
    visEligible: 100, visAttempted: 80, visApproved: 60, visApprovedPct: 0.75, linesOver100: 30, linesPct: 0.25,
    score: 0.84321, rank: 1, retailZero: 31, retailZeroPct: 0.2583, lmZeroRetail: 17, ...over,
  };
}
function bsc(label: string, over: Partial<BscLine> = {}): BscLine {
  return {
    label, outlets: 70, outletsOver100: 21, woa: 0.3, valueTarget: 2345678, valueAch: 1876543, achPct: 0.8,
    score: 0.55, rank: 1, wsZero: 9, wsZeroPct: 0.1286, lmZeroWs: 6, ...over,
  };
}
function nb(label: string, over: Partial<NotBillingLine> = {}): NotBillingLine {
  return {
    label, retailOutlets: 1500, wsOutlets: 210, retailZero: 300, retailZeroPct: 0.2, wsZero: 21, wsZeroPct: 0.1,
    lmZeroRetail: 250, lmZeroWs: 18, ...over,
  };
}

const summary: TrackerSummary = {
  zoneRlp: [rlp('West 1 (MHG) — Sachin Shenoy'), rlp('North', { rank: 2, score: 0.5 }), rlp('Total', { rank: null, outlets: 240 })],
  zoneBsc: [bsc('North', { rank: 2, score: 0.4 }), bsc('East', { score: 0.61 }), bsc('Orissa', { outlets: 0, outletsOver100: 0, woa: null, valueTarget: 0, valueAch: 0, achPct: null, score: null, rank: null, wsZero: 0, wsZeroPct: null, lmZeroWs: 0 }), bsc('Total', { rank: null, outlets: 140 })],
  zoneNotBilling: [nb('West 1'), nb('South', { retailZeroPct: null, wsZeroPct: null, retailOutlets: 0, wsOutlets: 0 }), nb('Total')],
  smRlp: [rlp('Pune & <Nashik> "HQ"', { woa: null, score: null, rank: null }), rlp('Total', { rank: null })],
  smBsc: [bsc('Vacant SM — Vacant', { woa: 0.9, achPct: 1.25, score: 1.075 }), bsc('Total', { rank: null })],
  smNotBilling: [nb('Pune & <Nashik> "HQ"'), nb('Total')],
  bottomAsm: Array.from({ length: 10 }, (_, i) => rlp(`ASM HQ ${i + 1}`, { rank: 40 + i, score: 0.3 - i * 0.01 })),
  totals: { retailPayout: 5480610, wsPoints: 459659, retailOutlets: 1500, wsOutlets: 210 },
};

const meta = { clientName: 'Bajaj Consumer Care', monthLabel: 'November 2026', salesAsOf: '27 Nov 2026', provisional: true };
const closed = { ...meta, provisional: false };

describe('payout-tracker email — formatting', () => {
  it('Indian grouping, no decimals', () => {
    expect(fmtInt(12345678)).toBe('1,23,45,678');
    expect(fmtInt(1234567.6)).toBe('12,34,568');
    expect(fmtInt(999)).toBe('999');
    expect(fmtInt(1000)).toBe('1,000');
    expect(fmtInt(100000)).toBe('1,00,000');
    expect(fmtInt(0)).toBe('0');
    expect(fmtInt(-1234567)).toBe('-12,34,567');
    expect(fmtInt(null)).toBe('–');
    expect(fmtInt(NaN)).toBe('–');
  });
  it('money ₹, % whole, score 2-decimal %', () => {
    expect(fmtMoney(5480610)).toBe('₹54,80,610');
    expect(fmtMoney(-1500)).toBe('-₹1,500');
    expect(fmtMoney(null)).toBe('–');
    expect(fmtPct(1.17)).toBe('117%');
    expect(fmtPct(0.255)).toBe('26%');
    expect(fmtPct(0)).toBe('0%');
    expect(fmtPct(null)).toBe('–');
    expect(fmtPct1(0.996)).toBe('99.6%');
    expect(fmtPct1(1.17)).toBe('117.0%');
    expect(fmtPct1(0.2556)).toBe('25.5%'); // rounds DOWN (owner 2026-11-29)
    expect(fmtPct1(0)).toBe('0.0%');
    expect(fmtPct1(null)).toBe('–');
    expect(fmtScore(0.84321)).toBe('0.84');
    expect(fmtScore(null)).toBe('–');
  });
  it('escapes HTML', () => {
    expect(escapeHtml(`A & <b> "c" 'd'`)).toBe('A &amp; &lt;b&gt; &quot;c&quot; &#39;d&#39;');
  });
});

describe('renderTrackerEmail', () => {
  const prov = renderTrackerEmail(meta, summary);
  const fin = renderTrackerEmail(closed, summary);

  it('subject = "RLP and BSC MTD Tracker – <month>" in both modes (no client name, no sales date, no PROVISIONAL)', () => {
    expect(prov.subject).toBe('RLP and BSC MTD Tracker – November 2026');
    expect(fin.subject).toBe('RLP and BSC MTD Tracker – November 2026');
  });

  it('intro sentence is the same open or closed; keeps "sales up to"', () => {
    const intro = 'Please find below the RLP and BSC MTD tracker for November 2026 (sales up to 27 Nov 2026). The outlet-level detail is in the attached Excel.';
    expect(prov.html).toContain('Dear Team,');
    for (const r of [prov, fin]) {
      expect(r.html).toContain(intro);
      expect(r.text).toContain(intro);
    }
  });

  it('owner 2026-12-08: NO provisional / "will change" / "not a payment file" wording anywhere, open or closed month', () => {
    for (const r of [prov, fin]) {
      for (const s of [r.subject, r.html, r.text]) {
        expect(s).not.toMatch(/provisional/i);
        expect(s).not.toMatch(/not a payment file/i);
        expect(s).not.toMatch(/will change/i);
        expect(s).not.toContain('Payout Tracker');
      }
      expect(r.html).not.toContain('#FFF4D6'); // the old yellow box
    }
    expect(prov.html).toBe(fin.html);
    expect(prov.text).toBe(fin.text);
  });

  it('all 7 titles in order + headers present (owner 2026-12-21: BSC tables after each RLP table)', () => {
    const titles = [
      '1. Zone Summary – RLP',
      '2. Zone Summary – BSC',
      '3. Zone Summary – Outlets Not yet Started Billing',
      '4. SM Summary – RLP',
      '5. SM Summary – BSC',
      '6. SM Summary – Outlets Not yet Started Billing',
      '7. Bottom 10 ASM HQs (by score)',
    ];
    let last = -1;
    for (const t of titles) {
      const i = prov.html.indexOf(`font-weight:bold;font-size:15px;color:#1f2933;">${escapeHtml(t)}</p>`);
      expect(i).toBeGreaterThan(last);
      last = i;
      expect(prov.text).toContain(t);
    }
    for (const h of [...RLP_HEADERS_TAIL, ...NOT_BILLING_HEADERS_TAIL, ...BSC_HEADERS_TAIL, ...ZONE_RLP_ZERO_HEADERS_TAIL]) {
      expect(prov.html).toContain(`>${escapeHtml(h)}</th>`);
    }
    expect(prov.html).toContain('>Zone</th>');
    expect(prov.html).toContain('>SM HQ</th>');
    expect(prov.html).toContain('>ASM HQ</th>');
    expect((prov.html.match(/<table [^>]*min-width:600px/g) ?? []).length).toBe(7); // + 1 small colour-key table
    expect((prov.html.match(/Score = 30% WoA \+ 30% Ach % \+ 20% Approved % \+ 20% % Outlets\. Rank 1 = best\./g) ?? []).length).toBe(3);
    expect((prov.html.match(/Score = 50% WoA \+ 50% Ach %\. Rank 1 = best\./g) ?? []).length).toBe(2);
    // header order exactly as the Excel, table by table
    const theads = [...prov.html.matchAll(/<thead>(.*?)<\/thead>/g)].map((m) => [...m[1].matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((x) => x[1]));
    expect(theads).toEqual([
      ['Zone', ...RLP_HEADERS_TAIL, ...ZONE_RLP_ZERO_HEADERS_TAIL],
      ['Zone', ...BSC_HEADERS_TAIL],
      ['Zone', ...NOT_BILLING_HEADERS_TAIL],
      ['SM HQ', ...RLP_HEADERS_TAIL],
      ['SM HQ', ...BSC_HEADERS_TAIL],
      ['SM HQ', ...NOT_BILLING_HEADERS_TAIL],
      ['ASM HQ', ...RLP_HEADERS_TAIL],
    ].map((hs) => hs.map(escapeHtml)));
  });

  it('cells formatted: Indian grouping, ₹, %, score, null → –', () => {
    expect(prov.html).toContain('>₹1,23,45,678</td>');
    expect(prov.html).toContain('>₹1,44,44,443</td>');
    expect(prov.html).toContain('>117.0%</td>');
    expect(prov.html).toContain('>0.84</td>');
    expect(prov.html).toContain('>1,500</td>');
    expect(prov.html).toContain('>–</td>');
    expect(prov.text).toContain('₹1,23,45,678');
  });

  it('escapes dynamic labels', () => {
    expect(prov.html).toContain('West 1 (MHG) — Sachin Shenoy');
    expect(prov.html).toContain('Pune &amp; &lt;Nashik&gt; &quot;HQ&quot;');
    expect(prov.html).not.toContain('<Nashik>');
    const nasty = renderTrackerEmail({ ...meta, salesAsOf: 'A&B <x>', monthLabel: '<script>' }, summary);
    expect(nasty.html).toContain('A&amp;B &lt;x&gt;');
    expect(nasty.html).not.toMatch(/<script/i);
  });

  it('Total row bold with light background', () => {
    expect(prov.html).toMatch(/<tr bgcolor="#F4F6FA"><td><b>Total<\/b><\/td><td align="right"><b>/);
    const north = prov.html.match(/<tr[^>]*><td>North<\/td>.*?<\/tr>/)![0];
    expect(north.startsWith('<tr bgcolor="#ffffff">')).toBe(true);
    expect(north).not.toContain('<b>');
  });

  it('mobile-safe document: viewport, text-size-adjust, inline CSS only, no style/script/img', () => {
    const h = prov.html;
    expect(h.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(h).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
    expect(h).toContain('-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%');
    expect(h).toContain('font-family:Arial,Helvetica,sans-serif;font-size:14px');
    expect(h).toContain('color:#1f2933');
    expect(h).not.toMatch(/<style/i);
    expect(h).not.toMatch(/<script/i);
    expect(h).not.toMatch(/<img/i);
    expect(h).not.toMatch(/<link/i);
    expect(h).not.toMatch(/https?:\/\//i);
    expect((h.match(/<div style="overflow-x:auto;-webkit-overflow-scrolling:touch;max-width:100%">/g) ?? []).length).toBe(7);
    // compact grid (audit 2026-12-21): cellspacing on a border-coloured table, padding + nowrap at table level
    expect(h).toContain('<table role="presentation" cellspacing="1" cellpadding="6" border="0" bgcolor="#d0d7e2" style="background-color:#d0d7e2;font-size:13px;min-width:600px;color:#1f2933;font-family:Arial,Helvetica,sans-serif;white-space:nowrap;">');
    expect(h).toContain(`<th bgcolor="#${SECTION_FILL.hierarchy}" valign="bottom" style="color:#FFFFFF">Zone</th>`);
    expect(h).toContain(`<th bgcolor="#${SECTION_FILL.outlet}" valign="bottom" align="right" style="color:#FFFFFF;white-space:normal">Outlet Count - As approved by Gifsy</th>`);
    expect(h).not.toMatch(/class=|linear-gradient|display:\s*flex/i);
    expect(h).not.toContain('padding:6px 8px;border:1px solid'); // no per-cell CSS
    expect(h).toContain('<td align="right">120</td>'); // a plain number cell is just align
    expect(h).toContain('This is an automated report from Gifsy.');
  });

  it('plain text: pipe-separated aligned lines', () => {
    const lines = prov.text.split('\n');
    const header = lines.find((l) => l.startsWith('Zone ') && /\|\s+WoA \|/.test(l))!; // WoA right-aligned under 1-decimal values
    expect(prov.text).toContain('117.0%'); // value-coloured % columns are 1-decimal in the text too
    const total = lines.find((l) => l.startsWith('Total') && l.includes('|'))!;
    expect(header).toBeDefined();
    expect(header.length).toBe(total.length);
    expect(prov.text).toContain('This is an automated report from Gifsy.');
  });

  it('data notes: CLIENT notes only, in an escaped "Data notes" box ABOVE the footer (html + text); ops-only / none → no box', () => {
    expect(prov.html).not.toContain('Data notes');
    const opsOnly = renderTrackerEmail({ ...meta, notes: [{ audience: 'ops', text: 'OPS ONLY codes' }] }, summary);
    expect(opsOnly.html).not.toContain('Data notes');
    expect(opsOnly.html + opsOnly.text).not.toContain('OPS ONLY');
    const r = renderTrackerEmail(
      {
        ...meta,
        notes: [
          { audience: 'client', text: '2 outlets <b>left off</b>' },
          { audience: 'ops', text: 'OPS ONLY codes' },
          { audience: 'client', text: 'bonus & co' },
        ],
      },
      summary,
    );
    expect(r.html + r.text).not.toContain('OPS ONLY');
    const box = r.html.indexOf('Data notes');
    expect(box).toBeGreaterThan(-1);
    expect(box).toBeLessThan(r.html.indexOf('This is an automated report from Gifsy.'));
    // audit 2026-12-21: notes sit right after the intro, ABOVE the colour key + every table (never in a clipped tail)
    expect(box).toBeGreaterThan(r.html.indexOf('Please find below'));
    expect(box).toBeLessThan(r.html.indexOf(escapeHtml(COLOUR_KEY_INTRO)));
    expect(box).toBeLessThan(r.html.indexOf('1. Zone Summary'));
    expect(r.text.indexOf('Data notes')).toBeLessThan(r.text.indexOf('1. Zone Summary'));
    expect(r.html).toContain('2 outlets &lt;b&gt;left off&lt;/b&gt;');
    expect(r.html).toContain('bonus &amp; co');
    expect(r.html).not.toContain('<b>left off</b>');
    expect(r.text).toMatch(/Data notes[\s\S]*- 2 outlets <b>left off<\/b>[\s\S]*This is an automated report/);
  });

  it('empty tables render a "No data" row (no crash)', () => {
    const empty: TrackerSummary = { ...summary, zoneRlp: [], bottomAsm: [] };
    const r = renderTrackerEmail(closed, empty);
    expect((r.html.match(/>No data<\/td>/g) ?? []).length).toBe(2);
  });

  describe('visual formatting (owner 2026-11-27)', () => {
    /** The <td> whose text is exactly `text` in the row whose label cell is `label` (first match). */
    const cellOf = (html: string, label: string, text: string): string => {
      const row = html.match(new RegExp(`<tr[^>]*><td[^>]*>${label}</td>.*?</tr>`))![0];
      return row.match(new RegExp(`<td[^>]*>${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</td>`))![0];
    };

    it('headers are coloured by section, inline + bgcolor, white text', () => {
      const thead = prov.html.slice(prov.html.indexOf('<thead>'), prov.html.indexOf('</thead>'));
      const ths = [...thead.matchAll(/<th bgcolor="#([0-9A-F]{6})" valign="bottom" (?:align="right" )?style="color:#FFFFFF[^"]*">([^<]*)<\/th>/g)];
      const zoneRlpTail = [...RLP_HEADERS_TAIL, ...ZONE_RLP_ZERO_HEADERS_TAIL];
      expect(ths.length).toBe(1 + zoneRlpTail.length);
      ths.forEach((m, i) => expect([m[2], m[1]]).toEqual([m[2], SECTION_FILL[summarySection(i === 0 ? 'Zone' : zoneRlpTail[i - 1], i)]]));
      expect(new Set(ths.map((m) => m[1])).size).toBe(6);
    });

    it('RAG by thresholds: Ach % 117% green, 95% amber, 80% red; WoA 40% amber; Approved % 75% amber; Retail % 20% amber', () => {
      const s: TrackerSummary = {
        ...summary,
        zoneRlp: [
          rlp('North', { achPct: 1.17 }), rlp('East', { achPct: 0.95 }), rlp('West', { achPct: 0.8 }), rlp('South', { achPct: 0.996 }),
          rlp('Total', { achPct: 0.5, rank: null }),
        ],
      };
      const h = renderTrackerEmail(meta, s).html;
      const g = BAND_STYLE.green, a = BAND_STYLE.amber, r = BAND_STYLE.red;
      expect(cellOf(h, 'North', '117.0%')).toBe(`<td align="right" bgcolor="#${g.fill}" style="color:#${g.text}">117.0%</td>`);
      expect(cellOf(h, 'East', '95.0%')).toContain(`bgcolor="#${a.fill}" style="color:#${a.text}"`);
      expect(cellOf(h, 'West', '80.0%')).toContain(`bgcolor="#${r.fill}" style="color:#${r.text}"`);
      // 99.6% (target missed) reads "99.6%", not "100%", and is amber — number and colour agree (owner 2026-11-27)
      expect(cellOf(h, 'South', '99.6%')).toContain(`bgcolor="#${a.fill}"`);
      expect(cellOf(h, 'North', '40.0%')).toContain(`#${a.fill}`); // WoA 0.4 → amber (30–50%)
      expect(cellOf(h, 'North', '75.0%')).toContain(`#${a.fill}`); // Approved % 0.75 → amber (60–80%)
      expect(cellOf(h, 'North', '25.0%')).toContain(`#${r.fill}`); // % Outlets 0.25 → red (< 30%)
      expect(cellOf(prov.html, 'West 1', '20.0%')).toContain(`#${a.fill}`); // Retail % 0.2 → amber (lower is better)
      expect(cellOf(prov.html, 'West 1', '10.0%')).toContain(`#${g.fill}`); // WS % 0.1 → green (≤ 10%)
      // counts / rank stay plain
      expect(cellOf(h, 'North', '120')).not.toContain('bgcolor');
    });

    it('colour matches the PRINTED number: % rounds DOWN at 1 decimal and the band uses the same floored value', () => {
      const g = BAND_STYLE.green, a = BAND_STYLE.amber, r = BAND_STYLE.red;
      const ach = VALUE_RULES['Ach %'] as RagRule;
      const woa = VALUE_RULES['WoA'] as RagRule;
      const ret = VALUE_RULES['Retail %'] as RagRule;
      // short of target never reads 100.0% (owner 2026-11-29)
      expect([fmtPct1(0.99951), ragBand(ach, 0.99951)]).toEqual(['99.9%', 'amber']);
      expect([fmtPct1(0.99999), ragBand(ach, 0.99999)]).toEqual(['99.9%', 'amber']);
      expect([fmtPct1(0.29951), ragBand(woa, 0.29951)]).toEqual(['29.9%', 'red']);
      // lower-is-better (Retail % / WS %) rounds UP: over 10% never reads "10.0%"
      expect([fmtPct1Up(0.10049), ragBand(ret, 0.10049)]).toEqual(['10.1%', 'amber']);
      expect([fmtPct1Up(0.10001), ragBand(ret, 0.10001)]).toEqual(['10.1%', 'amber']);
      expect([fmtPct1Up(0.1), ragBand(ret, 0.1)]).toEqual(['10.0%', 'green']);
      expect([fmtPct1Up(0.1 + 0.2 - 0.2), ragBand(ret, 0.1 + 0.2 - 0.2)]).toEqual(['10.0%', 'green']); // 0.10000000000000003
      expect([fmtPct1Up(0), ragBand(ret, 0)]).toEqual(['0.0%', 'green']);
      expect([fmtPct1Up(0.25001), ragBand(ret, 0.25001)]).toEqual(['25.1%', 'red']);
      expect([fmtPct1Up(0.25), ragBand(ret, 0.25)]).toEqual(['25.0%', 'amber']);
      expect([fmtPct1Up(null), fmtPct1Up(-0.0000001)]).toEqual(['–', '0.0%']); // no "-0.0%"
      // the email picks the direction from the column's rule (same source as ragBand + Excel), not its position
      for (const h of ['WoA', 'Ach %', 'Approved %', '% Outlets', 'Retail %', 'WS %'] as const) {
        const rule = VALUE_RULES[h] as RagRule;
        expect([h, pct1For(h)]).toEqual([h, rule.higherIsBetter ? fmtPct1 : fmtPct1Up]);
      }
      // audit F1: snap is 9 dp, so a hair off a step is never snapped onto it
      expect([fmtPct1(1999999 / 2000000), ragBand(ach, 1999999 / 2000000)]).toEqual(['99.9%', 'amber']);
      expect([fmtPct1(0.8999996), ragBand(ach, 0.8999996)]).toEqual(['89.9%', 'red']);
      expect([fmtPct1(99999960 / 100000000), ragBand(ach, 99999960 / 100000000)]).toEqual(['99.9%', 'amber']); // ₹10 cr, ₹40 short
      expect([fmtPct1Up(0.1000004), ragBand(ret, 0.1000004)]).toEqual(['10.1%', 'amber']);
      expect([fmtPct1(0.1 + 0.2), fmtPct1(1), ragBand(ach, 1), ragBand(ach, 0.9)]).toEqual(['30.0%', '100.0%', 'green', 'amber']);
      expect([fmtPct1(0.9994), ragBand(ach, 0.9994)]).toEqual(['99.9%', 'amber']);
      // exact target + float noise snap to 6 dp first → 100.0% green
      expect([fmtPct1(1), ragBand(ach, 1)]).toEqual(['100.0%', 'green']);
      expect([fmtPct1(0.9999999999), ragBand(ach, 0.9999999999)]).toEqual(['100.0%', 'green']);
      expect([fmtPct1(0.1 + 0.2), ragBand(woa, 0.1 + 0.2)]).toEqual(['30.0%', 'amber']); // 0.30000000000000004
      expect([fmtPct1(0.7 * 0.3 * 10), fmtPct1(0.29), fmtPct1(0.57), fmtPct1(1.17)]).toEqual(['210.0%', '29.0%', '57.0%', '117.0%']);
      expect(fmtPct1(0.30001)).toBe('30.0%');
      const s: TrackerSummary = {
        ...summary,
        zoneRlp: [rlp('North', { achPct: 0.99951, woa: 0.29951 }), rlp('Total', { rank: null })],
        zoneNotBilling: [
          nb('West 1', { retailZeroPct: 0.10049, wsZeroPct: 0.1 }),
          nb('Total', { retailZeroPct: 0.10001, wsZeroPct: 0.1 + 0.2 - 0.2 }),
        ],
      };
      const { html: h, text } = renderTrackerEmail(meta, s);
      expect(h).not.toContain('>100.0%<');
      expect(cellOf(h, 'North', '99.9%')).toContain(`bgcolor="#${a.fill}"`);
      expect(cellOf(h, 'North', '29.9%')).toContain(`bgcolor="#${r.fill}"`);
      expect(cellOf(h, 'West 1', '10.1%')).toContain(`bgcolor="#${a.fill}"`); // Retail % 0.10049 → UP, amber
      expect(cellOf(h, 'West 1', '10.0%')).toContain(`bgcolor="#${g.fill}"`); // WS % exactly 0.1 → green
      // Total row rounds the same way (just not coloured)
      const totalRows = h.match(/<tr bgcolor="#F4F6FA">.*?<\/tr>/g)!;
      const nbTotal = totalRows.find((tr) => tr.includes('>10.1%<'))!;
      expect(nbTotal).toBeDefined();
      expect(nbTotal).toContain('>10.0%<'); // WS % 0.1+0.2-0.2 → 10.0%
      expect(nbTotal).not.toContain('bgcolor="#D1E7DD"');
      expect(text).toContain('10.1%');
    });

    it('one-data-row table: ₹ scale stays white (matches Excel, which writes no scale rule)', () => {
      const s: TrackerSummary = { ...summary, zoneRlp: [rlp('North'), rlp('Total', { rank: null })] };
      const h = renderTrackerEmail(meta, s).html;
      expect(cellOf(h, 'North', '₹1,44,44,443')).toContain(`bgcolor="#${SCALE2_COLORS.min}"`);
    });

    it('Total detection = exact "Total" label (shared helper with Excel)', () => {
      const s: TrackerSummary = { ...summary, zoneRlp: [rlp(' total '), rlp('Total', { rank: null })] };
      const h = renderTrackerEmail(meta, s).html;
      expect((h.match(/<tr bgcolor="#F4F6FA">/g) ?? []).length).toBe(
        (renderTrackerEmail(meta, summary).html.match(/<tr bgcolor="#F4F6FA">/g) ?? []).length,
      );
      expect(isTotalLabel('Total')).toBe(true);
      expect(isTotalLabel(' total ')).toBe(false);
      expect(isTotalLabel('TOTAL')).toBe(false);
    });

    it('Total rows are NEVER value-coloured (bold, light fill only); null ratios stay plain', () => {
      const s: TrackerSummary = { ...summary, zoneRlp: [rlp('North'), rlp('Total', { achPct: 0.5, rank: null })] };
      const h = renderTrackerEmail(meta, s).html;
      const totalRow = h.match(/<tr bgcolor="#F4F6FA">.*?<\/tr>/)![0];
      expect(totalRow).toContain('><b>50.0%</b></td>');
      expect(totalRow).not.toMatch(/<td[^>]*bgcolor/);
      for (const b of Object.values(BAND_STYLE)) expect(totalRow).not.toContain(b.fill);
      expect(`#${TOTAL_FILL}`).toBe('#F4F6FA');
      // SM row with woa=null + score=null: '–' cells, no colour
      const pune = prov.html.match(/<tr[^>]*><td[^>]*>Pune &amp; &lt;Nashik&gt; &quot;HQ&quot;<\/td>.*?<\/tr>/)![0];
      for (const td of pune.match(/<td[^>]*>–<\/td>/g)!) expect(td).not.toContain('bgcolor');
    });

    it('Score: fixed-anchor scale (0.40 red → 0.60 yellow → 0.80 green, clamped); ₹ = white → blue over the table', () => {
      const rule = VALUE_RULES['Score'] as Scale3Rule;
      expect(scale3Color(rule, 0.4)).toBe(SCALE3_COLORS.min);
      expect(scale3Color(rule, 0.1)).toBe(SCALE3_COLORS.min);
      expect(scale3Color(rule, 0.6)).toBe(SCALE3_COLORS.mid);
      expect(scale3Color(rule, 0.95)).toBe(SCALE3_COLORS.max);
      expect(scale3Color(rule, null)).toBeNull();
      expect(scale2Color(5, 5, 10)).toBe(SCALE2_COLORS.min);
      expect(scale2Color(10, 5, 10)).toBe(SCALE2_COLORS.max);
      expect(scale2Color(7, 7, 7)).toBe(SCALE2_COLORS.min); // flat range
      expect(valueTone('Value Ach', 5, 10, { lo: 5, hi: 10 })).toEqual({ bg: `#${SCALE2_COLORS.max}`, fg: `#${BODY_TEXT}` });
      expect(valueTone('Rank', 14, 1, null)).toBeNull();
      expect(valueTone('Ach %', 0, 1, null)).toBeNull(); // label column never
      // in the rendered email: higher ₹ → the blue end, lower → white end (within the table, Total excluded)
      const s: TrackerSummary = { ...summary, zoneRlp: [rlp('North', { valueAch: 100 }), rlp('East', { valueAch: 900 }), rlp('Total', { valueAch: 1000, rank: null })] };
      const h = renderTrackerEmail(meta, s).html;
      expect(cellOf(h, 'North', '₹100')).toContain(`bgcolor="#${SCALE2_COLORS.min}"`);
      expect(cellOf(h, 'East', '₹900')).toContain(`bgcolor="#${SCALE2_COLORS.max}"`);
      expect(cellOf(h, 'North', '0.84')).toContain('bgcolor="#'); // score coloured
    });

    it('colour is never the only signal: numbers printed, colour key present; every text/fill pair ≥ 4.5:1', () => {
      expect(prov.html).toContain(escapeHtml(COLOUR_KEY_INTRO));
      expect(prov.html).toContain('Ach %: green ≥ 100% · amber 90% to &lt; 100% · red &lt; 90%');
      expect(prov.html).toContain('>On track</td>');
      for (const f of Object.values(SECTION_FILL)) expect([f, contrast(HEADER_TEXT, f) >= 4.5]).toEqual([f, true]);
      for (const b of Object.values(BAND_STYLE)) expect([b.fill, contrast(b.text, b.fill) >= 4.5]).toEqual([b.fill, true]);
      for (const f of [...Object.values(SCALE3_COLORS), ...Object.values(SCALE2_COLORS)]) {
        expect([f, contrast(BODY_TEXT, f) >= 4.5]).toEqual([f, true]);
      }
    });

    it('text fallback carries no colour key / colour markup', () => {
      expect(prov.text).not.toContain(COLOUR_KEY_INTRO);
      expect(prov.text).not.toMatch(/#[0-9A-F]{6}|bgcolor|On track/);
    });
  });

  describe('BSC tables + Zone RLP retail ₹0 columns (owner 2026-12-21)', () => {
    const rowOf = (html: string, label: string, nth = 0): string => [...html.matchAll(new RegExp(`<tr[^>]*><td[^>]*>${label}</td>.*?</tr>`, 'g'))][nth][0];
    const tds = (tr: string) => [...tr.matchAll(/<td[^>]*>(?:<b>)?([^<]*)(?:<\/b>)?<\/td>/g)].map((m) => m[1]);

    it('Zone RLP rows end with Retail on ₹0 · Retail % (rounded UP, RAG lower-is-better) · Last month ₹0', () => {
      const north = tds(rowOf(prov.html, 'North')); // first North row = Zone RLP
      expect(north).toHaveLength(1 + RLP_HEADERS_TAIL.length + 3);
      expect(north.slice(-3)).toEqual(['31', '25.9%', '17']); // 0.2583 → UP → 25.9%
      expect(rowOf(prov.html, 'North')).toContain(`bgcolor="#${BAND_STYLE.red.fill}" style="color:#${BAND_STYLE.red.text}">25.9%`); // 25.9% > 25% → red
    });

    it('BSC row: counts, WoA, ₹ target / ach, Ach %, score, rank, WS ₹0, WS % (UP), last month ₹0', () => {
      const north = tds(rowOf(prov.html, 'North', 1)); // second North row = Zone BSC
      expect(north).toEqual(['North', '70', '21', '30.0%', '₹23,45,678', '₹18,76,543', '80.0%', '0.40', '2', '9', '12.9%', '6']);
      const tr = rowOf(prov.html, 'North', 1);
      expect(tr).toContain(`bgcolor="#${BAND_STYLE.amber.fill}" style="color:#${BAND_STYLE.amber.text}">30.0%`); // WoA 30% amber
      expect(tr).toContain(`bgcolor="#${BAND_STYLE.red.fill}" style="color:#${BAND_STYLE.red.text}">80.0%`); // Ach % < 90% red
      expect(tr).toContain(`bgcolor="#${BAND_STYLE.amber.fill}" style="color:#${BAND_STYLE.amber.text}">12.9%`); // WS % amber
    });

    it('zero-outlet BSC line prints dashes for ratios / score / rank, uncoloured', () => {
      const tr = rowOf(prov.html, 'Orissa');
      expect(tds(tr)).toEqual(['Orissa', '0', '0', '–', '₹0', '₹0', '–', '–', '–', '0', '–', '0']);
      for (const td of tr.match(/<td[^>]*>–<\/td>/g)!) expect(td).not.toContain('bgcolor');
    });

    it('BSC Total row bold, uncoloured; SM BSC lists the vacant SM', () => {
      const totals = prov.html.match(/<tr bgcolor="#F4F6FA">.*?<\/tr>/g)!;
      expect(totals).toHaveLength(6); // every table but Bottom 10
      expect(totals.some((tr) => tds(tr)[1] === '140')).toBe(true);
      expect(tds(rowOf(prov.html, 'Vacant SM — Vacant')).slice(0, 9)).toEqual(['Vacant SM — Vacant', '70', '21', '90.0%', '₹23,45,678', '₹18,76,543', '125.0%', (1.075).toFixed(2), '1']);
      expect(prov.text).toContain(BSC_SCORE_CAPTION);
      expect(prov.text).toContain('5. SM Summary – BSC');
    });
  });

  it('Bajaj-scale email stays well under Gmail\'s 102 KB clip (< 90 KB), incl. footer + data notes (audit 2026-12-21)', () => {
    // Bajaj December 2026 shape: 3 RLP zones (+ South in BSC / not-billing), 9 RLP SMs, 11 BSC / not-billing SMs incl.
    // South + "(no SM)", 10 ASMs, real-length labels, worst-case-length figures, every value cell coloured.
    const sms = [
      'North 1 (DNUN) — Manoj Sharma', 'North 2 (EUPUK) — Sankalp Mangal', 'North 3 (WUP) — Saurabh Aggrwal',
      'East 1 (WBNE) — Amit Neogy', 'East 2 (BHJHK) — Ashutosh Vettal', 'Orissa — Vacant', 'West 1 (MHG) — Juber Khan',
      'West 2 (GUJ MP CG) — Pawan Mourya', 'West 3 (RAJ) — Gaurav Bhaduria',
    ];
    const smAll = [...sms, 'South — Jakkula Srikanth', '(no SM)'];
    const big = { valueTarget: 18777394.42, valueAch: 9803099.45 };
    const R = (l: string, i: number) => rlp(l, { ...big, outlets: 2298, outletsOver100: 412, woa: 0.179 + i / 100, achPct: 0.522, visEligible: 1930, visAttempted: 1157, visApproved: 970, visApprovedPct: 0.838, linesOver100: 650, linesPct: 0.282, score: 0.4346 + i / 50, rank: i + 1, retailZero: 1069, retailZeroPct: 0.456, lmZeroRetail: 480 });
    const B = (l: string, i: number) => bsc(l, { ...big, outlets: 2347, outletsOver100: 455, woa: 0.194 + i / 100, achPct: 0.611, score: 0.4025 + i / 50, rank: i + 1, wsZero: 1069, wsZeroPct: 0.456, lmZeroWs: 497 });
    const N = (l: string) => nb(l, { retailOutlets: 4114, wsOutlets: 2347, retailZero: 833, retailZeroPct: 0.203, wsZero: 1069, wsZeroPct: 0.456, lmZeroRetail: 480, lmZeroWs: 497 });
    const tot = <T extends { rank: number | null }>(x: T): T => ({ ...x, rank: null });
    const zones = ['North', 'East', 'West'];
    const bajaj: TrackerSummary = {
      zoneRlp: [...zones.map(R), tot(R('Total', 0))],
      zoneBsc: [...[...zones, 'South'].map(B), tot(B('Total', 0))],
      zoneNotBilling: [...[...zones, 'South'].map(N), N('Total')],
      smRlp: [...sms.map(R), tot(R('Total', 0))],
      smBsc: [...smAll.map(B), tot(B('Total', 0))],
      smNotBilling: [...smAll.map(N), N('Total')],
      bottomAsm: Array.from({ length: 10 }, (_, i) => R(`ASMKolkata Metro ${i + 1}`, 21 + i)),
      totals: { retailPayout: 5480610, wsPoints: 459659, retailOutlets: 4114, wsOutlets: 2347 },
    };
    const notes = [
      { audience: 'client' as const, text: '12 outlet(s) are held back this month because of a rule / configuration problem; Gifsy is fixing it.' },
      { audience: 'client' as const, text: 'Consistency bonus (Oct–Dec 2026) not computed: October 2026 was imported from the previous system.' },
    ];
    const r = renderTrackerEmail({ ...meta, notes }, bajaj);
    const bytes = Buffer.byteLength(r.html, 'utf8');
    expect(bytes).toBeLessThan(90_000);
    expect((r.html.match(/<table [^>]*min-width:600px/g) ?? []).length).toBe(7);
    expect(r.html).toContain('7. Bottom 10 ASM HQs (by score)');
    expect(r.html).toContain('This is an automated report from Gifsy.');
    expect(r.html.indexOf('Data notes')).toBeLessThan(r.html.indexOf('1. Zone Summary'));
  });

  it('writes a preview fixture for humans', () => {
    const dir = path.join(__dirname, '__fixtures__');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'email-preview.html'), prov.html, 'utf8');
    expect(fs.existsSync(path.join(dir, 'email-preview.html'))).toBe(true);
  });
});
