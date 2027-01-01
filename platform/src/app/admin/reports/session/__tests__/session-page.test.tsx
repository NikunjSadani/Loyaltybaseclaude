/// <reference types="vitest/globals" />
/**
 * Admin Session Report page — App Installed + level-ID columns (owner 2026-11-24, platform-wide).
 *
 *  - SR1: header order User · Role · Mobile · App Installed · <tenant level> ID × 5 · Last Login · months
 *  - SR2: cells — "Yes — Android, iOS" / "Yes" (installed, platform not recorded) / "No", ID codes (multi-rep " | " kept whole, full value on hover), admin blank
 *  - SR3: a payload without the new fields (older API) still renders (no ID columns, App Installed "No", outlets "—")
 *  - SR6: info note says deactivated logins are not listed (owner 2026-12-24)
 *  - SR4: Outlet ID / Outlet Name right after Mobile (owner 2026-12-23) — single, multi ("; "-joined, a comma inside a name stays one entry, full list on hover), staff "—"
 */

import React from 'react'
import { render, screen, within } from '@testing-library/react'
import { vi, describe, it, expect, afterEach } from 'vitest'
import SessionReportPage from '../page'

vi.mock('@/lib/download', () => ({ downloadBlob: vi.fn() }))

const MONTHS = [
  { ym: '2026-10', label: 'Oct 2026' },
  { ym: '2026-11', label: 'Nov 2026' },
]

const PAYLOAD = {
  generatedAt: '2026-11-24T00:00:00.000Z',
  timezone: 'Asia/Kolkata',
  months: MONTHS,
  idHeaders: ['ISR ID', 'SO ID', 'ASM ID', 'SM ID', 'ZH ID'],
  rows: [
    {
      userId: 'u1', name: 'Isha Rep', phone: '9000000001', outletIds: '', outletNames: '', role: 'SALES_ISR',
      appInstalled: true, appPlatforms: ['Android', 'iOS'],
      levelIds: ['I1', 'S1', 'A1', 'M1', 'Z1'],
      lastLoginAt: null, activeDays: { '2026-11': 3 },
    },
    {
      userId: 'u2', name: 'Ravi Retail', phone: '9000000002', role: 'WHOLESALER',
      outletIds: 'BJ20001; BJ20002; BJ20101', outletNames: 'Ravi Main; Ravi Annex, Pune; Ravi East',
      appInstalled: false, appPlatforms: [],
      levelIds: ['I1 | I2', 'S1 | S2', 'A1 | A1', 'M1 | M1', 'Z1 | Z1'],
      lastLoginAt: null, activeDays: {},
    },
    {
      userId: 'u3', name: 'Adi Admin', phone: '9000000003', outletIds: '', outletNames: '', role: 'CLIENT_ADMIN',
      appInstalled: false, appPlatforms: [],
      levelIds: ['', '', '', '', ''],
      lastLoginAt: null, activeDays: {},
    },
  ],
}

function stubFetch(data: unknown) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true, data }), { status: 200 })))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Session Report page — App Installed + level IDs', () => {
  it('SR1: renders the new columns between Mobile and Last Login', async () => {
    stubFetch(PAYLOAD)
    render(<SessionReportPage />)
    await screen.findByText('Isha Rep')
    const headers = screen.getAllByRole('columnheader').map(h => h.textContent)
    expect(headers).toEqual([
      'User', 'Role', 'Mobile', 'Outlet ID', 'Outlet Name', 'App Installed',
      'ISR ID', 'SO ID', 'ASM ID', 'SM ID', 'ZH ID',
      'Last Login', 'Oct 2026', 'Nov 2026',
    ])
  })

  it('SR2: shows install status with platforms and the ID codes per row', async () => {
    stubFetch(PAYLOAD)
    render(<SessionReportPage />)
    const isr = (await screen.findByText('Isha Rep')).closest('tr')!
    const isrCells = within(isr).getAllByRole('cell').map(c => c.textContent)
    expect(isrCells.slice(5, 11)).toEqual(['Yes — Android, iOS', 'I1', 'S1', 'A1', 'M1', 'Z1'])

    const retail = screen.getByText('Ravi Retail').closest('tr')!
    const retailCells = within(retail).getAllByRole('cell')
    expect(retailCells.slice(5, 11).map(c => c.textContent)).toEqual(['No', 'I1 | I2', 'S1 | S2', 'A1 | A1', 'M1 | M1', 'Z1 | Z1'])
    expect(retailCells[6].querySelector('div')?.getAttribute('title')).toBe('I1 | I2')

    const admin = screen.getByText('Adi Admin').closest('tr')!
    expect(within(admin).getAllByRole('cell').slice(5, 11).map(c => c.textContent)).toEqual(['No', '', '', '', '', ''])
  })

  it('SR2b: installed but no recorded platform (seen using the installed app only) → plain "Yes", never "No"', async () => {
    const payload = {
      ...PAYLOAD,
      rows: [
        ...PAYLOAD.rows,
        {
          userId: 'u4', name: 'Seen Only', phone: '9000000004', outletIds: '', outletNames: '', role: 'SALES_SO',
          appInstalled: true, appPlatforms: [],
          levelIds: ['', 'S1', 'A1', 'M1', 'Z1'],
          lastLoginAt: null, activeDays: {},
        },
      ],
    }
    stubFetch(payload)
    render(<SessionReportPage />)
    const row = (await screen.findByText('Seen Only')).closest('tr')!
    const cell = within(row).getAllByRole('cell')[5]
    expect(cell.textContent).toBe('Yes')
    expect(cell.className).toMatch(/text-green-700/)
  })

  it('SR3: an older payload without the new fields still renders', async () => {
    const legacy = {
      generatedAt: PAYLOAD.generatedAt,
      timezone: PAYLOAD.timezone,
      months: MONTHS,
      rows: [{ userId: 'u9', name: 'Old Row', phone: '9', role: 'SSS', lastLoginAt: null, activeDays: {} }],
    }
    stubFetch(legacy)
    render(<SessionReportPage />)
    const row = (await screen.findByText('Old Row')).closest('tr')!
    const headers = screen.getAllByRole('columnheader').map(h => h.textContent)
    expect(headers).toEqual(['User', 'Role', 'Mobile', 'Outlet ID', 'Outlet Name', 'App Installed', 'Last Login', 'Oct 2026', 'Nov 2026'])
    const cells = within(row).getAllByRole('cell').map(c => c.textContent)
    expect(cells.slice(3, 6)).toEqual(['—', '—', 'No'])
  })

  it('SR4: Outlet ID + Outlet Name sit right after Mobile — multi-outlet "; "-joined in one order, staff "—"', async () => {
    stubFetch(PAYLOAD)
    render(<SessionReportPage />)
    const retail = (await screen.findByText('Ravi Retail')).closest('tr')!
    const cells = within(retail).getAllByRole('cell')
    expect(cells.slice(2, 5).map(c => c.textContent)).toEqual([
      '9000000002', 'BJ20001; BJ20002; BJ20101', 'Ravi Main; Ravi Annex, Pune; Ravi East',
    ])
    // The comma inside "Ravi Annex, Pune" does not split it: 3 IDs ↔ 3 names, same positions.
    const ids = cells[3].textContent!.split('; ')
    const names = cells[4].textContent!.split('; ')
    expect(names).toHaveLength(ids.length)
    expect(names[ids.indexOf('BJ20002')]).toBe('Ravi Annex, Pune')
    // Truncated on screen — the full list is on hover.
    expect(cells[3].querySelector('div')?.getAttribute('title')).toBe('BJ20001; BJ20002; BJ20101')
    expect(cells[4].querySelector('div')?.getAttribute('title')).toBe('Ravi Main; Ravi Annex, Pune; Ravi East')

    const isr = screen.getByText('Isha Rep').closest('tr')!
    expect(within(isr).getAllByRole('cell').slice(3, 5).map(c => c.textContent)).toEqual(['—', '—'])
  })

  it('SR5: the on-screen info note explains the outlet columns (order, separator, who is blank — incl. parent logins)', async () => {
    stubFetch(PAYLOAD)
    render(<SessionReportPage />)
    await screen.findByText('Isha Rep')
    const note = screen.getByText(/Outlet ID \/ Outlet Name list every outlet the login operates/)
    expect(note).toHaveTextContent(/the Nth ID is the Nth name/)
    expect(note).toHaveTextContent(/parent \(group-owner\) logins/)
  })

  it('SR6: the on-screen info note says deactivated logins are not listed (owner 2026-12-24, all tenants)', async () => {
    stubFetch(PAYLOAD)
    render(<SessionReportPage />)
    await screen.findByText('Isha Rep')
    expect(screen.getByText(/Outlet ID \/ Outlet Name list every outlet/)).toHaveTextContent(/Deactivated logins are not listed\./)
  })
})
