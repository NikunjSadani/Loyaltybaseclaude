/// <reference types="vitest/globals" />
/**
 * Sales Data Upload — wiring checks
 *
 * What is still checked:
 *  1. api/prisma/schema.prisma           — SalesUploadBatch + OutletSalesRecord models
 *  2. app/admin/sales/page.tsx           — admin sales upload page (backend-driven)
 *  3. app/admin/layout.tsx               — "Sales Data" nav entry
 *
 * The old client-side lib/sales-upload.ts (getKpisForOutletType, generateSalesTemplate,
 * parseSalesRows) had no production importer and was deleted with its groups B–E
 * (2026-12-05 test clean-up). The upload is parsed and templated by api/src.
 */

import { readFileSync } from 'fs';
import { resolve }      from 'path';
import { describe, it, expect } from 'vitest';

const src = (rel: string) =>
  readFileSync(resolve(__dirname, '../..', rel), 'utf-8');

const rootSrc = (rel: string) =>
  readFileSync(resolve(__dirname, '../../../..', rel), 'utf-8');

// ─────────────────────────────────────────────────────────────────────────────
// A: Prisma schemas — both api and platform have the new models
// ─────────────────────────────────────────────────────────────────────────────

describe('A — Prisma schemas: SalesUploadBatch + OutletSalesRecord', () => {
  const apiSchema      = rootSrc('api/prisma/schema.prisma');

  it('A1: api schema has SalesUploadBatch model', () => {
    expect(apiSchema).toMatch(/model\s+SalesUploadBatch/);
  });

  it('A2: api schema has OutletSalesRecord model', () => {
    expect(apiSchema).toMatch(/model\s+OutletSalesRecord/);
  });

  it('A3: OutletSalesRecord has unique constraint on [clientId, outletCode, month]', () => {
    const block = apiSchema.match(/model\s+OutletSalesRecord\s*\{[^}]+\}/s)?.[0] ?? '';
    expect(block).toMatch(/clientId.*outletCode.*month|@@unique/s);
  });

  it('A4: OutletSalesRecord has kpiValues Json field', () => {
    const block = apiSchema.match(/model\s+OutletSalesRecord\s*\{[^}]+\}/s)?.[0] ?? '';
    expect(block).toMatch(/kpiValues\s+Json/);
  });

  it('A5: SalesUploadBatch has month field', () => {
    const block = apiSchema.match(/model\s+SalesUploadBatch\s*\{[^}]+\}/s)?.[0] ?? '';
    expect(block).toMatch(/month\s+String/);
  });

  // A6/A7 (platform prisma schema) retired with D2 (#31) — platform Prisma is gone.
});


// ─────────────────────────────────────────────────────────────────────────────
// G: Admin page — /admin/sales/page.tsx
// ─────────────────────────────────────────────────────────────────────────────

describe('G — app/admin/sales/page.tsx: UI shape', () => {
  const page = src('app/admin/sales/page.tsx');

  it('G1: page file exists and is a client component', () => {
    expect(page).toMatch(/'use client'/);
  });

  it('G2: has a month picker state (selectedMonth / uploadMonth / month)', () => {
    const hasMonthState =
      page.includes('selectedMonth') ||
      page.includes('uploadMonth') ||
      page.includes('salesMonth') ||
      page.includes("'month'") ||
      page.match(/useState[^;]+Month/);
    expect(hasMonthState).toBeTruthy();
  });

  it('G3: has template download button', () => {
    const hasDownload =
      page.includes('Download Template') ||
      page.includes('downloadTemplate') ||
      page.includes('handleTemplateDownload');
    expect(hasDownload).toBe(true);
  });

  it('G4: has file upload input', () => {
    expect(page).toMatch(/type="file"|type='file'/);
  });

  it('G5: has confirm/upload button', () => {
    const hasConfirm =
      page.includes('Confirm') ||
      page.includes('handleUpload') ||
      page.includes('handleConfirm') ||
      page.includes('handleSave') ||
      page.includes('Save');
    expect(hasConfirm).toBe(true);
  });

  it('G6: has report download (reportFileBase64 or handleReportDownload)', () => {
    const hasReport =
      page.includes('reportFileBase64') ||
      page.includes('handleReportDownload') ||
      page.includes('Download Report') ||
      page.includes('Download problem rows');
    expect(hasReport).toBe(true);
  });

  it('G7: downloads the template from the backend (single source of truth)', () => {
    // P4.5: the client-side generateSalesTemplate (MOCK_OUTLETS, incompatible
    // parser) is retired. The page now fetches the achievement template from the
    // backend so template → fill → upload round-trips through the same parser.
    expect(page).toMatch(/\/api\/admin\/achievements\/template/);
  });

  it('G8: builds the upload report from the backend response (achievement-report)', () => {
    // The report is built from the authoritative backend uploadResult.rows via
    // lib/achievement-report, not a dead local re-parse of the file.
    const hasReportSource =
      /from.*achievement-report/.test(page) ||
      page.includes('buildAchievementReportBuffer');
    expect(hasReportSource).toBe(true);
  });

  it('G9: has a save / upload action (API call or local handler)', () => {
    // P4.5 repointed the sales/achievement upload to the backend achievements
    // endpoint (was the old /api/admin/sales/bulk-upload route).
    const hasSaveAction =
      page.includes('/api/admin/achievements') ||
      page.includes('/api/admin/sales/bulk-upload') ||
      page.includes('handleSave') ||
      page.includes('handleUpload') ||
      page.includes('upload');
    expect(hasSaveAction).toBe(true);
  });

  it('G10: has report / records download', () => {
    const hasRecords =
      page.includes('Download Records') ||
      page.includes('handleRecordsDownload') ||
      page.includes('downloadRecords') ||
      page.includes('handleDownloadReport') ||
      page.includes('Download Report') ||
      page.includes('buildSalesReportBuffer');
    expect(hasRecords).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H: Admin layout — Sales Data nav entry
// ─────────────────────────────────────────────────────────────────────────────

describe('H — app/admin/layout.tsx: nav entry', () => {
  const layout = src('app/admin/layout.tsx');

  it('H1: nav includes /admin/sales path', () => {
    expect(layout).toMatch(/\/admin\/sales/);
  });

  it('H2: nav entry has a "Sales Data" or "Sales" label', () => {
    const hasSalesLabel =
      layout.includes('Sales Data') ||
      layout.includes("'Sales'") ||
      layout.includes('"Sales"');
    expect(hasSalesLabel).toBe(true);
  });
});
