'use client'

import { useState, useEffect, useRef, useId, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Save, RefreshCw, Plus, Trash2, ListTodo, Layers, TrendingUp, Eye, Tags, X, Smartphone, Clock, Coins, Lock, Fingerprint, FileText } from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { fetchTaskConfig, updateTaskConfig, DEFAULT_TASK_CONFIG, type TaskConfig, type CustomTaskItem } from '@/lib/task-config'
import { getGifsySettings, saveGifsySettings, saveGifsySettingsDetailed, useGifsySettings, refreshGifsySettings } from '@/lib/gifsy-settings'
import { fetchPointsExpiry, savePointsExpiry } from '@/lib/points-expiry'
import { fetchKycSlaTargets, saveKycSlaTargets } from '@/lib/kyc-sla'
import {
  KYC_FIELD_SLA_DEFAULT,
  KYC_GIFSY_SLA_DEFAULT,
  KYC_SLA_MIN_HOURS,
  KYC_SLA_MAX_HOURS,
} from '@/lib/kyc-sla-stage'
import {
  fetchVisibilityCaptureMode,
  saveVisibilityCaptureMode,
  type VisibilityCaptureMode,
  type VisibilityCaptureModeRead,
} from '@/lib/visibility-capture-mode'
import { useAdminSession } from '@/lib/admin-session'
import { useAssumedContext } from '@/lib/use-assumed-context'
import { OtpTemplatesCard } from '@/components/admin/otp-templates-card'
import { NewOutletCutoffCard } from '@/components/admin/new-outlet-cutoff-card'
import { PayoutTrackerRecipientsSection, UNSAVED_TRACKER_MESSAGE } from '@/components/operator/payout-tracker-recipients-section'
import { useUnsavedChangesGuard } from '@/lib/use-unsaved-changes-guard'
import { getStoredUser } from '@/lib/auth-client'
import { useOutletTypeLabels } from '@/lib/platform/use-outlet-type-labels'

interface Settings {
  holdingPeriodDays: number
  otpValidityHours: number
  visibilityGeoRadiusMeters: number
  visibilityLookbackDays: number
  visibilityHashSimilarityThreshold: number
  visibilityExifWindowHours: number
  lowBalanceAlertThreshold: number
  tds194rRate: number
  tds194rThreshold: number
  tds194cRateIndividual: number
  tds194cRateCompany: number
  tdsPanNotFurnishedRate: number
}

interface TierConfig {
  id: string
  partnerClass: string
  tierLevel: number
  tierName: string
  description: string
  upgradeThreshold: number
}

/**
 * Read-only platform-global security config (#101). These come from GET
 * /api/admin/settings, sourced backend-side from the enforced auth constants + env —
 * they are DISPLAY-ONLY here (managed via deployment/env, never edited in this panel).
 */
interface SecurityConfig {
  jwtAccessTtl?: string
  refreshTtlDays?: number
  assumedSessionTtlHours?: number
  otpExpiryMinutes?: number
  maxOtpAttempts?: number
  otpResendWindowHours?: number
  otpMaxResendsPerWindow?: number
}

/**
 * Credits & Payouts config (per-tenant). Editable by GIFSY_ADMIN only. NOTE: this
 * block is stripped from the tenant `/me` settings (operator-only), so it can only
 * be seeded from GET /api/admin/settings — never from the getGifsySettings() cache.
 */
interface CreditsPayoutsConfig {
  monthCutoffDay: number
  safetyCapPoints: number
  safetyCapInr: number
  fourEyesEnabled?: boolean
  notifyEmails: string[]
}

function SettingRow({ label, description, value, onChange, type = 'number', min, max, step, disabled = false, testId }: {
  label: string, description: string, value: number | string, onChange: (v: string) => void,
  type?: string, min?: number, max?: number, step?: number, disabled?: boolean, testId?: string
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-4 border-b border-gray-100 last:border-0">
      <div className="flex-1">
        <p className="text-sm font-medium text-gray-900">{label}</p>
        <p className="text-xs text-gray-500 mt-0.5">{description}</p>
      </div>
      <input data-testid={testId} type={type} value={value} onChange={e => onChange(e.target.value)}
        min={min} max={max} step={step} disabled={disabled}
        className="w-28 text-sm border border-gray-200 rounded px-2 py-1.5 text-right focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)] disabled:bg-gray-50 disabled:text-gray-400 disabled:cursor-not-allowed" />
    </div>
  )
}

/**
 * Segmented pill control with full radiogroup keyboard semantics (SET-L7 a11y):
 *   • role="radiogroup" on the container + role="radio"/aria-checked per option
 *   • roving tabIndex — exactly one option is in the tab order (the roving-focus option);
 *     Arrow/Home/End move keyboard FOCUS among the options (Left/Up = previous,
 *     Right/Down = next, both directions wrap) WITHOUT committing.
 * SELECTION ON ACTIVATION (SET-M1): every consumer of this control auto-saves on change
 * (an optimistic backend write — uniqueness checks, Visibility master, capture mode, UPI).
 * "Selection follows focus" would let a keyboard admin silently flip + persist a money-path
 * toggle just by arrowing to "look". So onChange fires ONLY on activation — click, or
 * Enter/Space on the focused option (native <button> activation) — never on arrow/Home/End.
 * aria-checked reflects the actual COMMITTED value; the roving-focus option may differ from
 * the checked option until activated (the valid ARIA variant for side-effecting controls).
 * DISABLED OPTIONS (SET-G7): an individually disabled option (disabledValues) is skipped by the
 * arrows/Home/End and never holds the roving tab stop — if the checked option is disabled the
 * tab stop moves to the first ENABLED option, so the group always stays keyboard-reachable
 * (unless the WHOLE control is disabled). `describedBy` links explanatory notes (why an option
 * is unavailable) to the group via aria-describedby.
 * Styling, sizes, labels, testIds, and the disabled guard are unchanged. Generic over the
 * option value so it drives both the boolean ON/OFF toggles and the string capture-mode control.
 */
function SegmentedControl<T>({
  options, value, onChange, ariaLabel, disabled = false, disabledValues, size = 'md', testIdFor, describedBy,
}: {
  options: readonly (readonly [string, T])[]
  value: T
  onChange: (v: T) => void
  ariaLabel: string
  disabled?: boolean
  /** Individual options that can't be selected (the rest of the control stays usable). */
  disabledValues?: readonly T[]
  size?: 'sm' | 'md'
  testIdFor?: (label: string) => string | undefined
  /** Space-separated ids of the notes that explain the control (→ aria-describedby). */
  describedBy?: string
}) {
  const isOptionDisabled = (v: T) => disabled || (disabledValues?.includes(v) ?? false)
  const btnRefs = useRef<(HTMLButtonElement | null)[]>([])
  const pad = size === 'sm' ? 'px-3.5 py-1.5 text-xs' : 'px-4 py-2 text-sm'

  // Roving-focus index — which option is keyboard-tabbable / focused. Starts on the
  // committed option and moves with the arrows WITHOUT committing (selection on activation).
  const checkedIndex = Math.max(0, options.findIndex(([, v]) => v === value))
  const [focusIndex, setFocusIndex] = useState(checkedIndex)
  // Re-home the roving stop when the committed value changes underneath (e.g. the post-mount
  // server refresh), so it never lingers on a stale option.
  useEffect(() => { setFocusIndex(checkedIndex) }, [checkedIndex])

  const enabledIndexes = options.flatMap(([, v], i) => (isOptionDisabled(v) ? [] : [i]))
  // The option that actually holds tabIndex=0: the roving index if enabled, else the checked
  // option if enabled, else the first enabled option (whole control disabled → checked).
  const tabStopIndex =
    enabledIndexes.includes(focusIndex) ? focusIndex
      : enabledIndexes.includes(checkedIndex) ? checkedIndex
      : enabledIndexes[0] ?? checkedIndex

  // Move keyboard FOCUS from `from` in direction `dir` (±1, wrapping), skipping disabled
  // options. Does NOT commit / fire onChange. No-op when no option is enabled.
  function moveFocus(from: number, dir: 1 | -1) {
    const n = options.length
    for (let step = 1; step <= n; step++) {
      const i = (((from + dir * step) % n) + n) % n
      if (!isOptionDisabled(options[i][1])) {
        setFocusIndex(i)
        btnRefs.current[i]?.focus()
        return
      }
    }
  }

  // Commit option `index` — fires onChange if it changed. Activation only (click / Enter /
  // Space via native <button>). Respects `disabled` (no commit when disabled).
  function commit(index: number) {
    if (disabled) return
    const [, v] = options[index]
    if (isOptionDisabled(v)) return
    setFocusIndex(index)
    if (v !== value) onChange(v)
  }

  function handleKeyDown(e: ReactKeyboardEvent, index: number) {
    if (disabled) return
    switch (e.key) {
      // Arrow / Home / End move focus only — activation (Enter/Space) commits via onClick.
      case 'ArrowRight':
      case 'ArrowDown': e.preventDefault(); moveFocus(index, 1); break
      case 'ArrowLeft':
      case 'ArrowUp':   e.preventDefault(); moveFocus(index, -1); break
      // Home = first ENABLED option; End = last ENABLED option.
      case 'Home':      e.preventDefault(); moveFocus(options.length - 1, 1); break
      case 'End':       e.preventDefault(); moveFocus(0, -1); break
    }
  }

  return (
    <div
      className="flex bg-gray-100 rounded-lg p-1 gap-1 shrink-0"
      role="radiogroup"
      aria-label={ariaLabel}
      aria-describedby={describedBy || undefined}
    >
      {options.map(([label, val], i) => {
        const checked = value === val
        return (
          <button
            key={label}
            ref={(el) => { btnRefs.current[i] = el }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={i === tabStopIndex ? 0 : -1}
            data-testid={testIdFor?.(label)}
            disabled={isOptionDisabled(val)}
            onClick={() => commit(i)}
            onKeyDown={(e) => handleKeyDown(e, i)}
            className={`${pad} rounded-md font-medium transition-all disabled:opacity-60 disabled:cursor-not-allowed ${
              checked
                ? 'bg-white text-gray-900 shadow-sm border border-gray-200'
                : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            {label}
          </button>
        )
      })}
    </div>
  )
}

/**
 * One row in the Identity & Payout Uniqueness card. `locked` fields (PAN/GST) are DB-enforced
 * golden keys that can never be turned off — they render an "Always on" pill instead of a toggle.
 * Editable fields render a segmented OFF/ON control matching the other toggles on this page.
 */
function UniquenessToggleRow({ label, description, value, onChange, locked = false, disabled = false, disabledValues, note, testId }: {
  label: string, description: string, value: boolean,
  onChange?: (v: boolean) => void, locked?: boolean, disabled?: boolean,
  /** Individual options that can't be selected (e.g. only OFF while a dependency forces ON). */
  disabledValues?: readonly boolean[],
  /** Short explanatory note shown under the description (e.g. why the toggle is disabled). */
  note?: string, testId?: string
}) {
  const descId = useId()
  const noteId = useId()
  return (
    <div className="flex items-start justify-between gap-4 py-3 border-b border-gray-100 last:border-0">
      <div className="flex-1">
        <p className="text-sm font-medium text-gray-900 flex items-center gap-1.5">
          {label}
          {locked && <Lock className="h-3 w-3 text-gray-400" aria-label="Always on" />}
        </p>
        <p id={descId} className="text-xs text-gray-500 mt-0.5">{description}</p>
        {note && (
          <p id={noteId} className="text-xs text-amber-700 mt-1" data-testid={testId ? `${testId}-note` : undefined}>{note}</p>
        )}
      </div>
      {locked ? (
        <span
          data-testid={testId}
          className="text-xs font-semibold text-gray-500 bg-gray-100 border border-gray-200 px-3 py-1.5 rounded-lg shrink-0"
        >
          Always on
        </span>
      ) : (
        <SegmentedControl
          options={[['OFF', false], ['ON', true]] as const}
          value={value}
          onChange={(v) => onChange?.(v)}
          disabled={disabled}
          disabledValues={disabledValues}
          ariaLabel={label}
          // The description + (when shown) the note explaining why the toggle is unavailable.
          describedBy={note ? `${descId} ${noteId}` : descId}
          size="sm"
          testIdFor={(lbl) => (testId ? `${testId}-${lbl.toLowerCase()}` : undefined)}
        />
      )}
    </div>
  )
}

export default function SettingsPage() {
  // Per-tenant outlet-type display names for the Tier Management class headings (Bajaj SSS→"RLP"); Deoleo unchanged.
  const { label: outletTypeLabel } = useOutletTypeLabels()
  // ── Role gate — visibility capture mode toggle is GIFSY_ADMIN-only ──
  const adminSession = useAdminSession()
  const isGifsyAdmin = adminSession.role === 'GIFSY_ADMIN'

  // ── Assumed-tenant signal (shared hook — mirrors the OperatorBanner AF-6 self-heal) ──
  // A GIFSY operator can "assume" a tenant to view its data. While assumed, the
  // PLATFORM-GLOBAL settings cards (Security & Platform Config, Report Recipients,
  // and the holiday-calendar EDIT affordances) operate on the platform, not the viewed
  // tenant, so rendering them editable in tenant context would mislead the operator into
  // thinking they edit that one brand. useAssumedContext() encapsulates the optimistic
  // localStorage seed + server reconcile + the cross-tab 'storage'/'focus' self-heal, so
  // an Exit-to-platform in another tab un-hides these cards here WITHOUT a manual reload
  // (the prior mount-only effect left them stuck-hidden → the "can't find the recipients"
  // pain). Shared with the OperatorBanner's behaviour so the two can never drift.
  const { assumed } = useAssumedContext()

  // Platform (un-assumed) mode: the platform-global cards render/edit ONLY here.
  const platformMode = isGifsyAdmin && !assumed
  // A GIFSY operator assumed into a tenant: the platform-global cards can't be edited
  // here, but rather than vanish silently (a dead-end for an operator who came to edit
  // recipients), we render a lightweight placeholder pointing them back to platform level.
  const assumedGifsy = isGifsyAdmin && assumed

  // Unsaved edits in the daily payout-tracker email recipients → leave-page guard (unload, in-app links, Back).
  const [trackerDirty, setTrackerDirty] = useState(false)
  useUnsavedChangesGuard(trackerDirty, UNSAVED_TRACKER_MESSAGE)
  // useAdminSession's pre-hydration placeholder is CLIENT_ADMIN for every user; mount the tracker card only once the
  // real role is known (both effects run in the same commit), so e.g. an MIS user never fires its request.
  const [sessionReady, setSessionReady] = useState(false)
  useEffect(() => { setSessionReady(true) }, [])

  // ── Read-only Security & Platform Config (#101; GIFSY_ADMIN only) ──
  // Sourced from GET /api/admin/settings (backend reads the enforced auth constants +
  // env). Display-only — no editing here. Only fetched for a Gifsy Admin.
  const [securityConfig, setSecurityConfig] = useState<SecurityConfig | null>(null)

  // ── Credits & Payouts config (per-tenant; caps / month-cutoff / notify emails).
  // Editable by GIFSY_ADMIN only (saveGifsySettings PUTs /v1/admin/settings). Seeded from
  // the same GET /api/admin/settings fetch below, since the operator-only creditsPayouts
  // block is stripped from /me (getGifsySettings() can't provide it). `cpLoaded` gates the
  // Save button so we can never persist the placeholder defaults over the real stored values
  // before the fetch resolves. `cpFourEyes` is round-tripped (no UI — maker-checker is a
  // deferred, not-yet-enforced flag) so a save can't silently flip it. ──
  const [cpCutoffDay,    setCpCutoffDay]    = useState<string>('28')
  const [cpCapPoints,    setCpCapPoints]    = useState<string>('50000')
  const [cpCapInr,       setCpCapInr]       = useState<string>('100000')
  const [cpNotifyEmails, setCpNotifyEmails] = useState<string>('')
  const [cpFourEyes,     setCpFourEyes]     = useState<boolean>(false)
  const [cpLoaded,       setCpLoaded]       = useState(false)
  const [cpSaved,        setCpSaved]        = useState(false)
  const [cpError,        setCpError]        = useState<string | null>(null)

  useEffect(() => {
    if (!isGifsyAdmin) return
    fetch('/api/admin/settings')
      .then((r) => r.json())
      .then((json: { success?: boolean; data?: { settings?: SecurityConfig & { creditsPayouts?: CreditsPayoutsConfig } } }) => {
        if (json?.success && json.data?.settings) {
          setSecurityConfig(json.data.settings)
          // creditsPayouts has no SETTINGS_DEFAULTS entry, so it is ABSENT until first saved.
          // Seed from the stored object when present; otherwise keep the on-screen defaults so
          // the card is usable from scratch. Either way the fetch resolved → unlock Save.
          const cp = json.data.settings.creditsPayouts
          if (cp) {
            setCpCutoffDay(String(cp.monthCutoffDay ?? 28))
            setCpCapPoints(String(cp.safetyCapPoints ?? 50000))
            setCpCapInr(String(cp.safetyCapInr ?? 100000))
            setCpNotifyEmails((cp.notifyEmails ?? []).join(', '))
            setCpFourEyes(cp.fourEyesEnabled ?? false)
          }
          setCpLoaded(true)
        }
      })
      .catch(() => { /* non-fatal — the card simply won't render */ })
  }, [isGifsyAdmin])

  async function handleCreditsPayoutsSave() {
    setCpError(null)
    const cutoff = parseInt(cpCutoffDay, 10)
    const capPts = parseInt(cpCapPoints, 10)
    const capInr = parseInt(cpCapInr, 10)
    if (!Number.isInteger(cutoff) || cutoff < 1 || cutoff > 31) {
      setCpError('Month cutoff day must be a whole number between 1 and 31.'); return
    }
    if (!Number.isInteger(capPts) || capPts < 1) {
      setCpError('Safety cap (points) must be a positive whole number — it is the max a SINGLE outlet row may award.'); return
    }
    if (!Number.isInteger(capInr) || capInr < 1) {
      setCpError('Safety cap (₹) must be a positive whole number — it is the max a SINGLE outlet row may award.'); return
    }
    // Accept a comma / semicolon / whitespace / newline separated list; validate each.
    const emails = cpNotifyEmails.split(/[\s,;]+/).map((e) => e.trim()).filter(Boolean)
    const bad = emails.find((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))
    if (bad) { setCpError(`"${bad}" is not a valid email address.`); return }
    // creditsPayouts is a REPLACE-WHOLE nested key — send every field (incl. the
    // round-tripped fourEyesEnabled) so none are dropped.
    const ok = await saveGifsySettings({
      creditsPayouts: {
        monthCutoffDay:  cutoff,
        safetyCapPoints: capPts,
        safetyCapInr:    capInr,
        fourEyesEnabled: cpFourEyes,
        notifyEmails:    emails,
      },
    })
    if (!ok) { setCpError('Could not save — credit settings can only be changed by a Gifsy Admin.'); return }
    setCpNotifyEmails(emails.join(', ')) // reflect the normalised list
    setCpSaved(true)
    setTimeout(() => setCpSaved(false), 3000)
  }

  const [settings, setSettings] = useState<Settings>({
    holdingPeriodDays: 30, otpValidityHours: 6,
    visibilityGeoRadiusMeters: 50, visibilityLookbackDays: 30, visibilityHashSimilarityThreshold: 90,
    visibilityExifWindowHours: 24, lowBalanceAlertThreshold: 100000,
    tds194rRate: 10, tds194rThreshold: 20000, tds194cRateIndividual: 1,
    tds194cRateCompany: 2, tdsPanNotFurnishedRate: 20,
  })
  const [tiers, setTiers] = useState<TierConfig[]>([
    { id: '1', partnerClass: 'CP_01', tierLevel: 1, tierName: 'Silver',  description: 'Base tier',        upgradeThreshold: 0       },
    { id: '2', partnerClass: 'CP_01', tierLevel: 2, tierName: 'Gold',    description: 'Mid tier',         upgradeThreshold: 500000  },
    { id: '3', partnerClass: 'CP_01', tierLevel: 3, tierName: 'Platinum',description: 'Top tier',         upgradeThreshold: 1500000 },
    { id: '4', partnerClass: 'CP_02', tierLevel: 1, tierName: 'Bronze',  description: 'Base wholesaler',  upgradeThreshold: 0       },
    { id: '5', partnerClass: 'CP_02', tierLevel: 2, tierName: 'Gold',    description: 'Top wholesaler',   upgradeThreshold: 2000000 },
    { id: '6', partnerClass: 'CP_03', tierLevel: 1, tierName: 'Tier 1',  description: 'Base sub-stockist',upgradeThreshold: 0       },
  ])
  const [saving, setSaving] = useState(false)
  const [saved,  setSaved]  = useState(false)

  // ── Pace threshold (per-client, saved via GifsySettings) ──
  // saveGifsySettings PUTs to /v1/admin/settings, which is GIFSY_ADMIN-only — so the field is
  // editable/savable only for GIFSY_ADMIN. For CLIENT_ADMIN/MIS_USER it is read-only (the save
  // would 403); we surface the current value but disable the input + save.
  const [paceThreshold,      setPaceThreshold]      = useState<number>(() => getGifsySettings().paceAmberThreshold ?? 10)
  const [paceThresholdSaved, setPaceThresholdSaved] = useState(false)
  const [paceThresholdError, setPaceThresholdError] = useState<string | null>(null)

  // Keep the displayed value in sync once server settings hydrate (/me → cache).
  useEffect(() => {
    setPaceThreshold(getGifsySettings().paceAmberThreshold ?? 10)
  }, [])

  async function savePaceThreshold() {
    setPaceThresholdError(null)
    const ok = await saveGifsySettings({ paceAmberThreshold: paceThreshold })
    if (!ok) {
      setPaceThresholdError('Could not save — pace threshold can only be changed by a Gifsy Admin.')
      return
    }
    setPaceThresholdSaved(true)
    setTimeout(() => setPaceThresholdSaved(false), 3000)
  }

  // ── Points expiry (per-tenant default; PointExpiryConfig single source of truth) ──
  // The WRITE (PUT /api/admin/settings/points-expiry) is GIFSY_ADMIN-only, so the input +
  // save are editable only for GIFSY_ADMIN. CLIENT_ADMIN/MIS_USER may VIEW the current value
  // (the GET is tenancy:read) but the control is disabled and the save is hidden for them.
  // Blank input = null = never expire. The field holds a STRING so blank ≠ 0.
  const [pointsExpiry,        setPointsExpiry]        = useState<string>('')
  const [pointsExpiryLoaded,  setPointsExpiryLoaded]  = useState(false)
  const [pointsExpirySaved,   setPointsExpirySaved]   = useState(false)
  const [pointsExpiryError,   setPointsExpiryError]   = useState<string | null>(null)

  useEffect(() => {
    fetchPointsExpiry()
      .then(({ pointsExpiryDays }) => setPointsExpiry(pointsExpiryDays == null ? '' : String(pointsExpiryDays)))
      .finally(() => setPointsExpiryLoaded(true))
  }, [])

  async function handlePointsExpirySave() {
    setPointsExpiryError(null)
    const trimmed = pointsExpiry.trim()
    // Blank → never expire (null). Otherwise require a positive integer.
    let value: number | null
    if (trimmed === '') {
      value = null
    } else {
      const n = Number(trimmed)
      if (!Number.isInteger(n) || n < 1) {
        setPointsExpiryError('Enter a whole number of days ≥ 1, or leave blank for never.')
        return
      }
      value = n
    }
    const ok = await savePointsExpiry(value)
    if (!ok) {
      setPointsExpiryError('Could not save — points expiry can only be changed by a Gifsy Admin.')
      return
    }
    setPointsExpirySaved(true)
    setTimeout(() => setPointsExpirySaved(false), 3000)
  }

  // ── KYC SLA targets (per-tenant; two business-hours clocks) ──
  // The single `slaTargetHours` (48) is REPLACED by two per-tenant targets:
  //   • FIELD SLA (`fieldSlaTargetHours`, default 24) — submission → the KYC reaching Gifsy
  //     (owned by the sales chain).
  //   • GIFSY SLA (`gifsySlaTargetHours`, default 96) — latest PENDING_GIFSY entry → decision
  //     (owned by Gifsy final approval).
  // Both round-trip via GET/PUT /api/admin/settings (the generic settings upsert). The WRITE is
  // GIFSY_ADMIN-only (settings PUT enforces tenancy:write + Gifsy-Admin), so the inputs + save are
  // editable only for GIFSY_ADMIN; CLIENT_ADMIN/MIS_USER may VIEW (the GET is tenancy:read) but the
  // controls are disabled and the save is hidden. Held as STRINGs so typing works; parsed +
  // bound-checked on save. `kycSlaLoaded` gates the inputs + save so we can never persist the
  // placeholder defaults over the real stored values before the fetch resolves.
  const [fieldSlaHours,     setFieldSlaHours]     = useState<string>(String(KYC_FIELD_SLA_DEFAULT))
  const [gifsySlaHours,     setGifsySlaHours]     = useState<string>(String(KYC_GIFSY_SLA_DEFAULT))
  const [kycSlaLoaded,      setKycSlaLoaded]      = useState(false)
  const [kycSlaSaved,       setKycSlaSaved]       = useState(false)
  const [kycSlaError,       setKycSlaError]       = useState<string | null>(null)

  useEffect(() => {
    fetchKycSlaTargets()
      .then((t) => { setFieldSlaHours(String(t.fieldHrs)); setGifsySlaHours(String(t.gifsyHrs)) })
      .finally(() => setKycSlaLoaded(true))
  }, [])

  async function handleKycSlaSave() {
    setKycSlaError(null)
    const field = Number(fieldSlaHours.trim())
    const gifsy = Number(gifsySlaHours.trim())
    const inBounds = (n: number) => Number.isInteger(n) && n >= KYC_SLA_MIN_HOURS && n <= KYC_SLA_MAX_HOURS
    if (!inBounds(field) || !inBounds(gifsy)) {
      setKycSlaError(`Enter a whole number of business hours between ${KYC_SLA_MIN_HOURS} and ${KYC_SLA_MAX_HOURS} for each SLA.`)
      return
    }
    const ok = await saveKycSlaTargets({ fieldHrs: field, gifsyHrs: gifsy })
    if (!ok) {
      setKycSlaError('Could not save — the KYC SLA targets can only be changed by a Gifsy Admin.')
      return
    }
    setKycSlaSaved(true)
    setTimeout(() => setKycSlaSaved(false), 3000)
  }


  // ── Conversion rate (per-tenant; Points→₹). saveGifsySettings PUTs /v1/admin/settings
  // (GIFSY_ADMIN-only), so editable only for GIFSY_ADMIN. Held as a STRING so decimal typing
  // works; parsed + validated on save. The backend read-layer floor is MIN_RATE = 0.005 — a
  // value below that is silently ignored server-side, so the UI blocks it. ──
  const [conversionRate,      setConversionRate]      = useState<string>(() => String(getGifsySettings().pointsConversionRate ?? 1))
  const [conversionRateSaved, setConversionRateSaved] = useState(false)
  const [conversionRateError, setConversionRateError] = useState<string | null>(null)

  // Keep the displayed value in sync once server settings hydrate (/me → cache).
  useEffect(() => {
    setConversionRate(String(getGifsySettings().pointsConversionRate ?? 1))
  }, [])

  async function handleConversionRateSave() {
    setConversionRateError(null)
    const raw = Number(conversionRate.trim())
    // Floor: reject anything below MIN_RATE (0.005) — the backend read-layer silently ignores
    // a smaller rate and keeps the default, which would make a "save" look successful yet do
    // nothing. Ceiling: reject absurd values (fat-finger / pasted phone number).
    if (!Number.isFinite(raw) || raw < 0.005 || raw > 100000) {
      setConversionRateError('Enter a conversion rate between 0.005 and 100000 (e.g. 1 means 1 point = ₹1).')
      return
    }
    // Snap to the centi grid the money path actually enforces (it snapshots the rate as
    // Math.round(rate*100) centi-units). Persisting + displaying the snapped value keeps the
    // shown rate identical to the rate redemptions will use — no silent display/enforce drift.
    const n = Math.round(raw * 100) / 100
    setConversionRate(String(n))
    const ok = await saveGifsySettings({ pointsConversionRate: n })
    if (!ok) {
      setConversionRateError('Could not save — the conversion rate can only be changed by a Gifsy Admin.')
      return
    }
    setConversionRateSaved(true)
    setTimeout(() => setConversionRateSaved(false), 3000)
  }

  // ── Visibility module master switch (per-tenant; saved via GifsySettings) ──
  // Like the pace threshold, saveGifsySettings PUTs to /v1/admin/settings (GIFSY_ADMIN-only),
  // so the control is editable only for GIFSY_ADMIN. Default OFF — treat missing as OFF.
  const [visibilityEnabled,      setVisibilityEnabled]      = useState<boolean>(() => getGifsySettings().visibilityEnabled === true)
  const [visibilityEnabledSaved, setVisibilityEnabledSaved] = useState(false)
  const [visibilityEnabledError, setVisibilityEnabledError] = useState<string | null>(null)

  // Keep the displayed value in sync once server settings hydrate (/me → cache).
  useEffect(() => {
    setVisibilityEnabled(getGifsySettings().visibilityEnabled === true)
  }, [])

  async function handleVisibilityEnabledChange(next: boolean) {
    setVisibilityEnabledError(null)
    const previous = visibilityEnabled
    setVisibilityEnabled(next) // optimistic
    const ok = await saveGifsySettings({ visibilityEnabled: next })
    if (!ok) {
      setVisibilityEnabled(previous) // revert
      setVisibilityEnabledError('Could not save — the Visibility module can only be changed by a Gifsy Admin.')
      return
    }
    setVisibilityEnabledSaved(true)
    setTimeout(() => setVisibilityEnabledSaved(false), 3000)
  }

  // ── KYC GSTIN requirement toggle (per-tenant; saved via GifsySettings) ──
  // Like the visibility switch, saveGifsySettings PUTs to /v1/admin/settings (GIFSY_ADMIN-only),
  // so the control is editable only for GIFSY_ADMIN. Default ON (GSTIN compulsory) — treat
  // missing as ON (gate with `!== false`, never `=== true`).
  const [kycGstinRequired,      setKycGstinRequired]      = useState<boolean>(() => getGifsySettings().kycGstinRequired !== false)
  const [kycGstinRequiredSaved, setKycGstinRequiredSaved] = useState(false)
  const [kycGstinRequiredError, setKycGstinRequiredError] = useState<string | null>(null)

  // Keep the displayed value in sync once server settings hydrate (/me → cache).
  useEffect(() => {
    setKycGstinRequired(getGifsySettings().kycGstinRequired !== false)
  }, [])

  async function handleKycGstinRequiredChange(next: boolean) {
    setKycGstinRequiredError(null)
    const previous = kycGstinRequired
    setKycGstinRequired(next) // optimistic
    const ok = await saveGifsySettings({ kycGstinRequired: next })
    if (!ok) {
      setKycGstinRequired(previous) // revert
      setKycGstinRequiredError('Could not save — the GSTIN requirement can only be changed by a Gifsy Admin.')
      return
    }
    setKycGstinRequiredSaved(true)
    setTimeout(() => setKycGstinRequiredSaved(false), 3000)
  }

  // ── salesApp toggles: UPI collection + UPI manual entry (per-tenant; saved via GifsySettings) ──
  // Like the visibility switch, saveGifsySettings PUTs to /v1/admin/settings (GIFSY_ADMIN-only),
  // so the controls are editable only for GIFSY_ADMIN. Default OFF — treat missing as OFF.
  // salesApp is ONE REPLACE-WHOLE nested key shared by BOTH toggles, so every save MUST send the
  // COMPLETE salesApp object merged onto the freshest cache — and the two toggles share ONE
  // in-flight guard: two overlapping wholesale PUTs could otherwise clobber each other's field.
  // Displayed state is driven from the REACTIVE settings source (useGifsySettings) plus a
  // transient optimistic override while a save is pending; both controls stay disabled until
  // the first server refresh after mount completes, so an admin can't save on a stale cache.
  // AFTER a save there is deliberately NO refresh: the server caches settings per instance for
  // 5 minutes, so a post-save GET can land on another instance and serve the PRE-save snapshot
  // — reverting both the displayed toggle and the uniquenessPolicyStored save base. The local
  // update in saveGifsySettingsDetailed (which re-derives the enforced policy) is authoritative.
  const gifsySettings = useGifsySettings()
  const [salesAppReady,      setSalesAppReady]      = useState(false)
  const [salesAppSaving,     setSalesAppSaving]     = useState(false)
  const salesAppSavingRef = useRef(false)
  const [salesAppOptimistic, setSalesAppOptimistic] = useState<{ upiEnabled?: boolean; upiManualEntry?: boolean }>({})
  const [upiEnabledSaved,     setUpiEnabledSaved]     = useState(false)
  const [upiEnabledError,     setUpiEnabledError]     = useState<string | null>(null)
  const [upiManualEntrySaved, setUpiManualEntrySaved] = useState(false)
  const [upiManualEntryError, setUpiManualEntryError] = useState<string | null>(null)
  // a11y: ids of the explanatory notes / errors linked to each control via aria-describedby.
  const upiEnabledNoteId      = useId()
  const upiEnabledErrorId     = useId()
  const upiManualNeedsUniqId  = useId()
  const upiManualNoteId       = useId()
  const upiManualErrorId      = useId()

  useEffect(() => {
    let alive = true
    // The editor must start from the LATEST saved values — bypass the 5-min read cache.
    refreshGifsySettings({ force: true })
      .catch(() => { /* keep the cached values */ })
      .finally(() => { if (alive) setSalesAppReady(true) })
    return () => { alive = false }
  }, [])

  const upiEnabled     = salesAppOptimistic.upiEnabled     ?? (gifsySettings.salesApp?.upiEnabled === true)
  const upiManualEntry = salesAppOptimistic.upiManualEntry ?? (gifsySettings.salesApp?.upiManualEntry === true)

  async function saveSalesAppField(
    field: 'upiEnabled' | 'upiManualEntry',
    next: boolean,
    setError: (e: string | null) => void,
    setSaved: (v: boolean) => void,
    fallbackErrorMsg: string,
  ) {
    if (salesAppSavingRef.current || !salesAppReady) return // shared in-flight guard
    salesAppSavingRef.current = true
    setSalesAppSaving(true)
    setError(null)
    setSalesAppOptimistic({ [field]: next }) // optimistic
    try {
      const res = await saveGifsySettingsDetailed({
        salesApp: { ...getGifsySettings().salesApp, [field]: next },
      })
      if (!res.ok) {
        // Show the server's reason (e.g. "Turn on UPI ID uniqueness first"); the fixed copy is
        // only a fallback for a failure with no message. The optimistic override is dropped
        // below → the control reverts to the cache value.
        setError(res.error || fallbackErrorMsg)
        return
      }
      // No post-save refresh (see above) — the local cache update is authoritative.
      setSaved(true)
      setTimeout(() => setSaved(false), 3000)
    } finally {
      setSalesAppOptimistic({})
      salesAppSavingRef.current = false
      setSalesAppSaving(false)
    }
  }

  function handleUpiEnabledChange(next: boolean) {
    void saveSalesAppField('upiEnabled', next, setUpiEnabledError, setUpiEnabledSaved,
      'Could not save — UPI collection can only be changed by a Gifsy Admin.')
  }

  function handleUpiManualEntryChange(next: boolean) {
    // Manual entry can only be turned ON once UPI ID uniqueness is STORED on (turning OFF is
    // always allowed). The ON option is also disabled in the UI; this is the handler-level guard.
    if (next && !storedUpiUniqueness()) {
      setUpiManualEntryError('Turn on UPI ID uniqueness first.')
      return
    }
    void saveSalesAppField('upiManualEntry', next, setUpiManualEntryError, setUpiManualEntrySaved,
      'Could not save — UPI manual entry can only be changed by a Gifsy Admin.')
  }

  // ── Identity & payout uniqueness policy (per-tenant; saved via GifsySettings) ──
  // saveGifsySettings PUTs to /v1/admin/settings (GIFSY_ADMIN-only), so the toggles are editable
  // only for GIFSY_ADMIN. `uniquenessPolicy` is a REPLACE-WHOLE nested key — every save MUST send
  // the COMPLETE {gst,phone,bank,upi} object, so a single-field save can't reset the siblings to
  // their defaults. `gst` is kept true on every save: PAN + GST are hard DB-enforced golden keys
  // regardless of the flag (backend isFieldEnforced), so the flag is informational and the UI
  // shows them locked. Only phone/bank/upi are the real, policy-gated toggles.
  //
  // SET-H2 FIX: the card is driven from the REACTIVE settings source (useGifsySettings), and each
  // toggle MERGES its one changed field onto the FRESHEST known policy (getGifsySettings() = the
  // synchronous write-through cache) — never a one-time local snapshot copied at mount. On a
  // KYC-enforcement path a stale snapshot could otherwise wholesale-overwrite the server policy and
  // silently flip a sibling field's uniqueness check OFF. A `savingUniq` in-flight guard prevents
  // two rapid toggles from racing two overlapping wholesale saves that clobber each other.
  //
  // STORED vs DERIVED: the server returns both `uniquenessPolicyStored` (what was saved) and
  // `uniquenessPolicy` (the ENFORCED value — upi forced true while salesApp.upiManualEntry is on).
  // The card DISPLAYS and SAVES from the STORED policy only — never the derived one — so a save
  // can never persist the derived upi=true (which would silently survive turning manual entry off).
  const UNIQ_DEFAULT = { gst: true, phone: true, bank: false, upi: false }
  const uniqPolicy = { ...UNIQ_DEFAULT, ...(gifsySettings.uniquenessPolicyStored ?? gifsySettings.uniquenessPolicy) }
  const [uniqPolicySaved, setUniqPolicySaved] = useState(false)
  const [uniqPolicyError, setUniqPolicyError] = useState<string | null>(null)
  const [savingUniq,      setSavingUniq]      = useState(false)

  /** STORED upi uniqueness from the freshest (synchronous) cache. */
  function storedUpiUniqueness(): boolean {
    const s = getGifsySettings()
    return (s.uniquenessPolicyStored ?? s.uniquenessPolicy)?.upi === true
  }

  async function handleUniqPolicyChange(field: 'phone' | 'bank' | 'upi', next: boolean) {
    if (savingUniq) return // in-flight guard: no overlapping wholesale saves
    // UPI uniqueness is enforced automatically while UPI Manual Entry is on — only its OFF option
    // is disabled in the UI (ON stays selectable so an admin can repair an invalid stored state:
    // manual entry ON + stored upi OFF; the server always allows a upi-ON write). This is the
    // handler-level guard (also blocks any upi change during a salesApp save).
    if (field === 'upi' && ((upiManualEntry && !next) || salesAppSaving)) return
    setUniqPolicyError(null)
    // Merge the single changed field onto the FRESHEST known STORED policy (the synchronous
    // cache), never a stale local snapshot nor the derived value — so a sibling field's setting can
    // never be silently reverted. gst stays true (PAN + GST are DB-enforced golden keys regardless
    // of the flag). REPLACE-WHOLE.
    const cached = getGifsySettings()
    const freshest = { ...UNIQ_DEFAULT, ...(cached.uniquenessPolicyStored ?? cached.uniquenessPolicy) }
    const updated = { ...freshest, [field]: next, gst: true }
    setSavingUniq(true)
    try {
      const res = await saveGifsySettingsDetailed({ uniquenessPolicy: updated })
      if (!res.ok) {
        // Server reason first (e.g. "Turn off UPI Manual Entry first"); fixed copy as fallback.
        setUniqPolicyError(res.error || 'Could not save — the uniqueness policy can only be changed by a Gifsy Admin.')
        return
      }
      // No post-save refresh: a GET can hit another instance's 5-minute settings cache and
      // revert the stored policy (the save base). saveGifsySettingsDetailed already updated
      // the cache with the saved STORED policy + the re-derived enforced one.
      setUniqPolicySaved(true)
      setTimeout(() => setUniqPolicySaved(false), 3000)
    } finally {
      setSavingUniq(false)
    }
  }

  // ── Outlet Programs & Categories allow-lists (per-tenant; saved via GifsySettings) ──
  // Like the pace threshold / visibility switch, saveGifsySettings PUTs to /v1/admin/settings
  // (GIFSY_ADMIN-only), so editing is enabled only for GIFSY_ADMIN. Saved as whole arrays
  // (REPLACE-WHOLE). The backend default-guards an empty list, but we also block an empty save
  // in the UI so a tenant never accidentally clears the allowed values.
  const DEFAULT_OUTLET_PROGRAMS   = ['Trade Loyalty', 'Gold Programme']
  const DEFAULT_OUTLET_CATEGORIES = ['Premium', 'Standard', 'Economy']

  const [outletPrograms,   setOutletPrograms]   = useState<string[]>(
    () => getGifsySettings().outletPrograms   ?? DEFAULT_OUTLET_PROGRAMS,
  )
  const [outletCategories, setOutletCategories] = useState<string[]>(
    () => getGifsySettings().outletCategories ?? DEFAULT_OUTLET_CATEGORIES,
  )
  const [newProgram,         setNewProgram]         = useState('')
  const [newCategory,        setNewCategory]        = useState('')
  const [outletListsSaved,   setOutletListsSaved]   = useState(false)
  const [outletListsError,   setOutletListsError]   = useState<string | null>(null)

  // Keep the displayed lists in sync once server settings hydrate (/me → cache).
  useEffect(() => {
    const s = getGifsySettings()
    setOutletPrograms(s.outletPrograms     ?? DEFAULT_OUTLET_PROGRAMS)
    setOutletCategories(s.outletCategories ?? DEFAULT_OUTLET_CATEGORIES)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function flashOutletListsSaved() {
    setOutletListsSaved(true)
    setTimeout(() => setOutletListsSaved(false), 3000)
  }

  // Persist a whole list to the server with optimistic update + revert-on-failure.
  async function persistOutletList(
    which: 'programs' | 'categories',
    next: string[],
    prev: string[],
  ) {
    setOutletListsError(null)
    if (which === 'programs') setOutletPrograms(next); else setOutletCategories(next) // optimistic
    const ok = which === 'programs'
      ? await saveGifsySettings({ outletPrograms: next })
      : await saveGifsySettings({ outletCategories: next })
    if (!ok) {
      if (which === 'programs') setOutletPrograms(prev); else setOutletCategories(prev) // revert
      setOutletListsError('Could not save — these lists can only be changed by a Gifsy Admin.')
      return
    }
    flashOutletListsSaved()
  }

  function addProgram() {
    const t = newProgram.trim()
    if (!t || outletPrograms.includes(t)) return
    setNewProgram('')
    void persistOutletList('programs', [...outletPrograms, t], outletPrograms)
  }
  function removeProgram(value: string) {
    if (outletPrograms.length <= 1) {
      setOutletListsError('At least one program must remain.')
      return
    }
    void persistOutletList('programs', outletPrograms.filter((p) => p !== value), outletPrograms)
  }
  function addCategory() {
    const t = newCategory.trim()
    if (!t || outletCategories.includes(t)) return
    setNewCategory('')
    void persistOutletList('categories', [...outletCategories, t], outletCategories)
  }
  function removeCategory(value: string) {
    if (outletCategories.length <= 1) {
      setOutletListsError('At least one category must remain.')
      return
    }
    void persistOutletList('categories', outletCategories.filter((c) => c !== value), outletCategories)
  }

  // ── Visibility capture mode (GIFSY_ADMIN-only) ──
  // null = still reading; 'UNKNOWN' = the read failed → the control is NOT shown (no saving a guessed mode).
  const [captureMode,      setCaptureMode]      = useState<VisibilityCaptureModeRead | null>(null)
  const [captureModeLoading, setCaptureModeLoading] = useState(false)
  const [captureModeError,   setCaptureModeError]   = useState<string | null>(null)
  const [captureModeSaved,   setCaptureModeSaved]   = useState(false)
  const [captureModeAttempt, setCaptureModeAttempt] = useState(0)

  useEffect(() => {
    if (!isGifsyAdmin) return
    let cancelled = false
    setCaptureMode(null)
    fetchVisibilityCaptureMode().then((m) => { if (!cancelled) setCaptureMode(m) })
    return () => { cancelled = true }
  }, [isGifsyAdmin, captureModeAttempt])

  async function handleCaptureModeChange(newMode: VisibilityCaptureMode) {
    // Never save over a mode we could not read (the control is hidden then; this is the belt-and-braces check).
    if (captureMode !== 'PHOTO_APPROVAL' && captureMode !== 'AMOUNT_UPLOAD') return
    // Optimistic update
    setCaptureMode(newMode)
    setCaptureModeError(null)
    setCaptureModeLoading(true)
    try {
      await saveVisibilityCaptureMode(newMode)
      setCaptureModeSaved(true)
      setTimeout(() => setCaptureModeSaved(false), 3000)
    } catch (err) {
      setCaptureModeError(err instanceof Error ? err.message : 'Failed to save')
      // Revert optimistic update on failure
      const previous = newMode === 'PHOTO_APPROVAL' ? 'AMOUNT_UPLOAD' : 'PHOTO_APPROVAL'
      setCaptureMode(previous)
    } finally {
      setCaptureModeLoading(false)
    }
  }

  // ── Task configuration ──
  const [taskConfig,    setTaskConfig]    = useState<TaskConfig | null>(null)
  const [taskSaved,     setTaskSaved]     = useState(false)
  const [newCustomTask, setNewCustomTask] = useState<{
    title: string; subtitle: string; priority: 'high' | 'medium' | 'low'; startsAt: string; endsAt: string
  }>({ title: '', subtitle: '', priority: 'medium', startsAt: '', endsAt: '' })

  useEffect(() => { fetchTaskConfig().then(setTaskConfig) }, [])

  function flashSaved() {
    setTaskSaved(true)
    setTimeout(() => setTaskSaved(false), 2000)
  }

  async function addCustomTask() {
    if (!newCustomTask.title.trim() || !taskConfig) return
    const item: CustomTaskItem = {
      id: `c-${Date.now()}`,
      title:    newCustomTask.title,
      subtitle: newCustomTask.subtitle,
      priority: newCustomTask.priority,
      ...(newCustomTask.startsAt ? { startsAt: newCustomTask.startsAt } : {}),
      ...(newCustomTask.endsAt   ? { endsAt:   newCustomTask.endsAt   } : {}),
    }
    const updated = { ...taskConfig, customTaskItems: [...taskConfig.customTaskItems, item] }
    setTaskConfig(updated)
    setNewCustomTask({ title: '', subtitle: '', priority: 'medium', startsAt: '', endsAt: '' })
    await updateTaskConfig(updated)
    flashSaved()
  }

  async function removeCustomTask(id: string) {
    if (!taskConfig) return
    const updated = { ...taskConfig, customTaskItems: taskConfig.customTaskItems.filter((t) => t.id !== id) }
    setTaskConfig(updated)
    await updateTaskConfig(updated)
    flashSaved()
  }

  const set = (key: keyof Settings) => (val: string) =>
    setSettings(prev => ({ ...prev, [key]: parseFloat(val) || 0 }))

  const handleSave = async () => {
    setSaving(true)
    try {
      await fetch('/api/admin/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      })
      setSaved(true)
      setTimeout(() => setSaved(false), 3000)
    } finally {
      setSaving(false)
    }
  }

  // Partner class → its outlet-type CODE + the current hardcoded heading (kept as the fallback).
  const classLabels: Record<string, string> = {
    CP_01: outletTypeLabel('SSS', 'SSS'),
    CP_02: outletTypeLabel('WHOLESALER', 'Wholesaler'),
    CP_03: outletTypeLabel('SUB_STOCKIST', 'Sub-stockist'),
  }

  return (
    <div className="p-6 space-y-6 max-w-4xl">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-[#1A1A2E]">Platform Settings</h1>
          <p className="text-sm text-gray-500 mt-1">All configuration changes take effect immediately</p>
        </div>
        <Button onClick={handleSave} disabled={saving} className="bg-[var(--brand-primary)] hover:bg-[#a00d24] text-white">
          {saving ? <><RefreshCw className="h-4 w-4 mr-2 animate-spin" />Saving...</> : saved ? '✓ Saved' : <><Save className="h-4 w-4 mr-2" />Save Changes</>}
        </Button>
      </div>

      {/* Program Settings */}
      <Card>
        <CardHeader><CardTitle className="text-base">Program Settings</CardTitle><CardDescription>Core loyalty program configuration</CardDescription></CardHeader>
        <CardContent>
          <SettingRow label="Points Holding Period (days)" description="Days before locked points become redeemable. Applies as default; can be overridden per scheme." value={settings.holdingPeriodDays} onChange={set('holdingPeriodDays')} min={0} max={365} />
          <SettingRow label="OTP Validity (hours)" description="How long an OTP remains valid after being sent." value={settings.otpValidityHours} onChange={set('otpValidityHours')} min={1} max={24} />
        </CardContent>
      </Card>

      {/* ── Security & Platform Config (read-only; platform mode only — hidden while assumed) ── */}
      {platformMode && securityConfig && (
        <Card data-testid="security-config-card">
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <Lock className="h-4 w-4 text-[var(--brand-primary)]" /> Security &amp; Platform Config
            </CardTitle>
            <CardDescription className="mt-1">
              Platform-global security parameters enforced by the backend. These are
              managed via deployment/env and are <strong>not editable here</strong>.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="divide-y divide-gray-100">
              {[
                { label: 'Access token lifetime',        value: securityConfig.jwtAccessTtl,                            testId: 'sec-jwt-ttl' },
                { label: 'Refresh token lifetime (days)', value: securityConfig.refreshTtlDays,                          testId: 'sec-refresh-ttl' },
                { label: 'Assumed session lifetime (hours)', value: securityConfig.assumedSessionTtlHours,               testId: 'sec-assumed-ttl' },
                { label: 'OTP validity (minutes)',       value: securityConfig.otpExpiryMinutes,                        testId: 'sec-otp-expiry' },
                { label: 'Max OTP attempts',             value: securityConfig.maxOtpAttempts,                          testId: 'sec-otp-attempts' },
                { label: 'OTP resend window (hours)',    value: securityConfig.otpResendWindowHours,                    testId: 'sec-otp-window' },
                { label: 'Max OTP resends per window',   value: securityConfig.otpMaxResendsPerWindow,                  testId: 'sec-otp-max-resends' },
              ].map((row) => (
                <div key={row.label} className="flex items-center justify-between gap-4 py-3">
                  <span className="text-sm text-gray-600">{row.label}</span>
                  <span
                    data-testid={row.testId}
                    className="text-sm font-mono font-medium text-gray-500 bg-gray-50 border border-gray-200 rounded px-2 py-1"
                  >
                    {row.value ?? '—'}
                  </span>
                </div>
              ))}
            </div>
            <p className="text-xs text-gray-400 mt-3">
              Platform-global — managed via deployment/env, not editable here.
            </p>
          </CardContent>
        </Card>
      )}

      {/* ── Security & Platform Config — PLACEHOLDER while assumed (don't vanish silently) ── */}
      {assumedGifsy && (
        <Card data-testid="security-config-placeholder">
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <Lock className="h-4 w-4 text-[var(--brand-primary)]" /> Security &amp; Platform Config
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-gray-500">
              Platform security settings — exit the tenant to view/manage.
            </p>
          </CardContent>
        </Card>
      )}

      {/* ── OTP SMS templates (B11) — per-tenant, so only for a GIFSY_ADMIN assumed into a tenant
          (the settings PUT writes the assumed tenant's program_settings row; audited). ── */}
      {assumedGifsy && <OtpTemplatesCard />}

      {/* KYC SLA */}
      <Card data-testid="kyc-sla-card">
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-base">KYC SLA Configuration</CardTitle>
              <CardDescription className="mt-1">
                KYC turnaround is tracked as <strong>two</strong> business-hours clocks (Gifsy KPI).
                The <strong>Field SLA</strong> covers submission until the KYC reaches Gifsy (the
                sales chain&apos;s stage); the <strong>Gifsy SLA</strong> covers Gifsy&apos;s final
                approval, restarting from the latest time the KYC enters the Gifsy queue. Both count{' '}
                <strong>business hours (Mon–Fri, excluding the national holiday calendar)</strong> —
                weekends and national holidays don&apos;t count against the target. Breaches are
                flagged on the KPI dashboard. This is a Gifsy-operated setting — only a Gifsy Admin
                can change it.
              </CardDescription>
            </div>
            {isGifsyAdmin && (
              <button
                data-testid="kyc-sla-save"
                onClick={handleKycSlaSave}
                disabled={!kycSlaLoaded}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all shrink-0 ${
                  kycSlaSaved
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : 'bg-[var(--brand-primary)] text-white hover:bg-[var(--brand-primary-dark)] disabled:opacity-50 disabled:cursor-not-allowed'
                }`}
              >
                {kycSlaSaved ? '✓ Saved' : <><Save className="h-3.5 w-3.5" /> Save</>}
              </button>
            )}
          </div>
        </CardHeader>
        <CardContent>
          <SettingRow
            label="Field SLA (business hours)"
            description="Maximum business hours from KYC submission until it reaches Gifsy — the sales chain's stage (SO/ASM/RSM approvals). Weekends and national holidays are excluded automatically. Breaches are flagged in the KPI dashboard."
            type="number"
            value={fieldSlaHours}
            onChange={(v) => setFieldSlaHours(v)}
            min={KYC_SLA_MIN_HOURS}
            max={KYC_SLA_MAX_HOURS}
            disabled={!isGifsyAdmin || !kycSlaLoaded}
            testId="kyc-sla-field-input"
          />
          <SettingRow
            label="Gifsy SLA (business hours)"
            description="Maximum business hours for Gifsy's final approval, measured from the latest time the KYC entered the Gifsy queue (the clock restarts on re-entry). Weekends and national holidays are excluded automatically. Breaches are flagged in the KPI dashboard."
            type="number"
            value={gifsySlaHours}
            onChange={(v) => setGifsySlaHours(v)}
            min={KYC_SLA_MIN_HOURS}
            max={KYC_SLA_MAX_HOURS}
            disabled={!isGifsyAdmin || !kycSlaLoaded}
            testId="kyc-sla-gifsy-input"
          />
          {!isGifsyAdmin && (
            <p className="text-xs text-gray-400 mt-2">
              The KYC SLA targets are a Gifsy-operated setting — only a Gifsy Admin can change them.
            </p>
          )}
          {kycSlaError && (
            <p className="text-xs text-red-600 mt-2">{kycSlaError}</p>
          )}
        </CardContent>
      </Card>


      {/* Visibility Duplicate Detection */}
      <Card>
        <CardHeader><CardTitle className="text-base">Visibility Duplicate Detection</CardTitle><CardDescription>Thresholds for automated fraud detection on visibility uploads</CardDescription></CardHeader>
        <CardContent>
          <SettingRow label="Geo-proximity Radius (metres)" description="Uploads within this radius of an existing approved submission for the same outlet are flagged." value={settings.visibilityGeoRadiusMeters} onChange={set('visibilityGeoRadiusMeters')} min={10} max={500} />
          <SettingRow label="Geo Lookback Window (days)" description="How far back to check for existing submissions in the geo-proximity check." value={settings.visibilityLookbackDays} onChange={set('visibilityLookbackDays')} min={1} max={365} />
          <SettingRow label="Hash Similarity Threshold (%)" description="Perceptual hash similarity above this threshold flags the image as a suspected duplicate." value={settings.visibilityHashSimilarityThreshold} onChange={set('visibilityHashSimilarityThreshold')} min={50} max={100} />
          <SettingRow label="EXIF Timestamp Window (hours)" description="Maximum acceptable difference between EXIF capture time and upload time." value={settings.visibilityExifWindowHours} onChange={set('visibilityExifWindowHours')} min={1} max={72} />
        </CardContent>
      </Card>

      {/* ── Visibility Module master switch (per-tenant) ── */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <Eye className="h-4 w-4 text-[var(--brand-primary)]" /> Visibility Module
              </CardTitle>
              <CardDescription className="mt-1">
                Master on/off switch for the Visibility module for this tenant. When OFF, all
                visibility capture/approval/upload surfaces are hidden and the API rejects
                visibility actions for this tenant. This is a Gifsy-operated setting — only a
                Gifsy Admin can change it.
              </CardDescription>
            </div>
            {visibilityEnabledSaved && (
              <span className="text-xs font-semibold text-emerald-600 bg-emerald-50 border border-emerald-200 px-3 py-1.5 rounded-lg shrink-0">
                ✓ Saved
              </span>
            )}
          </div>
        </CardHeader>
        <CardContent>
          <div className="flex items-center gap-3">
            {/* Segmented ON/OFF control */}
            <SegmentedControl
              options={[['OFF', false], ['ON', true]] as const}
              value={visibilityEnabled}
              onChange={handleVisibilityEnabledChange}
              disabled={!isGifsyAdmin}
              ariaLabel="Visibility module"
            />
          </div>
          {!isGifsyAdmin && (
            <p className="text-xs text-gray-400 mt-2">
              The Visibility module is a Gifsy-operated setting — only a Gifsy Admin can change it.
            </p>
          )}
          {visibilityEnabledError && (
            <p className="text-xs text-red-600 mt-2">{visibilityEnabledError}</p>
          )}
        </CardContent>
      </Card>

      {/* ── Require GSTIN for KYC (per-tenant) ── */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <FileText className="h-4 w-4 text-[var(--brand-primary)]" /> Require GSTIN for KYC
              </CardTitle>
              <CardDescription className="mt-1">
                When ON, a GSTIN is compulsory to submit KYC. Turn OFF only for a tenant that has
                genuinely unregistered (no-GST) outlets. This is a Gifsy-operated setting — only a
                Gifsy Admin can change it.
              </CardDescription>
            </div>
            {kycGstinRequiredSaved && (
              <span className="text-xs font-semibold text-emerald-600 bg-emerald-50 border border-emerald-200 px-3 py-1.5 rounded-lg shrink-0">
                ✓ Saved
              </span>
            )}
          </div>
        </CardHeader>
        <CardContent>
          <div className="flex items-center gap-3">
            {/* Segmented ON/OFF control */}
            <SegmentedControl
              options={[['OFF', false], ['ON', true]] as const}
              value={kycGstinRequired}
              onChange={handleKycGstinRequiredChange}
              disabled={!isGifsyAdmin}
              ariaLabel="Require GSTIN for KYC"
              testIdFor={(lbl) => `kyc-gstin-required-${lbl.toLowerCase()}`}
            />
          </div>
          {!isGifsyAdmin && (
            <p className="text-xs text-gray-400 mt-2">
              The GSTIN requirement is a Gifsy-operated setting — only a Gifsy Admin can change it.
            </p>
          )}
          {kycGstinRequiredError && (
            <p className="text-xs text-red-600 mt-2">{kycGstinRequiredError}</p>
          )}
        </CardContent>
      </Card>

      {/* ── New-outlet cut-off for Same-store growth (per-tenant, Gifsy-set) ── */}
      <NewOutletCutoffCard isGifsyAdmin={isGifsyAdmin} />

      {/* ── Visibility Capture Mode (GIFSY_ADMIN only) ── */}
      {isGifsyAdmin && (
        <Card className={visibilityEnabled ? undefined : 'opacity-50 pointer-events-none'}>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div>
                <CardTitle className="text-base flex items-center gap-2">
                  <Eye className="h-4 w-4 text-[var(--brand-primary)]" /> Visibility Capture Mode
                </CardTitle>
                <CardDescription className="mt-1">
                  Controls how visibility data is captured for this tenant.
                  <strong> Photo Approval</strong> — field agents submit photos via the mobile app;
                  Gifsy admin approves/rejects each submission.
                  <strong> Amount Upload</strong> — Gifsy/Client admin bulk-uploads visibility amounts
                  via Excel; no photo-capture workflow.
                  This is a Gifsy-operated setting — only Gifsy Admin can change it.
                </CardDescription>
              </div>
              {captureModeSaved && (
                <span className="text-xs font-semibold text-emerald-600 bg-emerald-50 border border-emerald-200 px-3 py-1.5 rounded-lg shrink-0">
                  ✓ Saved
                </span>
              )}
            </div>
          </CardHeader>
          <CardContent>
            {captureMode === null && (
              <p className="text-xs text-gray-500" data-testid="capture-mode-loading">Loading the current mode…</p>
            )}
            {captureMode === 'UNKNOWN' && (
              <div role="alert" data-testid="capture-mode-unknown" className="flex items-center gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2">
                <p className="text-xs text-red-700">
                  Couldn&apos;t load the current capture mode, so it can&apos;t be changed right now.
                </p>
                <Button size="sm" variant="outline" className="ml-auto" onClick={() => setCaptureModeAttempt((a) => a + 1)}>
                  Retry
                </Button>
              </div>
            )}
            {(captureMode === 'PHOTO_APPROVAL' || captureMode === 'AMOUNT_UPLOAD') && (
            <div className="flex items-center gap-3">
              {/* Segmented control */}
              <SegmentedControl
                options={[['Photo Approval', 'PHOTO_APPROVAL'], ['Amount Upload', 'AMOUNT_UPLOAD']] as const}
                value={captureMode}
                onChange={handleCaptureModeChange}
                disabled={captureModeLoading}
                ariaLabel="Visibility capture mode"
              />
              {captureModeLoading && (
                <RefreshCw className="h-4 w-4 animate-spin text-gray-400" aria-label="Saving" />
              )}
            </div>
            )}
            {captureMode === 'PHOTO_APPROVAL' && (
              <p className="text-xs text-gray-500 mt-2">
                Active: field agents submit photos via the mobile app. Gifsy admin reviews and
                approves/rejects each submission in the Visibility Approval queue.
              </p>
            )}
            {captureMode === 'AMOUNT_UPLOAD' && (
              <p className="text-xs text-gray-500 mt-2">
                Active: no photo capture. Gifsy/Client admin uploads visibility amounts in bulk
                via the Excel upload on the Visibility page.
              </p>
            )}
            {captureModeError && (
              <p className="text-xs text-red-600 mt-2">{captureModeError}</p>
            )}
          </CardContent>
        </Card>
      )}

      {/* ── UPI Collection (KYC form) — per-tenant ── */}
      <Card data-testid="upi-collection-card">
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <Smartphone className="h-4 w-4 text-[var(--brand-primary)]" /> UPI Collection (KYC form)
              </CardTitle>
              <CardDescription className="mt-1">
                When ON, the sales KYC form offers UPI as a payout option. When OFF (default),
                only bank transfer is collected. This is a Gifsy-operated setting — only a
                Gifsy Admin can change it.
              </CardDescription>
            </div>
            {upiEnabledSaved && (
              <span className="text-xs font-semibold text-emerald-600 bg-emerald-50 border border-emerald-200 px-3 py-1.5 rounded-lg shrink-0">
                ✓ Saved
              </span>
            )}
          </div>
        </CardHeader>
        <CardContent>
          <div className="flex items-center gap-3">
            {/* Segmented ON/OFF control */}
            <SegmentedControl
              options={[['OFF', false], ['ON', true]] as const}
              value={upiEnabled}
              onChange={handleUpiEnabledChange}
              disabled={!isGifsyAdmin || !salesAppReady || salesAppSaving}
              ariaLabel="UPI collection"
              describedBy={[
                !isGifsyAdmin && upiEnabledNoteId,
                upiEnabledError && upiEnabledErrorId,
              ].filter(Boolean).join(' ')}
              testIdFor={(lbl) => `upi-collection-${lbl.toLowerCase()}`}
            />
          </div>
          {!isGifsyAdmin && (
            <p id={upiEnabledNoteId} className="text-xs text-gray-400 mt-2">
              UPI collection is a Gifsy-operated setting — only a Gifsy Admin can change it.
            </p>
          )}
          {upiEnabledError && (
            <p id={upiEnabledErrorId} role="alert" data-testid="upi-collection-error" className="text-xs text-red-600 mt-2">{upiEnabledError}</p>
          )}
        </CardContent>
      </Card>

      {/* ── UPI Manual Entry — per-tenant ── */}
      <Card data-testid="upi-manual-entry-card">
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <Smartphone className="h-4 w-4 text-[var(--brand-primary)]" /> UPI Manual Entry
              </CardTitle>
              <CardDescription className="mt-1">
                Allow typing the UPI ID manually (in addition to QR scan) on KYC and cash-payout
                capture. Off = QR scan only. This is a Gifsy-operated setting — only a Gifsy Admin
                can change it.
              </CardDescription>
            </div>
            {upiManualEntrySaved && (
              <span className="text-xs font-semibold text-emerald-600 bg-emerald-50 border border-emerald-200 px-3 py-1.5 rounded-lg shrink-0">
                ✓ Saved
              </span>
            )}
          </div>
        </CardHeader>
        <CardContent>
          <div className="flex items-center gap-3">
            {/* Segmented ON/OFF control */}
            <SegmentedControl
              options={[['OFF', false], ['ON', true]] as const}
              value={upiManualEntry}
              onChange={handleUpiManualEntryChange}
              disabled={!isGifsyAdmin || !salesAppReady || salesAppSaving}
              // ON requires STORED UPI ID uniqueness (and no in-flight uniqueness save that could
              // be turning it off). Turning OFF is always allowed.
              disabledValues={!uniqPolicy.upi || savingUniq ? [true] : undefined}
              ariaLabel="UPI manual entry"
              describedBy={[
                isGifsyAdmin && !uniqPolicy.upi && !upiManualEntry && upiManualNeedsUniqId,
                !isGifsyAdmin && upiManualNoteId,
                upiManualEntryError && upiManualErrorId,
              ].filter(Boolean).join(' ')}
              testIdFor={(lbl) => `upi-manual-entry-${lbl.toLowerCase()}`}
            />
          </div>
          {isGifsyAdmin && !uniqPolicy.upi && !upiManualEntry && (
            <p id={upiManualNeedsUniqId} className="text-xs text-amber-700 mt-2" data-testid="upi-manual-entry-needs-uniqueness">
              Turn on UPI ID uniqueness first
            </p>
          )}
          {!isGifsyAdmin && (
            <p id={upiManualNoteId} className="text-xs text-gray-400 mt-2">
              UPI manual entry is a Gifsy-operated setting — only a Gifsy Admin can change it.
            </p>
          )}
          {upiManualEntryError && (
            <p id={upiManualErrorId} role="alert" data-testid="upi-manual-entry-error" className="text-xs text-red-600 mt-2">{upiManualEntryError}</p>
          )}
        </CardContent>
      </Card>

      {/* ── Identity & Payout Uniqueness (per-tenant; GIFSY_ADMIN only) ── */}
      {/* SET-L10: stable anchor id + scroll-margin so this low-in-the-page card can be
          deep-linked/signposted (e.g. #identity-payout-uniqueness) and lands below the header. */}
      <Card id="identity-payout-uniqueness" data-testid="uniqueness-policy-card" className="scroll-mt-6">
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <Fingerprint className="h-4 w-4 text-[var(--brand-primary)]" /> Identity &amp; Payout Uniqueness
              </CardTitle>
              <CardDescription className="mt-1">
                Which identity/payout details must be unique across the tenant. Enforced ACROSS owner
                groups — outlets of the SAME owner (one parent group) may still share these.
              </CardDescription>
            </div>
            {savingUniq && (
              <RefreshCw className="h-4 w-4 animate-spin text-gray-400 shrink-0" aria-label="Saving" />
            )}
            {uniqPolicySaved && !savingUniq && (
              <span className="text-xs text-green-600 font-medium shrink-0">Saved</span>
            )}
          </div>
        </CardHeader>
        <CardContent>
          {/* SET-H1: state the consequence of enabling a check — it gates NEW submissions and
              is not retroactive — since the toggles alone don't convey what turning one On does. */}
          <div
            data-testid="uniqueness-consequence-banner"
            className="mb-3 rounded-lg bg-amber-50 border border-amber-100 px-3 py-2 text-xs text-amber-800"
          >
            Turning a check <strong>On</strong> rejects any <strong>new</strong> KYC submission that reuses that detail
            across a different owner group. It is <strong>not applied retroactively</strong> — partners already approved
            are not re-checked.
          </div>
          <UniquenessToggleRow
            label="PAN" locked
            description="Always enforced (golden key). One PAN per owner group; two different owners can never share a PAN."
            value testId="uniq-pan"
          />
          <UniquenessToggleRow
            label="GST" locked
            description="Always enforced. Unique across the tenant except within one owner group."
            value testId="uniq-gst"
          />
          <UniquenessToggleRow
            label="Mobile number" value={uniqPolicy.phone}
            description="When ON, a mobile number can't be reused by a different owner."
            onChange={(v) => handleUniqPolicyChange('phone', v)} disabled={!isGifsyAdmin || savingUniq} testId="uniq-phone"
          />
          <UniquenessToggleRow
            label="Bank account" value={uniqPolicy.bank}
            description="When ON, a bank account can't be shared by outlets of DIFFERENT owners (same-group siblings still can)."
            onChange={(v) => handleUniqPolicyChange('bank', v)} disabled={!isGifsyAdmin || savingUniq} testId="uniq-bank"
          />
          <UniquenessToggleRow
            label="UPI ID" value={uniqPolicy.upi}
            description="When ON, a UPI ID can't be shared by outlets of DIFFERENT owners (same-group siblings still can)."
            onChange={(v) => handleUniqPolicyChange('upi', v)}
            disabled={!isGifsyAdmin || savingUniq || salesAppSaving || !salesAppReady}
            // While manual entry is on only OFF is blocked — ON stays selectable to recover from
            // an invalid stored state (manual ON + stored upi OFF).
            disabledValues={upiManualEntry ? [false] : undefined}
            note={upiManualEntry ? 'Enforced automatically while UPI Manual Entry is on' : undefined}
            testId="uniq-upi"
          />
          {!isGifsyAdmin && (
            <p className="text-xs text-gray-500 mt-3">
              Uniqueness policy is a Gifsy-operated setting — only a Gifsy Admin can change it.
            </p>
          )}
          {uniqPolicyError && (
            <p role="alert" data-testid="uniq-policy-error" className="text-xs text-red-600 mt-2">{uniqPolicyError}</p>
          )}
        </CardContent>
      </Card>

      {/* TDS Configuration */}
      <Card>
        <CardHeader><CardTitle className="text-base">TDS Configuration</CardTitle><CardDescription>Rates and thresholds as per TDS Policy document. Changes apply to new payouts only.</CardDescription></CardHeader>
        <CardContent>
          <SettingRow label="Section 194R Rate (%)" description="TDS rate on incentives and rewards above the annual threshold." value={settings.tds194rRate} onChange={set('tds194rRate')} min={0} max={30} step={0.1} />
          <SettingRow label="Section 194R Threshold (₹)" description="Annual aggregate above which 194R TDS applies per recipient PAN." value={settings.tds194rThreshold} onChange={set('tds194rThreshold')} min={0} />
          <SettingRow label="Section 194C Rate — Individual (%)" description="TDS on visibility service payments to individuals." value={settings.tds194cRateIndividual} onChange={set('tds194cRateIndividual')} min={0} max={30} step={0.1} />
          <SettingRow label="Section 194C Rate — Company (%)" description="TDS on visibility service payments to companies." value={settings.tds194cRateCompany} onChange={set('tds194cRateCompany')} min={0} max={30} step={0.1} />
          <SettingRow label="PAN Not Furnished Rate (%)" description="Higher TDS rate applied when recipient PAN is unavailable." value={settings.tdsPanNotFurnishedRate} onChange={set('tdsPanNotFurnishedRate')} min={0} max={30} />
        </CardContent>
      </Card>

      {/* Fund Alert */}
      <Card>
        <CardHeader><CardTitle className="text-base">Fund Reconciliation</CardTitle><CardDescription>Client fund (advance) settings moved</CardDescription></CardHeader>
        <CardContent>
          {/* The old "Low Balance Alert Threshold" here was never read by anything (retired 2026-11-23). The threshold,
              alert recipients, agency fee and voucher item discounts are managed by Gifsy in the console (client page →
              Fund, owner D6) and shown read-only on /admin/fund. MIS_USER cannot open /admin/fund → no link for them (C13). */}
          <p className="text-sm text-gray-600">
            The low-balance alert threshold, alert recipients, agency fee and voucher item discounts are managed by Gifsy in
            the Gifsy console
            {adminSession.role === 'MIS_USER' ? '.' : (
              <>
                {' '}and shown read-only on the{' '}
                <a href="/admin/fund" className="font-medium text-[var(--brand-primary)] underline">Fund Reconciliation</a> page
                (Rates &amp; alerts tab).
              </>
            )}
          </p>
        </CardContent>
      </Card>

      {/* Daily payout-tracker email recipients (owner 2026-12-02: editable by the client's admin + Gifsy Admin). The tenant
          is the session's own (API: /api/admin/payout-tracker). Renders NOTHING unless this client has the daily email
          set up (e.g. Deoleo has none), and only for the roles the API allows. */}
      {/* Gate on the STORED user's real role: useAdminSession falls back to a demo CLIENT_ADMIN for roles outside
          ADMIN_ROLES, so a sales/partner login reaching this page must not see (and fire) the card. */}
      {sessionReady && (getStoredUser()?.role === 'CLIENT_ADMIN' || assumedGifsy) && (
        <PayoutTrackerRecipientsSection audience="client" tone="light" onDirtyChange={setTrackerDirty} />
      )}

      {/* ── Pace Colour Threshold ── */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <TrendingUp className="h-4 w-4 text-[var(--brand-primary)]" /> Performance Pace Threshold
              </CardTitle>
              <CardDescription className="mt-1">
                Controls the amber ↔ red boundary on pace badges across the dashboard, outlet, team, and target views.
                Amber fires when the achievement gap is within this % of time elapsed (lower = more stringent).
                Example at 40% elapsed with threshold 10: amber only if achievement ≥ 36%.
                This setting is per-client — different clients can have different thresholds.
              </CardDescription>
            </div>
            {isGifsyAdmin && (
              <button
                onClick={savePaceThreshold}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                  paceThresholdSaved
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : 'bg-[var(--brand-primary)] text-white hover:bg-[var(--brand-primary-dark)]'
                }`}
              >
                {paceThresholdSaved ? '✓ Saved' : <><Save className="h-3.5 w-3.5" /> Save</>}
              </button>
            )}
          </div>
        </CardHeader>
        <CardContent>
          <SettingRow
            label="Amber Pace Threshold (%)"
            description="% of time elapsed within which the gap must fall to show amber. Set lower for a tighter standard (e.g. 5 = very strict, 15 = lenient). Default: 10."
            value={paceThreshold}
            onChange={(v) => setPaceThreshold(parseFloat(v) || 10)}
            min={1}
            max={30}
            step={1}
            disabled={!isGifsyAdmin}
          />
          {!isGifsyAdmin && (
            <p className="text-xs text-gray-400 mt-2">
              The pace threshold is a Gifsy-operated setting — only a Gifsy Admin can change it.
            </p>
          )}
          {paceThresholdError && (
            <p className="text-xs text-red-600 mt-2">{paceThresholdError}</p>
          )}
        </CardContent>
      </Card>

      {/* ── Points Expiry (per-tenant default) ── */}
      <Card data-testid="points-expiry-card">
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <Clock className="h-4 w-4 text-[var(--brand-primary)]" /> Points Expiry
              </CardTitle>
              <CardDescription className="mt-1">
                Number of days after which earned points expire for this tenant. Leave blank for
                <strong> never expire</strong>. Applies as the tenant-wide default (scheme-specific
                overrides are managed per scheme). This is a Gifsy-operated setting — only a Gifsy
                Admin can change it.
              </CardDescription>
            </div>
            {isGifsyAdmin && (
              <button
                data-testid="points-expiry-save"
                onClick={handlePointsExpirySave}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all shrink-0 ${
                  pointsExpirySaved
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : 'bg-[var(--brand-primary)] text-white hover:bg-[var(--brand-primary-dark)]'
                }`}
              >
                {pointsExpirySaved ? '✓ Saved' : <><Save className="h-3.5 w-3.5" /> Save</>}
              </button>
            )}
          </div>
        </CardHeader>
        <CardContent>
          <SettingRow
            label="Points expiry (days, blank = never)"
            description="Whole number of days from when points are earned until they expire. Leave blank so points never expire."
            type="number"
            value={pointsExpiry}
            onChange={(v) => setPointsExpiry(v)}
            min={1}
            disabled={!isGifsyAdmin || !pointsExpiryLoaded}
            testId="points-expiry-input"
          />
          {!isGifsyAdmin && (
            <p className="text-xs text-gray-400 mt-2">
              Points expiry is a Gifsy-operated setting — only a Gifsy Admin can change it.
            </p>
          )}
          {pointsExpiryError && (
            <p className="text-xs text-red-600 mt-2">{pointsExpiryError}</p>
          )}
        </CardContent>
      </Card>

      {/* ── Points → ₹ Conversion Rate (per-tenant) ── */}
      <Card data-testid="conversion-rate-card">
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <Coins className="h-4 w-4 text-[var(--brand-primary)]" /> Points → ₹ Conversion Rate
              </CardTitle>
              <CardDescription className="mt-1">
                Value of one point in rupees for cash redemptions. <strong>1 = 1 point → ₹1.</strong>{' '}
                A higher rate means points are worth less (e.g. 2 → 500 points = ₹250). This is a
                Gifsy-operated setting — only a Gifsy Admin can change it. Changes apply to NEW
                redemptions; orders already placed keep the rate frozen at order time.
              </CardDescription>
            </div>
            {isGifsyAdmin && (
              <button
                data-testid="conversion-rate-save"
                onClick={handleConversionRateSave}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all shrink-0 ${
                  conversionRateSaved
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : 'bg-[var(--brand-primary)] text-white hover:bg-[var(--brand-primary-dark)]'
                }`}
              >
                {conversionRateSaved ? '✓ Saved' : <><Save className="h-3.5 w-3.5" /> Save</>}
              </button>
            )}
          </div>
        </CardHeader>
        <CardContent>
          <SettingRow
            label="Conversion rate (points per ₹1)"
            description="Number of points that equal ₹1 on redemption. Minimum 0.005. Example: 1 = 1 point → ₹1; 2 = 2 points → ₹1 (points worth half as much)."
            type="number"
            value={conversionRate}
            onChange={(v) => setConversionRate(v)}
            min={0.005}
            max={100000}
            step={0.005}
            disabled={!isGifsyAdmin}
            testId="conversion-rate-input"
          />
          {!isGifsyAdmin && (
            <p className="text-xs text-gray-400 mt-2">
              The conversion rate is a Gifsy-operated setting — only a Gifsy Admin can change it.
            </p>
          )}
          {conversionRateError && (
            <p className="text-xs text-red-600 mt-2">{conversionRateError}</p>
          )}
        </CardContent>
      </Card>

      {/* ── Credits & Payouts config (per-tenant; GIFSY_ADMIN only) ── */}
      {isGifsyAdmin && (
        <Card data-testid="credits-payouts-card">
          <CardHeader>
            <div className="flex items-center justify-between">
              <div>
                <CardTitle className="text-base flex items-center gap-2">
                  <Coins className="h-4 w-4 text-[var(--brand-primary)]" /> Credits &amp; Payouts Config
                </CardTitle>
                <CardDescription className="mt-1">
                  Controls the monthly credit-upload window and the per-row safety caps. This is a
                  Gifsy-operated setting — only a Gifsy Admin can change it. <strong>The safety caps
                  apply PER OUTLET ROW</strong> (the largest award any single outlet may receive in one
                  upload), not the batch total — a fat-finger guard, not a budget ceiling.
                </CardDescription>
              </div>
              {cpSaved && (
                <span className="text-xs font-semibold text-emerald-600 bg-emerald-50 border border-emerald-200 px-3 py-1.5 rounded-lg shrink-0">
                  ✓ Saved
                </span>
              )}
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            <SettingRow
              label="Month cutoff day"
              description="Day of the month after which credit uploads for the PRIOR month are closed (1–31). E.g. 28 = last month's uploads must be done by the 28th of this month."
              type="number"
              value={cpCutoffDay}
              onChange={setCpCutoffDay}
              min={1}
              max={31}
              testId="cp-cutoff-input"
            />
            <SettingRow
              label="Safety cap — points (per row)"
              description="Max whole points a SINGLE outlet row may award in one upload. A row above this is rejected (fat-finger guard). Does not cap the batch total."
              type="number"
              value={cpCapPoints}
              onChange={setCpCapPoints}
              min={1}
              testId="cp-cap-points-input"
            />
            <SettingRow
              label="Safety cap — ₹ (per row)"
              description="Max rupee value a SINGLE outlet row may award in one upload (PAYOUT-type awards). A row above this is rejected. Does not cap the batch total."
              type="number"
              value={cpCapInr}
              onChange={setCpCapInr}
              min={1}
              testId="cp-cap-inr-input"
            />
            <div className="space-y-1">
              <label className="text-sm font-medium text-gray-700">Notify emails</label>
              <p className="text-xs text-gray-500">
                Recipients for credit-batch notifications (comma-separated). Leave blank to fall back
                to the Gifsy ops default.
              </p>
              <textarea
                data-testid="cp-notify-emails-input"
                value={cpNotifyEmails}
                onChange={(e) => setCpNotifyEmails(e.target.value)}
                placeholder="ops@deoleo.com, finance@deoleo.com"
                rows={2}
                className="w-full mt-1 rounded-lg border border-gray-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/30"
              />
            </div>
            {cpError && <p className="text-xs text-red-600">{cpError}</p>}
            <div className="flex justify-end">
              <button
                data-testid="cp-save"
                onClick={handleCreditsPayoutsSave}
                disabled={!cpLoaded}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all shrink-0 ${
                  cpSaved
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : 'bg-[var(--brand-primary)] text-white hover:bg-[var(--brand-primary-dark)] disabled:opacity-50 disabled:cursor-not-allowed'
                }`}
              >
                {cpSaved ? '✓ Saved' : <><Save className="h-3.5 w-3.5" /> Save</>}
              </button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── Outlet Programs & Categories (per-tenant allow-lists) ── */}
      <Card data-testid="outlet-programs-card">
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <Tags className="h-4 w-4 text-[var(--brand-primary)]" /> Outlet Programs &amp; Categories
              </CardTitle>
              <CardDescription className="mt-1">
                These lists control the allowed Program Name / Sub-Program values in the
                Outlet Master upload for this tenant. This is a Gifsy-operated setting — only a
                Gifsy Admin can change it.
              </CardDescription>
            </div>
            {outletListsSaved && (
              <span className="text-xs font-semibold text-emerald-600 bg-emerald-50 border border-emerald-200 px-3 py-1.5 rounded-lg shrink-0">
                ✓ Saved
              </span>
            )}
          </div>
        </CardHeader>
        <CardContent>
          <div className="grid gap-6 md:grid-cols-2">
            {/* Programs */}
            <div data-testid="outlet-programs-section">
              <p className="text-sm font-semibold text-gray-800 mb-2">Program Names</p>
              <div className="flex flex-wrap gap-2 mb-3">
                {outletPrograms.length === 0 ? (
                  <span className="text-xs text-gray-400 italic">No programs yet — add one below.</span>
                ) : outletPrograms.map((p) => (
                  <span key={p} data-testid="outlet-program-chip"
                    className="inline-flex items-center gap-1.5 bg-gray-50 border border-gray-200 rounded-full pl-3 pr-1.5 py-1 text-xs font-medium text-gray-700">
                    {p}
                    {isGifsyAdmin && (
                      <button
                        type="button"
                        aria-label={`Remove ${p}`}
                        onClick={() => removeProgram(p)}
                        disabled={outletPrograms.length <= 1}
                        className="text-gray-400 hover:text-red-500 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
              {isGifsyAdmin && (
                <div className="flex gap-2">
                  <input
                    data-testid="outlet-program-input"
                    value={newProgram}
                    onChange={(e) => setNewProgram(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addProgram() } }}
                    placeholder="Add a program name"
                    className="flex-1 text-sm border border-gray-200 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)]"
                  />
                  <button
                    data-testid="outlet-program-add"
                    type="button"
                    onClick={addProgram}
                    disabled={!newProgram.trim() || outletPrograms.includes(newProgram.trim())}
                    className="flex items-center gap-1 px-3 py-1.5 bg-[var(--brand-primary)] text-white text-xs font-semibold rounded-lg hover:bg-[var(--brand-primary-dark)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  >
                    <Plus className="h-3.5 w-3.5" /> Add
                  </button>
                </div>
              )}
            </div>

            {/* Categories */}
            <div data-testid="outlet-categories-section">
              <p className="text-sm font-semibold text-gray-800 mb-2">Program Categories</p>
              <div className="flex flex-wrap gap-2 mb-3">
                {outletCategories.length === 0 ? (
                  <span className="text-xs text-gray-400 italic">No categories yet — add one below.</span>
                ) : outletCategories.map((c) => (
                  <span key={c} data-testid="outlet-category-chip"
                    className="inline-flex items-center gap-1.5 bg-gray-50 border border-gray-200 rounded-full pl-3 pr-1.5 py-1 text-xs font-medium text-gray-700">
                    {c}
                    {isGifsyAdmin && (
                      <button
                        type="button"
                        aria-label={`Remove ${c}`}
                        onClick={() => removeCategory(c)}
                        disabled={outletCategories.length <= 1}
                        className="text-gray-400 hover:text-red-500 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
              {isGifsyAdmin && (
                <div className="flex gap-2">
                  <input
                    data-testid="outlet-category-input"
                    value={newCategory}
                    onChange={(e) => setNewCategory(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addCategory() } }}
                    placeholder="Add a category"
                    className="flex-1 text-sm border border-gray-200 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)]"
                  />
                  <button
                    data-testid="outlet-category-add"
                    type="button"
                    onClick={addCategory}
                    disabled={!newCategory.trim() || outletCategories.includes(newCategory.trim())}
                    className="flex items-center gap-1 px-3 py-1.5 bg-[var(--brand-primary)] text-white text-xs font-semibold rounded-lg hover:bg-[var(--brand-primary-dark)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  >
                    <Plus className="h-3.5 w-3.5" /> Add
                  </button>
                </div>
              )}
            </div>
          </div>
          {!isGifsyAdmin && (
            <p className="text-xs text-gray-400 mt-4">
              The program and category lists are a Gifsy-operated setting — only a Gifsy Admin can change them.
            </p>
          )}
          {outletListsError && (
            <p className="text-xs text-red-600 mt-3">{outletListsError}</p>
          )}
        </CardContent>
      </Card>

      {/* ── Sales Task Configuration ── */}
      {taskConfig && (
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div>
                <CardTitle className="text-base flex items-center gap-2">
                  <ListTodo className="h-4 w-4 text-[var(--brand-primary)]" /> Sales Task Configuration
                </CardTitle>
                <CardDescription className="mt-1">
                  Add reminders and announcements for the sales team. Changes save automatically.
                </CardDescription>
              </div>
              {taskSaved && (
                <span className="text-xs font-semibold text-emerald-600 bg-emerald-50 border border-emerald-200 px-3 py-1.5 rounded-lg">
                  ✓ Saved
                </span>
              )}
            </div>
          </CardHeader>
          <CardContent>
            <div>
              <div className="flex items-center gap-2 mb-4">
                <Layers className="h-4 w-4 text-gray-500" />
                <div className="flex-1">
                  <p className="text-sm font-semibold text-gray-800">HO Notifications / Reminders</p>
                  <p className="text-xs text-gray-500">Hidden on the sales dashboard until at least one item is added. Tasks with an end date disappear automatically.</p>
                </div>
              </div>

              {/* Category label */}
              <div className="mb-4 flex items-center gap-3">
                <label className="text-xs font-semibold text-gray-500 uppercase tracking-wide shrink-0">Category Label</label>
                <input
                  value={taskConfig.customTaskLabel}
                  onChange={(e) => setTaskConfig({ ...taskConfig, customTaskLabel: e.target.value })}
                  onBlur={async (e) => { await updateTaskConfig({ ...taskConfig, customTaskLabel: e.target.value }); flashSaved() }}
                  className="w-full max-w-sm text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
                  placeholder="e.g. HO Notifications / Reminders"
                />
              </div>

              {/* Existing tasks */}
              {taskConfig.customTaskItems.length > 0 ? (
                <div className="space-y-2 mb-4">
                  {taskConfig.customTaskItems.map((item) => {
                    const now = new Date();
                    const expired  = item.endsAt   && new Date(item.endsAt)   < now;
                    const upcoming = item.startsAt  && new Date(item.startsAt) > now;
                    return (
                      <div key={item.id} className={`flex items-center gap-3 border rounded-lg px-3 py-2.5 ${expired ? 'bg-gray-50 opacity-50' : upcoming ? 'bg-blue-50 border-blue-100' : 'bg-gray-50 border-gray-100'}`}>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium text-gray-800 truncate">{item.title}</p>
                          {item.subtitle && <p className="text-xs text-gray-500 truncate">{item.subtitle}</p>}
                          {(item.startsAt || item.endsAt) && (
                            <p className="text-[10px] text-gray-400 mt-0.5">
                              {item.startsAt && <>From {item.startsAt}</>}
                              {item.startsAt && item.endsAt && ' · '}
                              {item.endsAt && <>Until {item.endsAt}</>}
                              {expired && <span className="ml-1 text-red-400 font-semibold">Expired</span>}
                              {upcoming && <span className="ml-1 text-blue-500 font-semibold">Upcoming</span>}
                            </p>
                          )}
                        </div>
                        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full shrink-0 ${
                          item.priority === 'high' ? 'bg-red-100 text-red-600' : item.priority === 'medium' ? 'bg-amber-100 text-amber-600' : 'bg-gray-100 text-gray-500'
                        }`}>{item.priority}</span>
                        <button onClick={() => removeCustomTask(item.id)} className="text-gray-400 hover:text-red-500 transition-colors shrink-0">
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )
                  })}
                </div>
              ) : (
                <p className="text-xs text-gray-400 italic mb-4">No notifications yet — add one below.</p>
              )}

              {/* Add new task */}
              <div className="border border-dashed border-gray-200 rounded-lg p-3 space-y-2">
                <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide">Add Notification</p>
                <div className="flex gap-2">
                  <input
                    value={newCustomTask.title}
                    onChange={(e) => setNewCustomTask({ ...newCustomTask, title: e.target.value })}
                    className="flex-1 text-sm border border-gray-200 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)]"
                    placeholder="Title"
                  />
                  <input
                    value={newCustomTask.subtitle}
                    onChange={(e) => setNewCustomTask({ ...newCustomTask, subtitle: e.target.value })}
                    className="flex-1 text-sm border border-gray-200 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)]"
                    placeholder="Details / description"
                  />
                  <select
                    value={newCustomTask.priority}
                    onChange={(e) => setNewCustomTask({ ...newCustomTask, priority: e.target.value as 'high' | 'medium' | 'low' })}
                    className="text-sm border border-gray-200 rounded-lg px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)] bg-white"
                  >
                    <option value="high">High</option>
                    <option value="medium">Medium</option>
                    <option value="low">Low</option>
                  </select>
                </div>
                <div className="flex gap-2 items-center">
                  <label className="text-xs text-gray-500 shrink-0">Start date</label>
                  <input
                    type="date"
                    value={newCustomTask.startsAt}
                    onChange={(e) => setNewCustomTask({ ...newCustomTask, startsAt: e.target.value })}
                    className="text-sm border border-gray-200 rounded-lg px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)] bg-white"
                  />
                  <label className="text-xs text-gray-500 shrink-0">End date</label>
                  <input
                    type="date"
                    value={newCustomTask.endsAt}
                    onChange={(e) => setNewCustomTask({ ...newCustomTask, endsAt: e.target.value })}
                    className="text-sm border border-gray-200 rounded-lg px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)] bg-white"
                  />
                  <span className="text-xs text-gray-400 flex-1">Leave blank for no expiry</span>
                  <button
                    onClick={addCustomTask}
                    disabled={!newCustomTask.title.trim()}
                    className="flex items-center gap-1 px-3 py-1.5 bg-[var(--brand-primary)] text-white text-xs font-semibold rounded-lg hover:bg-[var(--brand-primary-dark)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  >
                    <Plus className="h-3.5 w-3.5" /> Add
                  </button>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Tier Management */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Tier Management</CardTitle>
          <CardDescription>Configure tiers per channel partner class. Names, counts, and upgrade thresholds are fully configurable.</CardDescription>
        </CardHeader>
        <CardContent>
          {(['CP_01', 'CP_02', 'CP_03'] as const).map(cls => (
            <div key={cls} className="mb-6 last:mb-0">
              <h3 className="text-sm font-semibold text-gray-700 mb-3">{classLabels[cls]}</h3>
              <div className="space-y-2">
                {tiers.filter(t => t.partnerClass === cls).map((tier) => (
                  <div key={tier.id} className="flex items-center gap-3 p-3 bg-gray-50 rounded-lg">
                    <span className="text-xs font-medium text-gray-500 w-12">Tier {tier.tierLevel}</span>
                    <input value={tier.tierName} onChange={e => setTiers(prev => prev.map(t => t.id === tier.id ? { ...t, tierName: e.target.value } : t))}
                      className="flex-1 text-sm border border-gray-200 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)]" placeholder="Tier name" />
                    <div className="flex items-center gap-1">
                      <span className="text-xs text-gray-500">Upgrade at ₹</span>
                      <input type="number" value={tier.upgradeThreshold} onChange={e => setTiers(prev => prev.map(t => t.id === tier.id ? { ...t, upgradeThreshold: parseInt(e.target.value) || 0 } : t))}
                        className="w-24 text-sm border border-gray-200 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)]" disabled={tier.tierLevel === 1} />
                    </div>
                    <button onClick={() => setTiers(prev => prev.filter(t => t.id !== tier.id))} className="text-xs text-red-500 hover:text-red-700" disabled={tier.tierLevel === 1}>Remove</button>
                  </div>
                ))}
                <button onClick={() => {
                  const classTiers = tiers.filter(t => t.partnerClass === cls)
                  const nextLevel = classTiers.length + 1
                  setTiers(prev => [...prev, { id: `new-${Date.now()}`, partnerClass: cls, tierLevel: nextLevel, tierName: '', description: '', upgradeThreshold: 0 }])
                }} className="text-xs text-[var(--brand-primary)] hover:underline">+ Add Tier</button>
              </div>
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  )
}
