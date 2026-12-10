'use client';

/**
 * Admin Reward Catalogue + Fulfilment page (P5 — task 5.5b).
 *
 * Data source rewire:
 *   OLD: the localStorage gift demo + the admin program-setting blob route.
 *   NEW: real CRUD on the RewardCategory / RewardCatalog tables, plus the
 *        redemption-order fulfilment surface:
 *
 *     Categories: GET/POST /api/admin/rewards/categories,
 *                 PATCH/DELETE /api/admin/rewards/categories/:id
 *     Catalog:    GET/POST /api/admin/rewards/catalog,
 *                 PATCH/DELETE /api/admin/rewards/catalog/:id
 *     Orders:     GET /api/rewards/orders — a Gifsy operator sees the tenant's orders; a
 *                 CLIENT_ADMIN a VIEW-ONLY list of its own tenant's orders (voucher codes
 *                 MASKED server-side); other roles (e.g. MIS_USER) get no order list here.
 *                 Server-side status filter, keyset "Load more" via nextCursor, count =
 *                 server pagination.total.
 *                 POST /api/rewards/orders/:id/transition (guarded edge-map; Gifsy only)
 *                 POST /api/rewards/orders/:id/voucher-cancelled ("Voucher cancelled with
 *                 vendor" — GIFSY_ADMIN only; clears an issued code so a refund is allowed)
 *     Bulk fulfilment (Gifsy only):
 *                 GET  /api/admin/rewards/fulfilment/template  (xlsx blob)
 *                 POST /api/admin/rewards/fulfilment/upload    (multipart "file")
 *
 * The {success,data} envelope is unwrapped on every call. Auth = Bearer token via
 * authHeader(). The localStorage gift demo + the program-setting blob route are
 * NO LONGER referenced by this page.
 *
 * GifsySettingsPanel is retained as-is — it reads/writes lib/gifsy-settings
 * (a separate localStorage settings surface), unrelated to the retired blob.
 */

import React, { useState, useRef, useMemo, useEffect, useCallback } from 'react';
import {
  Gift, Plus, Search, Edit2, Trash2, X, Package, Check, AlertCircle,
  RefreshCw, Tag, Settings2, Banknote, Ticket, DollarSign, Save, Info,
  Upload, Download, FileSpreadsheet, CheckCircle2, XCircle, AlertTriangle,
  Truck, ChevronDown, Layers,
} from 'lucide-react';
import { authHeader } from '@/lib/api-client';
import { readJsonSafe, responseErrorMessage, networkErrorMessage, MAYBE_SAVED_NOTE } from '@/lib/safe-response';
import { GiftImageUpload } from '@/components/GiftImageUpload';
import { getGifsySettings, saveGifsySettings } from '@/lib/gifsy-settings';
import { useAdminSession } from '@/lib/admin-session';
import { redemptionModeLabel, canonicalRedemptionMode, CASH_REDEMPTION_MODES } from '@/lib/redemption-mode';
import { usePermissions } from '@/lib/use-permissions';
import { derivePointsCost, parseRupeesToPaise } from '@/lib/gift-catalogue';
import {
  nextStatusOptions, hasIssuedVoucher, REFUND_TARGETS, HUBBLE_NEVER_PLACED_REASONS,
  isApiFulfillerProvider,
} from '@/lib/redemption-order-transitions';
import { neutralFulfillerText } from '@/lib/fulfiller-name';
import type { GifsySettings } from '@/types';
import { pointsForAmount, type HubbleProductLookup } from '@/lib/hubble-product';
import { WHOLE_RUPEE_INVALID_MESSAGE, useWholeRupeeField } from '@/lib/whole-rupee-input';
import { MaskedPin } from '@/components/operator/masked-pin';
import { MASKED_CODE_HINT, MaskedVoucherCode } from '@/components/operator/voucher-fulfilment-fields';
import { UploadTruncationNote, TRUNCATION_NEXT } from '@/components/admin/UploadTruncationNote';
import { FULFILMENT_MAX_ROWS, FulfilmentUploadNotices, type FulfilmentUploadResult } from '@/components/admin/FulfilmentUploadNotices';
import { formatISTDateTime } from '@/lib/ist-date';
import { StockHistoryPanel, StockReviewBanner } from './stock-history';
import { OrderPodPanel, NoPodBadge } from '@/components/pod/OrderPodPanel';
import { isPodEligible } from '@/lib/pod';

/* ─── Backend shapes ─────────────────────────────────────────────────────────── */

type CatalogStatus = 'ACTIVE' | 'INACTIVE' | 'OUT_OF_STOCK' | 'DRAFT' | string;
type PayoutMode = 'GIFT_CARD' | 'UPI' | 'BANK_TRANSFER' | 'PHYSICAL_GIFT';

interface RewardCategory {
  id: string;
  code: string;
  name: string;
  description?: string | null;
  parentId?: string | null;
  imageUrl?: string | null;
  sortOrder?: number | null;
  isActive: boolean;
}

interface CatalogItem {
  id: string;
  categoryId: string;
  category?: { id: string; name: string; code: string } | null;
  code: string;
  name: string;
  description?: string | null;
  imageUrls?: string[] | null;
  pointsCost: number;
  mrpPaise?: number | null;
  /** Optional ₹ selling value (paise) — cost basis for the rate-independent MRP-slash + 194R freeze. */
  sellingValuePaise?: number | null;
  redemptionMode: PayoutMode;
  status: CatalogStatus;
  minRedemptionPoints?: number | null;
  maxRedemptionPoints?: number | null;
  stockQuantity?: number | null;
  termsAndConditions?: string | null;
  sortOrder?: number | null;
  // Item config blob. Carries the Hubble auto-issuance productId (GIFT_CARD only).
  metadata?: {
    hubbleProductId?: string | null;
    /** Hubble "choose from amounts": the ₹ amounts members pick from (whole rupees). */
    hubbleDenominations?: number[] | null;
  } | null;
}

interface Pagination { page: number; limit: number; total: number; pages: number }

interface OrderItem {
  id: string;
  orderNumber?: string;
  reward?: { id: string; name: string; redemptionMode?: PayoutMode | null } | null;
  /** outletCode / phone: operator + tenant-admin view only (the partner's primary outlet code
   *  and registered mobile); null when not recorded. */
  partner?: { id: string; businessName?: string; outletCode?: string | null; phone?: string | null } | null;
  status: string;
  redemptionMode?: PayoutMode | string | null;
  totalPointsCost: number;
  voucherCode?: string | null;
  /** Card PIN (card number + PIN gift cards). Only fulfilling operators receive it — the server
   *  nulls it (with the code) for CLIENT_ADMIN / read-only staff, who see "Voucher issued" only. */
  voucherPin?: string | null;
  /** Server (fulfilling operator only): a set-once PIN / provider may still be added to the stored code. */
  voucherFillable?: boolean;
  /**
   * True when the full code is NOT shown to this viewer: voucherCode null (CLIENT_ADMIN / read-only
   * staff — "Voucher issued"), or the MASKED code "••••1234" / "••••" (Gifsy staff who manage orders
   * without the reserved `rewards:view_voucher_code`; the PIN is then "••••"). Display only.
   */
  voucherCodeMasked?: boolean;
  /** Server indicator that a code is issued, for viewers who don't receive the code itself. */
  voucherIssued?: boolean;
  /** Operator view: the order was sent to Hubble and needs ops (retry or manual fulfilment). */
  hubbleNeedsReconcile?: boolean;
  /** Operator view: handed to Hubble and still open (CONFIRMED / PROCESSING, no code) — Retry applies even unflagged. */
  hubbleHanded?: boolean;
  /** When the order was handed to Hubble (ISO). */
  hubbleWaitingSince?: string;
  /** When the automatic re-check last asked Hubble (ISO), or null when not yet. */
  hubbleLastCheckedAt?: string | null;
  hubbleReconcileReason?: string | null;
  /** Why Hubble's last "no order" answer was not trusted (it couldn't be checked against a known Hubble order). */
  hubbleNoOrderUnverifiedWhy?: string | null;
  /** A newer reason recorded beside the open flag (Acknowledge re-raises it). */
  hubbleLatestReason?: string | null;
  voucherProvider?: string | null;
  trackingNumber?: string | null;
  trackingUrl?: string | null;
  /** Delivery address (PHYSICAL_GIFT only). The server sends these ONLY to an operator who manages
   *  orders (GIFSY_ADMIN / staff with rewards:manage_orders); omitted for everyone else. */
  deliveryName?: string | null;
  deliveryPhone?: string | null;
  deliveryAddressLine1?: string | null;
  deliveryAddressLine2?: string | null;
  deliveryCity?: string | null;
  deliveryState?: string | null;
  deliveryPincode?: string | null;
  /** Operator / client-admin list: a Delivered physical gift with no proof of delivery (flag only). */
  noPod?: boolean;
  /** Operator/admin list only: the server's POD rule (physical gift, not sent as a digital voucher). */
  podEligible?: boolean;
  createdAt: string;
  updatedAt: string;
}

/** The order's delivery address as copy-ready lines (empty when the server sent none). */
function deliveryAddressLines(o: OrderItem): string[] {
  const cityLine = [o.deliveryCity, o.deliveryState].map((s) => s?.trim()).filter(Boolean).join(', ');
  const cityPin = [cityLine, o.deliveryPincode?.trim()].filter(Boolean).join(' - ');
  return [
    o.deliveryName,
    o.deliveryPhone,
    o.deliveryAddressLine1,
    o.deliveryAddressLine2,
    cityPin,
  ].map((s) => (s ?? '').trim()).filter(Boolean);
}

/** True when the server sent this order's delivery fields (it OMITS them for viewers who can't manage orders). */
function deliverySent(o: OrderItem): boolean {
  return 'deliveryAddressLine1' in o || 'deliveryPincode' in o || 'deliveryName' in o;
}

/**
 * Compact delivery block + "Copy address" for a physical-gift order row (operators who ship).
 * Never silent about a gap: no line AND no PIN → a red "No delivery address on file" (no Copy);
 * a partial address shows what exists plus a red "PIN code missing" / "Address missing".
 * Renders nothing when the server withheld the fields (viewer can't manage orders).
 */
function DeliveryBlock({ order }: { order: OrderItem }) {
  const [copied, setCopied] = useState<'idle' | 'ok' | 'fail'>('idle');
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (resetTimer.current) clearTimeout(resetTimer.current); }, []);

  if (!deliverySent(order)) return null;
  const line1 = order.deliveryAddressLine1?.trim() || '';
  const pin = order.deliveryPincode?.trim() || '';
  if (!line1 && !pin) {
    return (
      <p className="mt-1.5 max-w-[16rem] break-words text-[11px] font-semibold text-red-600" data-testid="order-delivery-missing">
        No delivery address on file
      </p>
    );
  }

  const lines = deliveryAddressLines(order);
  const copy = async () => {
    if (resetTimer.current) clearTimeout(resetTimer.current);
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopied('ok');
    } catch {
      setCopied('fail');
    }
    resetTimer.current = setTimeout(() => setCopied('idle'), 2000);
  };
  const cityLine = [order.deliveryCity, order.deliveryState].filter(Boolean).join(', ');
  const orderLabel = order.orderNumber ?? order.id.slice(-8);
  return (
    <div
      className="mt-1.5 max-w-[16rem] break-words rounded-md border border-gray-100 bg-gray-50 px-2 py-1.5 text-[11px] leading-snug text-gray-700"
      data-testid="order-delivery"
    >
      <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">Deliver to</p>
      {order.deliveryName && <p className="font-medium text-gray-900">{order.deliveryName}</p>}
      {order.deliveryPhone && <p className="font-mono">{order.deliveryPhone}</p>}
      {line1 ? <p>{order.deliveryAddressLine1}</p> : (
        <p className="font-semibold text-red-600" data-testid="order-delivery-address-missing">Address missing</p>
      )}
      {order.deliveryAddressLine2 && <p>{order.deliveryAddressLine2}</p>}
      {(cityLine || pin) && (
        <p>
          {cityLine}
          {pin && <> {cityLine ? '· ' : ''}PIN <span className="font-mono">{pin}</span></>}
        </p>
      )}
      {!pin && (
        <p className="font-semibold text-red-600" data-testid="order-delivery-pin-missing">PIN code missing</p>
      )}
      <button
        type="button"
        onClick={copy}
        className="mt-1 text-[10px] font-semibold text-blue-600 hover:underline"
        data-testid="order-delivery-copy"
      >
        Copy address<span className="sr-only"> for order {orderLabel}</span>
      </button>
      <span role="status" aria-live="polite" className="ml-1.5 text-[10px] text-gray-500" data-testid="order-delivery-copy-status">
        {copied === 'ok' ? 'Copied' : copied === 'fail' ? 'Copy failed — select the text' : ''}
      </span>
    </div>
  );
}


/* ─── Constants ──────────────────────────────────────────────────────────────── */

// The two cash modes (UPI / BANK_TRANSFER) are unified into a single "Cash Payout"
// option. The canonical STORED value is BANK_TRANSFER; existing stored-UPI items are
// normalised to this option when editing (see ItemModal) and still behave as cash
// (CASH_REDEMPTION_MODES / supportsFreeAmount recognise BOTH values). No enum/data migration —
// the real payout rail follows the partner's on-file beneficiary (backend).
const REDEMPTION_MODES: { value: PayoutMode; label: string }[] = [
  { value: 'GIFT_CARD',      label: 'Gift Card / Voucher' },
  { value: 'PHYSICAL_GIFT',  label: 'Physical Gift'       },
  { value: 'BANK_TRANSFER',  label: 'Cash Payout'         },
];

/** Voucher denomination — derived from the FIXED vs FREE_AMOUNT convention. */
type VoucherMode = 'FIXED' | 'FREE_AMOUNT';

const STATUS_BADGE: Record<string, string> = {
  ACTIVE:       'bg-green-50 text-green-700 border-green-100',
  INACTIVE:     'bg-gray-50 text-gray-500 border-gray-200',
  OUT_OF_STOCK: 'bg-red-50 text-red-600 border-red-100',
  DRAFT:        'bg-amber-50 text-amber-600 border-amber-100',
};

const ORDER_STATUS_BADGE: Record<string, string> = {
  PENDING:    'bg-amber-50 text-amber-700 border-amber-100',
  CONFIRMED:  'bg-blue-50 text-blue-700 border-blue-100',
  PROCESSING: 'bg-blue-50 text-blue-700 border-blue-100',
  DISPATCHED: 'bg-indigo-50 text-indigo-700 border-indigo-100',
  DELIVERED:  'bg-green-50 text-green-700 border-green-100',
  FAILED:     'bg-red-50 text-red-600 border-red-100',
  CANCELLED:  'bg-red-50 text-red-600 border-red-100',
  RETURNED:   'bg-red-50 text-red-600 border-red-100',
  REVERSED:   'bg-gray-50 text-gray-500 border-gray-200',
};

const VOUCHER_LIKE = new Set<PayoutMode | string>(['GIFT_CARD']);

/** Modes that support the FIXED / FREE_AMOUNT toggle + min/max config (gift cards + cash payouts). */
function supportsFreeAmount(mode: PayoutMode | string): boolean {
  return mode === 'GIFT_CARD' || CASH_REDEMPTION_MODES.has(mode);
}

function fmtPts(n: number) { return n.toLocaleString('en-IN'); }
function fmtPaise(p?: number | null) {
  if (p == null) return '—';
  return `₹${(p / 100).toLocaleString('en-IN')}`;
}

/* ─── Generic fetch helper (unwraps {success,data}) ──────────────────────────── */

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const method = init?.method ?? 'GET';
  const hasJsonBody = init?.body != null && typeof init.body === 'string';
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(hasJsonBody ? { 'Content-Type': 'application/json' } : {}),
      ...authHeader(),
      ...(init?.headers as Record<string, string> | undefined ?? {}),
    },
  });
  const json = (await res.json()) as { success?: boolean; data?: T; error?: string };
  if (!res.ok || json.success === false) {
    throw new Error(json.error ?? `Request failed (HTTP ${res.status}) [${method} ${url}]`);
  }
  return json.data as T;
}

/** Trigger a browser download from a Blob. */
function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/* ════════════════════════════════════════════════════════════════════════════
   Category management
   ════════════════════════════════════════════════════════════════════════════ */

interface CatFormState {
  code: string; name: string; description: string; sortOrder: number; isActive: boolean;
}

function CategoryModal({
  editing, onSave, onClose, saving,
}: {
  editing: RewardCategory | null;
  onSave: (data: CatFormState) => void;
  onClose: () => void;
  saving: boolean;
}) {
  const [form, setForm] = useState<CatFormState>(
    editing
      ? {
          code: editing.code, name: editing.name, description: editing.description ?? '',
          sortOrder: editing.sortOrder ?? 0, isActive: editing.isActive,
        }
      : { code: '', name: '', description: '', sortOrder: 0, isActive: true },
  );
  const [err, setErr] = useState('');

  const submit = () => {
    if (!form.code.trim() || !form.name.trim()) { setErr('Code and name are required'); return; }
    onSave(form);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-bold text-gray-900">
            {editing ? 'Edit Category' : 'New Category'}
          </h2>
          <button onClick={onClose} className="p-1.5 rounded-full hover:bg-gray-100 text-gray-400">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1">
            <label className="text-xs font-medium text-gray-700">Code *</label>
            <input
              value={form.code}
              onChange={(e) => setForm((f) => ({ ...f, code: e.target.value }))}
              disabled={!!editing}
              placeholder="VOUCHERS"
              className="w-full text-sm border border-gray-200 rounded-xl px-3 py-2 disabled:bg-gray-50 disabled:text-gray-400 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-gray-700">Sort order</label>
            <input
              type="number"
              value={form.sortOrder}
              onChange={(e) => setForm((f) => ({ ...f, sortOrder: parseInt(e.target.value) || 0 }))}
              className="w-full text-sm border border-gray-200 rounded-xl px-3 py-2 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
            />
          </div>
        </div>

        <div className="space-y-1">
          <label className="text-xs font-medium text-gray-700">Name *</label>
          <input
            value={form.name}
            onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            placeholder="Vouchers"
            className="w-full text-sm border border-gray-200 rounded-xl px-3 py-2 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
          />
        </div>

        <div className="space-y-1">
          <label className="text-xs font-medium text-gray-700">Description</label>
          <input
            value={form.description}
            onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
            className="w-full text-sm border border-gray-200 rounded-xl px-3 py-2 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
          />
        </div>

        {err && <p className="text-xs text-red-500">{err}</p>}

        <div className="flex gap-3 pt-1">
          <button onClick={onClose} className="flex-1 py-2.5 border border-gray-200 rounded-xl text-sm font-medium text-gray-700 hover:bg-gray-50">
            Cancel
          </button>
          <button
            onClick={submit}
            disabled={saving}
            className="flex-1 py-2.5 bg-[var(--brand-primary)] text-white rounded-xl text-sm font-semibold hover:bg-[var(--brand-primary-dark)] disabled:opacity-50"
          >
            {saving ? 'Saving…' : editing ? 'Save' : 'Create'}
          </button>
        </div>
      </div>
    </div>
  );
}

function CategorySection({
  categories, onReload,
}: {
  categories: RewardCategory[];
  onReload: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [modal, setModal] = useState(false);
  const [editing, setEditing] = useState<RewardCategory | null>(null);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  const save = async (data: CatFormState) => {
    setSaving(true); setErr('');
    try {
      if (editing) {
        await apiJson(`/api/admin/rewards/categories/${editing.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            name: data.name, description: data.description || null,
            sortOrder: data.sortOrder, isActive: data.isActive,
          }),
        });
      } else {
        await apiJson('/api/admin/rewards/categories', {
          method: 'POST',
          body: JSON.stringify({
            code: data.code, name: data.name,
            description: data.description || undefined, sortOrder: data.sortOrder,
          }),
        });
      }
      setModal(false); setEditing(null);
      onReload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const deactivate = async (cat: RewardCategory) => {
    setErr('');
    try {
      await apiJson(`/api/admin/rewards/categories/${cat.id}`, { method: 'DELETE' });
      onReload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not deactivate (it may still have items)');
    }
  };

  // Reactivate an inactive category. The backend deactivate is a reversible isActive=false
  // toggle (RewardCategory has no soft-delete), so PATCH { isActive: true } turns it back on.
  // Without this, an inactive category had no way back (the edit modal has no active control).
  const activate = async (cat: RewardCategory) => {
    setErr('');
    try {
      await apiJson(`/api/admin/rewards/categories/${cat.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: true }),
      });
      onReload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not activate the category');
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
      <button
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center justify-between px-5 py-4 text-left hover:bg-gray-50 transition-colors"
      >
        <div className="flex items-center gap-2">
          <Layers className="h-4 w-4 text-[var(--brand-primary)]" />
          <h2 className="text-sm font-bold text-gray-900">Categories</h2>
          <span className="text-xs text-gray-400">({categories.length})</span>
        </div>
        <ChevronDown className={`h-4 w-4 text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div className="border-t border-gray-100 p-5 space-y-3">
          {err && (
            <div className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2 text-sm text-red-700">
              <XCircle className="w-4 h-4 shrink-0" /> {err}
            </div>
          )}
          <div className="flex justify-end">
            <button
              onClick={() => { setEditing(null); setModal(true); }}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-[var(--brand-primary)] text-white rounded-lg text-xs font-semibold hover:bg-[var(--brand-primary-dark)]"
            >
              <Plus className="h-3.5 w-3.5" /> Add Category
            </button>
          </div>

          {categories.length === 0 ? (
            <p className="text-sm text-gray-400 text-center py-4">No categories yet.</p>
          ) : (
            <div className="divide-y divide-gray-100 border border-gray-100 rounded-xl">
              {categories.map((c) => (
                <div key={c.id} className="flex items-center gap-3 px-4 py-2.5">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-gray-900 truncate">
                      {c.name}
                      <span className="ml-2 text-[10px] font-mono text-gray-400">{c.code}</span>
                    </p>
                    {c.description && <p className="text-xs text-gray-400 truncate">{c.description}</p>}
                  </div>
                  <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full border ${c.isActive ? STATUS_BADGE.ACTIVE : STATUS_BADGE.INACTIVE}`}>
                    {c.isActive ? 'Active' : 'Inactive'}
                  </span>
                  <button
                    onClick={() => { setEditing(c); setModal(true); }}
                    className="p-1.5 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-50"
                    aria-label="Edit category"
                  >
                    <Edit2 className="h-3.5 w-3.5" />
                  </button>
                  {c.isActive ? (
                    <button
                      onClick={() => deactivate(c)}
                      className="p-1.5 rounded-lg text-gray-400 hover:text-red-500 hover:bg-red-50"
                      aria-label="Deactivate category"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  ) : (
                    <button
                      onClick={() => activate(c)}
                      className="px-2 py-1 rounded-lg text-[11px] font-semibold text-emerald-600 hover:bg-emerald-50"
                      aria-label="Activate category"
                    >
                      Activate
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {modal && (
        <CategoryModal
          editing={editing}
          saving={saving}
          onSave={save}
          onClose={() => { setModal(false); setEditing(null); }}
        />
      )}
    </div>
  );
}

/* ════════════════════════════════════════════════════════════════════════════
   Catalog item modal
   ════════════════════════════════════════════════════════════════════════════ */

interface ItemFormState {
  categoryId: string;
  code: string;
  name: string;
  description: string;
  imageUrls: string[];
  redemptionMode: PayoutMode;
  /** Only meaningful when redemptionMode === GIFT_CARD */
  voucherMode: VoucherMode;
  mrpRupees: string;            // optional ₹ input → mrpPaise
  sellingValueRupees: string;   // ₹ input → sellingValuePaise (cost basis + FIXED price driver)
  minRedemptionPoints: string;
  maxRedemptionPoints: string;
  stockTracked: boolean;
  stockQuantity: number;
  /** Optional reason saved on the stock-history row when this save changes the stock. */
  stockReason: string;
  termsAndConditions: string;
  status: CatalogStatus;
  /** Hubble Money productId — enables auto-issuance for a GIFT_CARD item (optional). */
  hubbleProductId: string;
  /** Hubble "choose from amounts" — the ₹ amounts members may pick (ascending). [] = not used. */
  hubbleDenominations: number[];
}

function blankItemForm(categoryId: string): ItemFormState {
  return {
    categoryId,
    code: '', name: '', description: '', imageUrls: [],
    redemptionMode: 'GIFT_CARD', voucherMode: 'FIXED',
    mrpRupees: '', sellingValueRupees: '',
    minRedemptionPoints: '', maxRedemptionPoints: '',
    stockTracked: false, stockQuantity: 0, stockReason: '',
    termsAndConditions: '', status: 'ACTIVE',
    hubbleProductId: '',
    hubbleDenominations: [],
  };
}

type HubbleLoadState =
  | { status: 'idle' }
  | { status: 'loading'; forId: string }
  | { status: 'ok'; forId: string; data: HubbleProductLookup }
  | { status: 'error'; forId: string; error: string };

const fmtInr = (n: number) => `₹${n.toLocaleString('en-IN')}`;

function ItemModal({
  editing, categories, conversionRate, onSave, onClose, saving,
}: {
  editing: CatalogItem | null;
  categories: RewardCategory[];
  /** Live tenant conversion rate (points-per-₹) for the derived-points preview; null when not loaded. */
  conversionRate: number | null;
  onSave: (payload: Record<string, unknown>) => void;
  onClose: () => void;
  saving: boolean;
}) {
  const activeCats = categories.filter((c) => c.isActive);

  const [form, setForm] = useState<ItemFormState>(() => {
    if (!editing) return blankItemForm(activeCats[0]?.id ?? '');
    // FREE_AMOUNT applies to gift cards AND cash modes (UPI / BANK_TRANSFER):
    // pointsCost 0 with a configured minimum.
    const isFree = supportsFreeAmount(editing.redemptionMode)
      && editing.pointsCost === 0
      && (editing.minRedemptionPoints ?? 0) >= 1;
    return {
      categoryId: editing.categoryId,
      code: editing.code,
      name: editing.name,
      description: editing.description ?? '',
      imageUrls: Array.isArray(editing.imageUrls) ? editing.imageUrls : [],
      // Collapse a stored-UPI cash item onto the canonical "Cash Payout" (BANK_TRANSFER)
      // option so the single dropdown entry shows selected and a re-save persists
      // BANK_TRANSFER. Still a cash mode → supportsFreeAmount / free-amount config intact.
      redemptionMode: canonicalRedemptionMode(editing.redemptionMode) as PayoutMode,
      voucherMode: isFree ? 'FREE_AMOUNT' : 'FIXED',
      mrpRupees: editing.mrpPaise != null ? String(editing.mrpPaise / 100) : '',
      sellingValueRupees: editing.sellingValuePaise != null ? String(editing.sellingValuePaise / 100) : '',
      minRedemptionPoints: editing.minRedemptionPoints != null ? String(editing.minRedemptionPoints) : '',
      maxRedemptionPoints: editing.maxRedemptionPoints != null ? String(editing.maxRedemptionPoints) : '',
      stockTracked: editing.stockQuantity != null,
      stockQuantity: editing.stockQuantity ?? 0,
      stockReason: '',
      termsAndConditions: editing.termsAndConditions ?? '',
      status: editing.status,
      hubbleProductId: editing.metadata?.hubbleProductId ?? '',
      hubbleDenominations: Array.isArray(editing.metadata?.hubbleDenominations)
        ? editing.metadata!.hubbleDenominations!.filter((n) => Number.isInteger(n) && n > 0)
        : [],
    };
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Block Save while a gift image is still uploading — otherwise saving mid-upload
  // persists without the image and the onChange lands after the modal unmounts.
  const [imgUploading, setImgUploading] = useState(false);

  const set = <K extends keyof ItemFormState>(k: K, v: ItemFormState[K]) =>
    setForm((f) => ({ ...f, [k]: v }));

  // ── Hubble "Load from Hubble" (brand type + amounts) ──────────────────────────────
  const [hubbleLoad, setHubbleLoad] = useState<HubbleLoadState>({ status: 'idle' });
  // "750,5" / "1,2" / a pasted decimal → "Check the amount" (never shrunk to a guess) — the shared
  // rule: shown only after a commit (blur / Enter / paste / an "Add amount" tap) that found the text
  // invalid, cleared on the next edit; the button is not disabled for it.
  const customAmountField = useWholeRupeeField();
  const customAmount = customAmountField.value;
  const customAmountInvalidShown = customAmountField.showInvalid;
  const hubbleId = form.hubbleProductId.trim();
  // A result is only shown for the id it was loaded for (editing the id makes it stale).
  const hubbleResult = hubbleLoad.status !== 'idle' && hubbleLoad.forId === hubbleId ? hubbleLoad : null;
  const hubbleData = hubbleResult?.status === 'ok' ? hubbleResult.data : null;

  const loadFromHubble = useCallback(async (productId: string) => {
    if (!productId) return;
    setHubbleLoad({ status: 'loading', forId: productId });
    try {
      const data = await apiJson<HubbleProductLookup>(
        `/api/admin/rewards/hubble-products/${encodeURIComponent(productId)}`,
      );
      const p = data?.product;
      if (
        !p || (p.denominationType !== 'FIXED' && p.denominationType !== 'FLEXIBLE') ||
        !Array.isArray(p.denominations) || typeof data.conversionRate !== 'number'
      ) {
        throw new Error('The API returned an unexpected response for this product.');
      }
      setHubbleLoad({ status: 'ok', forId: productId, data });
    } catch (e) {
      setHubbleLoad({ status: 'error', forId: productId, error: (e as Error).message || 'Could not load via API' });
    }
  }, []);

  // Editing an item that already has a Hubble product → load it once so the admin sees the
  // brand's real amounts next to the saved choice (after mount; never during render).
  const initialHubbleId = useRef(editing?.redemptionMode === 'GIFT_CARD' ? (editing.metadata?.hubbleProductId ?? '').trim() : '');
  useEffect(() => {
    if (initialHubbleId.current) void loadFromHubble(initialHubbleId.current);
  }, [loadFromHubble]);

  const toggleDenomination = (amt: number) =>
    setForm((f) => {
      const has = f.hubbleDenominations.includes(amt);
      const next = has ? f.hubbleDenominations.filter((d) => d !== amt) : [...f.hubbleDenominations, amt];
      return { ...f, hubbleDenominations: next.sort((a, b) => a - b) };
    });

  const addCustomAmount = () => {
    if (!customAmountField.checkBeforeSubmit()) return; // "Check the amount" — not added
    const amt = customAmountField.amount ?? 0;
    const p = hubbleData?.product;
    let err = '';
    if (!Number.isInteger(amt) || amt <= 0) err = 'Enter a whole-rupee amount';
    else if (p?.minValue != null && amt < p.minValue) err = `The API minimum for this brand is ${fmtInr(p.minValue)}`;
    else if (p?.maxValue != null && amt > p.maxValue) err = `The API maximum for this brand is ${fmtInr(p.maxValue)}`;
    else if (hubbleData && amt < hubbleData.minVoucherFreeAmount) err = `Below this program's minimum voucher amount (${fmtInr(hubbleData.minVoucherFreeAmount)})`;
    if (err) { setErrors((e) => ({ ...e, hubbleDenominations: err })); return; }
    setErrors(({ hubbleDenominations: _drop, ...rest }) => rest);
    setForm((f) => (f.hubbleDenominations.includes(amt)
      ? f
      : { ...f, hubbleDenominations: [...f.hubbleDenominations, amt].sort((a, b) => a - b) }));
    customAmountField.reset();
  };

  /** Manual "add an amount" row (FLEXIBLE brand, or a FIXED brand whose list Hubble didn't return). */
  const customAmountRow = (
    <div className="space-y-1">
      <div className="flex gap-2 items-center">
        <input
          value={customAmount}
          {...customAmountField.inputProps}
          placeholder="e.g. 500"
          aria-label="Amount to offer"
          aria-invalid={customAmountInvalidShown ? true : undefined}
          aria-describedby={customAmountInvalidShown ? 'custom-amount-error' : undefined}
          className={`w-28 text-sm border rounded-lg px-2 py-1.5 bg-white ${customAmountInvalidShown ? 'border-red-300' : 'border-gray-200'}`}
        />
        <button
          type="button"
          onClick={addCustomAmount}
          disabled={!customAmount}
          className="text-xs font-medium px-3 py-1.5 rounded-lg bg-blue-600 text-white disabled:opacity-50"
        >
          Add amount
        </button>
      </div>
      {customAmountInvalidShown && (
        <p id="custom-amount-error" role="alert" className="text-xs text-red-600">{WHOLE_RUPEE_INVALID_MESSAGE}</p>
      )}
    </div>
  );

  /** FLEXIBLE brand → use Hubble's limits as the free range (in points at the live rate). */
  const applyHubbleRange = () => {
    if (!hubbleData) return;
    const { product, conversionRate: rate } = hubbleData;
    const minInr = Math.max(product.minValue ?? 1, hubbleData.minVoucherFreeAmount || 0);
    setForm((f) => ({
      ...f,
      voucherMode: 'FREE_AMOUNT',
      hubbleDenominations: [],
      minRedemptionPoints: String(Math.ceil(minInr * rate)),
      maxRedemptionPoints: product.maxValue != null ? String(Math.floor(product.maxValue * rate)) : f.maxRedemptionPoints,
    }));
  };

  const isCashMode = CASH_REDEMPTION_MODES.has(form.redemptionMode);
  // Free-amount config is available for gift cards and cash modes (UPI / BANK_TRANSFER).
  const canFreeAmount = supportsFreeAmount(form.redemptionMode);
  // Hubble "choose from amounts": a GIFT_CARD with a productId and at least one chosen amount.
  // The backend stores it as a variable-amount item whose points band derives from the list.
  const usesAmountList =
    form.redemptionMode === 'GIFT_CARD' && !!hubbleId && form.hubbleDenominations.length > 0;
  const isFreeAmount = canFreeAmount && form.voucherMode === 'FREE_AMOUNT' && !usesAmountList;

  // PURE DERIVE: for a FIXED item the points cost is DERIVED server-side from the ₹ selling
  // value × the tenant conversion rate. Show a read-only preview of that derivation when the
  // rate is available client-side (fetched from /api/settings); otherwise skip the preview —
  // the saved item's points show in the list. Never hardcode a rate.
  const sellingPaise = parseRupeesToPaise(form.sellingValueRupees);
  const derivedPoints =
    !isFreeAmount && conversionRate != null
      ? derivePointsCost(sellingPaise, conversionRate)
      : null;

  const validate = (): boolean => {
    const e: Record<string, string> = {};
    if (!form.categoryId) e.categoryId = 'Pick a category';
    if (!form.code.trim()) e.code = 'Code is required';
    if (!form.name.trim()) e.name = 'Name is required';
    if (usesAmountList) {
      // Amounts come from the Hubble list (the server re-validates against the live brand);
      // no points band or selling value is entered for this kind of item.
    } else if (
      isFreeAmount &&
      form.redemptionMode === 'GIFT_CARD' &&
      hubbleData?.product.denominationType === 'FIXED'
    ) {
      // A typed range can't be honoured by a fixed-denomination brand (₹277 would be refused).
      e.hubbleDenominations = `${hubbleData.product.name} only issues fixed amounts — choose the amounts to offer instead of a free range.`;
    } else if (isFreeAmount) {
      const min = parseInt(form.minRedemptionPoints);
      const max = parseInt(form.maxRedemptionPoints);
      if (!min || min < 1) e.minRedemptionPoints = 'Min must be ≥ 1 for a free-amount item';
      // Max is REQUIRED for a free-amount voucher: the backend treats an item as
      // free-amount only when BOTH bounds are set, so a blank max saves an
      // un-redeemable voucher ("must cost a positive number of points" at redeem).
      if (!max || max < 1) e.maxRedemptionPoints = 'Max is required (≥ 1) for a free-amount item';
      else if (min && max < min) e.maxRedemptionPoints = 'Max must be ≥ min';
    } else {
      // Pure derive: selling value is now the REQUIRED price driver for a fixed item
      // (the backend derives pointsCost from it); there is no manual points input.
      const sv = parseFloat(form.sellingValueRupees);
      if (!form.sellingValueRupees.trim() || !Number.isFinite(sv) || sv <= 0) {
        e.sellingValueRupees = 'Selling value (₹) is required for a fixed-price reward';
      }
    }
    // Selling value (optional) can't exceed MRP when both are entered (mirrors the backend bound).
    if (form.sellingValueRupees.trim() && form.mrpRupees.trim()) {
      const sv = parseFloat(form.sellingValueRupees);
      const mrp = parseFloat(form.mrpRupees);
      if (Number.isFinite(sv) && Number.isFinite(mrp) && sv > mrp) {
        e.sellingValueRupees = 'Selling value cannot exceed MRP';
      }
    }
    setErrors(e);
    return Object.keys(e).length === 0;
  };

  const submit = () => {
    if (!validate()) return;
    const stockChanged = (form.stockTracked ? form.stockQuantity : null) !== (editing ? editing.stockQuantity ?? null : null);
    // Build the backend payload following the FIXED / FREE_AMOUNT voucher convention.
    const payload: Record<string, unknown> = {
      categoryId: form.categoryId,
      code: form.code.trim(),
      name: form.name.trim(),
      description: form.description.trim() || undefined,
      imageUrls: form.imageUrls,
      redemptionMode: form.redemptionMode,
      status: form.status,
      termsAndConditions: form.termsAndConditions.trim() || undefined,
    };
    // Stock: always on create; on an edit ONLY when the admin changed it in this window — a save of other fields
    // from a window opened before a redemption must never write the old figure back (and log it as an edit).
    if (!editing || stockChanged) payload.stockQuantity = form.stockTracked ? form.stockQuantity : null;
    // Stock history: an optional reason rides along only when this save changes the stock.
    if (stockChanged && form.stockReason.trim()) payload.stockReason = form.stockReason.trim();
    // Hubble auto-issuance productId — only meaningful for a GIFT_CARD voucher. Send it
    // (even empty, to CLEAR) whenever editing a gift card; a blank disables auto-issuance.
    if (form.redemptionMode === 'GIFT_CARD') {
      payload.hubbleProductId = form.hubbleProductId.trim();
      // Hubble amounts list: send it when used; send [] to CLEAR a previously saved list;
      // otherwise omit (a non-Hubble item's payload is unchanged).
      if (usesAmountList) payload.hubbleDenominations = form.hubbleDenominations;
      else if ((editing?.metadata?.hubbleDenominations?.length ?? 0) > 0) payload.hubbleDenominations = [];
    }
    if (form.mrpRupees.trim()) {
      payload.mrpPaise = Math.round(parseFloat(form.mrpRupees) * 100);
    }
    // Optional ₹ selling value (cost basis). Blank = leave unset. The backend bounds it
    // (sellingValuePaise <= mrpPaise) and uses it for the rate-independent slash + 194R freeze.
    if (form.sellingValueRupees.trim() && !usesAmountList) {
      payload.sellingValuePaise = Math.round(parseFloat(form.sellingValueRupees) * 100);
    }
    if (usesAmountList) {
      // The backend derives the points band from the chosen amounts × the tenant rate —
      // no min/max is sent (it would be overridden anyway).
    } else if (isFreeAmount) {
      // Pure derive: pointsCost is NOT sent (the backend keeps it 0 for a banded item);
      // the admin sets the points band. forbidNonWhitelisted would 400 a stray pointsCost.
      payload.minRedemptionPoints = parseInt(form.minRedemptionPoints);
      payload.maxRedemptionPoints = form.maxRedemptionPoints.trim()
        ? parseInt(form.maxRedemptionPoints)
        : null;
    } else {
      // Pure derive: no pointsCost sent — the backend derives it from sellingValuePaise ×
      // the tenant conversion rate. Clear any stale free-amount bounds.
      payload.minRedemptionPoints = null;
      payload.maxRedemptionPoints = null;
    }
    onSave(payload);
  };

  const inputCls = (key: string) =>
    `w-full text-sm border rounded-xl px-3 py-2 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)] ${
      errors[key] ? 'border-red-400' : 'border-gray-200'
    }`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100 shrink-0">
          <h2 className="text-base font-bold text-gray-900">
            {editing ? 'Edit Reward' : 'Add Reward'}
          </h2>
          <button onClick={onClose} className="p-1.5 rounded-full hover:bg-gray-100 text-gray-400">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="overflow-y-auto flex-1 px-6 py-5 space-y-5">
          {/* Category + code */}
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-xs font-medium text-gray-700">Category *</label>
              <div className="relative">
                <select
                  value={form.categoryId}
                  onChange={(e) => set('categoryId', e.target.value)}
                  className={`${inputCls('categoryId')} appearance-none bg-white pr-8`}
                >
                  <option value="">— Select —</option>
                  {activeCats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
                <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-gray-400 pointer-events-none" />
              </div>
              {errors.categoryId && <p className="text-xs text-red-500">{errors.categoryId}</p>}
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-gray-700">Item code *</label>
              <input
                value={form.code}
                onChange={(e) => set('code', e.target.value)}
                disabled={!!editing}
                placeholder="AMZ-500"
                className={`${inputCls('code')} disabled:bg-gray-50 disabled:text-gray-400`}
              />
              {errors.code && <p className="text-xs text-red-500">{errors.code}</p>}
            </div>
          </div>

          {/* Name */}
          <div className="space-y-1">
            <label className="text-xs font-medium text-gray-700">Name *</label>
            <input
              value={form.name}
              onChange={(e) => set('name', e.target.value)}
              placeholder="Amazon Voucher ₹500"
              className={inputCls('name')}
            />
            {errors.name && <p className="text-xs text-red-500">{errors.name}</p>}
          </div>

          {/* Description */}
          <div className="space-y-1">
            <label className="text-xs font-medium text-gray-700">Description</label>
            <textarea
              value={form.description}
              onChange={(e) => set('description', e.target.value)}
              rows={2}
              className="w-full text-sm border border-gray-200 rounded-xl px-3 py-2 resize-none focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
            />
          </div>

          {/* Images — REAL file upload to the shared gift-image endpoint */}
          <div className="space-y-1">
            <label className="text-xs font-medium text-gray-700">Images</label>
            <GiftImageUpload
              value={form.imageUrls}
              onChange={(urls) => set('imageUrls', urls)}
              onUploadingChange={setImgUploading}
            />
            <p className="text-[10px] text-gray-400">PNG/JPG/WEBP/GIF, max 5 MB each. Shown to members in the reward catalogue.</p>
          </div>

          {/* Redemption mode */}
          <div className="space-y-1">
            <label className="text-xs font-medium text-gray-700">Redemption mode *</label>
            <div className="relative">
              <select
                value={form.redemptionMode}
                onChange={(e) => set('redemptionMode', e.target.value as PayoutMode)}
                className="w-full text-sm border border-gray-200 rounded-xl px-3 py-2 appearance-none bg-white pr-8 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
              >
                {REDEMPTION_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
              <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-gray-400 pointer-events-none" />
            </div>
          </div>

          {/* Denomination config — gift cards AND cash modes (UPI / BANK_TRANSFER). */}
          {canFreeAmount && (
            <div className="rounded-xl border border-amber-100 bg-amber-50 p-4 space-y-4">
              <div className="flex items-center gap-2">
                {isCashMode
                  ? <Banknote className="h-4 w-4 text-amber-600 shrink-0" />
                  : <Ticket className="h-4 w-4 text-amber-600 shrink-0" />}
                <p className="text-sm font-semibold text-amber-900">
                  {isCashMode ? 'Cash Payout Configuration' : 'Voucher Configuration'}
                </p>
              </div>
              {usesAmountList ? (
                <p className="text-xs text-amber-900" data-testid="amount-list-note">
                  Members choose from the API amounts selected below
                  ({form.hubbleDenominations.map(fmtInr).join(' · ')}). Points = amount × this program&apos;s conversion rate.
                </p>
              ) : (
              <>
              <div className="flex gap-3">
                {(['FIXED', 'FREE_AMOUNT'] as VoucherMode[]).map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => set('voucherMode', t)}
                    className={`flex-1 py-2.5 rounded-xl text-sm font-medium border-2 transition-all ${
                      form.voucherMode === t
                        ? 'border-amber-500 bg-amber-500 text-white'
                        : 'border-gray-200 bg-white text-gray-600 hover:border-amber-300'
                    }`}
                  >
                    {t === 'FIXED' ? '🎯 Fixed' : '✏️ Free Amount'}
                  </button>
                ))}
              </div>
              <p className="text-[10px] text-gray-500">
                {isFreeAmount
                  ? 'pointsCost = 0; the partner redeems any amount whose points fall in the min/max range below.'
                  : isCashMode
                  ? 'Fixed points cost paid out as cash.'
                  : 'Fixed face value redeemed for a set points cost.'}
              </p>
              </>
              )}

              {isFreeAmount && (
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-gray-700">Minimum redemption (points) *</label>
                    <input
                      type="number"
                      value={form.minRedemptionPoints}
                      onChange={(e) => set('minRedemptionPoints', e.target.value)}
                      placeholder="100"
                      className={inputCls('minRedemptionPoints')}
                    />
                    {errors.minRedemptionPoints && <p className="text-xs text-red-500">{errors.minRedemptionPoints}</p>}
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-gray-700">Max points *</label>
                    <input
                      type="number"
                      value={form.maxRedemptionPoints}
                      onChange={(e) => set('maxRedemptionPoints', e.target.value)}
                      placeholder="e.g. 5000"
                      className={inputCls('maxRedemptionPoints')}
                    />
                    {errors.maxRedemptionPoints && <p className="text-xs text-red-500">{errors.maxRedemptionPoints}</p>}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Hubble auto-issuance (GIFT_CARD only). When set + the tenant flag is on
              (Bajaj), a confirmed redemption auto-issues the Amazon Pay voucher. */}
          {form.redemptionMode === 'GIFT_CARD' && (
            <div className="space-y-1">
              <label className="text-xs font-medium text-gray-700">
                API product ID <span className="text-gray-400 font-normal">(auto-issue voucher via API)</span>
              </label>
              <div className="flex gap-2">
                <input
                  value={form.hubbleProductId}
                  onChange={(e) => set('hubbleProductId', e.target.value)}
                  placeholder="e.g. amazon-pay-product-id (leave blank for manual fulfilment)"
                  aria-label="API product ID"
                  className="flex-1 min-w-0 text-sm border border-gray-200 rounded-xl px-3 py-2 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
                />
                <button
                  type="button"
                  onClick={() => void loadFromHubble(hubbleId)}
                  disabled={!hubbleId || hubbleResult?.status === 'loading'}
                  className="shrink-0 inline-flex items-center gap-1.5 text-xs font-medium px-3 py-2 rounded-xl border border-gray-200 text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${hubbleResult?.status === 'loading' ? 'animate-spin' : ''}`} />
                  {hubbleResult?.status === 'loading' ? 'Loading…' : 'Load via API'}
                </button>
              </div>
              <p className="text-[10px] text-gray-400">
                Set the API product ID to auto-issue this voucher on redemption
                (enabled only for programs with API voucher issuance on). Blank = manual fulfilment.
                Use “Load via API” to see the amounts this brand can issue.
              </p>

              {hubbleResult?.status === 'error' && (
                <p role="alert" className="flex items-start gap-1.5 text-xs text-red-600">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  {hubbleResult.error}
                </p>
              )}

              {hubbleData && (
                <div className="mt-2 rounded-xl border border-blue-100 bg-blue-50/60 p-3 space-y-3" data-testid="hubble-product-panel">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-semibold text-gray-900">{hubbleData.product.name}</p>
                    <span className="text-[10px] font-bold uppercase tracking-wide px-2 py-0.5 rounded-full bg-white border border-blue-200 text-blue-700">
                      {hubbleData.product.denominationType === 'FIXED' ? 'Fixed amounts' : 'Flexible amount'}
                    </span>
                  </div>

                  {hubbleData.product.denominationType === 'FIXED' ? (
                    hubbleData.product.denominations.length === 0 ? (
                      /* Hubble didn't return this FIXED brand's face values — UNKNOWN, not "none":
                         the admin enters them by hand (whole rupees, ≥ program minimum); Hubble still
                         validates each order. */
                      <div className="space-y-2">
                        <p className="text-xs text-amber-800" data-testid="fixed-list-unknown">
                          The API didn&apos;t return its amounts — enter the amounts the API shows for this brand.
                        </p>
                        {customAmountRow}
                      </div>
                    ) : (
                      <fieldset className="space-y-1.5">
                        <legend className="text-xs text-gray-700 mb-1">
                          This brand only issues these amounts. Tick the ones members can choose:
                        </legend>
                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                          {hubbleData.product.denominations.map((amt) => {
                            const belowFloor = amt < (hubbleData.minVoucherFreeAmount || 0);
                            const checked = form.hubbleDenominations.includes(amt);
                            return (
                              <label
                                key={amt}
                                className={`flex items-center gap-2 rounded-lg border px-2 py-1.5 text-xs bg-white ${
                                  belowFloor ? 'opacity-50 border-gray-100' : checked ? 'border-blue-400' : 'border-gray-200'
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  disabled={belowFloor && !checked}
                                  onChange={() => toggleDenomination(amt)}
                                  aria-label={`Offer ${fmtInr(amt)}`}
                                />
                                <span className="font-semibold text-gray-900">{fmtInr(amt)}</span>
                                <span className="text-gray-400 ml-auto">
                                  {belowFloor ? 'below min' : `${fmtPts(pointsForAmount(amt, hubbleData.conversionRate))} pts`}
                                </span>
                              </label>
                            );
                          })}
                        </div>
                        {(hubbleData.minVoucherFreeAmount || 0) > 0 && (
                          <p className="text-[10px] text-gray-500">
                            Amounts below this program&apos;s minimum voucher amount ({fmtInr(hubbleData.minVoucherFreeAmount)}) can&apos;t be offered.
                          </p>
                        )}
                      </fieldset>
                    )
                  ) : (
                    <div className="space-y-2">
                      <p className="text-xs text-gray-700">
                        The API issues any whole-rupee amount from{' '}
                        <strong>{hubbleData.product.minValue != null ? fmtInr(hubbleData.product.minValue) : '—'}</strong> to{' '}
                        <strong>{hubbleData.product.maxValue != null ? fmtInr(hubbleData.product.maxValue) : '—'}</strong>.
                        Let members type an amount in a range, or offer specific amounts.
                      </p>
                      <button
                        type="button"
                        onClick={applyHubbleRange}
                        className="text-xs font-medium px-3 py-1.5 rounded-lg border border-blue-200 bg-white text-blue-700 hover:bg-blue-50"
                      >
                        Use the API range (members type an amount)
                      </button>
                      {customAmountRow}
                    </div>
                  )}
                </div>
              )}

              {/* The chosen amounts (always visible, even before / without a Hubble load). */}
              {form.hubbleDenominations.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1" aria-label="Amounts offered">
                  {form.hubbleDenominations.map((amt) => (
                    <span key={amt} className="inline-flex items-center gap-1 text-xs bg-white border border-gray-200 rounded-full pl-2 pr-1 py-0.5">
                      {fmtInr(amt)}
                      <button
                        type="button"
                        onClick={() => toggleDenomination(amt)}
                        aria-label={`Remove ${fmtInr(amt)}`}
                        className="p-0.5 rounded-full hover:bg-gray-100 text-gray-400"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              {errors.hubbleDenominations && (
                <p className="text-xs text-red-500">{errors.hubbleDenominations}</p>
              )}
            </div>
          )}

          {/* Pricing (not shown for free-amount vouchers). Pure derive: the member's points
              cost is DERIVED from the ₹ selling value × the tenant conversion rate — there is
              no manual points input. Selling value is the required price driver. */}
          {!isFreeAmount && !usesAmountList && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-gray-700">Selling value (₹) *</label>
                  <input
                    type="number"
                    value={form.sellingValueRupees}
                    onChange={(e) => set('sellingValueRupees', e.target.value)}
                    placeholder="500"
                    className={inputCls('sellingValueRupees')}
                  />
                  {errors.sellingValueRupees
                    ? <p className="text-xs text-red-500">{errors.sellingValueRupees}</p>
                    : <p className="text-[10px] text-gray-400">Price driver — the member&apos;s points cost is derived from this. Must be ≤ MRP.</p>}
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-gray-700">MRP (₹)</label>
                  <input
                    type="number"
                    value={form.mrpRupees}
                    onChange={(e) => set('mrpRupees', e.target.value)}
                    placeholder="(optional)"
                    className="w-full text-sm border border-gray-200 rounded-xl px-3 py-2 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
                  />
                </div>
              </div>
              {/* Read-only derived-points preview (only when the tenant rate is available). */}
              {derivedPoints != null && derivedPoints > 0 && (
                <div className="flex items-center gap-2 rounded-xl border border-blue-100 bg-blue-50 px-3 py-2 text-xs text-blue-800" aria-live="polite">
                  <Info className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    ≈ <strong>{fmtPts(derivedPoints)} pts</strong> (at this tenant&apos;s conversion rate)
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Stock */}
          <div className="rounded-xl border border-gray-100 p-4 space-y-3">
            <button
              type="button"
              onClick={() => set('stockTracked', !form.stockTracked)}
              className="flex items-center gap-2 text-sm font-medium text-gray-700"
            >
              <span className={`w-9 h-5 rounded-full relative transition-colors ${form.stockTracked ? 'bg-[var(--brand-primary)]' : 'bg-gray-200'}`}>
                <span className={`absolute top-0.5 h-4 w-4 bg-white rounded-full transition-all ${form.stockTracked ? 'left-4' : 'left-0.5'}`} />
              </span>
              Track stock quantity
            </button>
            {form.stockTracked ? (
              <div className="space-y-1">
                <label className="text-xs text-gray-500">Stock quantity (0 forces OUT_OF_STOCK)</label>
                <input
                  type="number"
                  value={form.stockQuantity}
                  onChange={(e) => set('stockQuantity', parseInt(e.target.value) || 0)}
                  className="w-40 text-sm border border-gray-200 rounded-xl px-3 py-2 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
                />
              </div>
            ) : (
              <p className="text-[10px] text-gray-400">Untracked — always considered in stock.</p>
            )}
            {(form.stockTracked ? form.stockQuantity : null) !== (editing ? editing.stockQuantity ?? null : null) && (
              <div className="space-y-1">
                <label className="text-xs text-gray-500" htmlFor="stock-reason">
                  Reason for the stock change (optional — saved in Stock history)
                </label>
                <input
                  id="stock-reason"
                  value={form.stockReason}
                  onChange={(e) => set('stockReason', e.target.value)}
                  maxLength={300}
                  placeholder="e.g. Restocked from vendor"
                  className="w-full text-sm border border-gray-200 rounded-xl px-3 py-2 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
                />
              </div>
            )}
          </div>

          {/* Stock history (existing rewards only) */}
          {editing && <StockHistoryPanel rewardId={editing.id} />}

          {/* T&C */}
          <div className="space-y-1">
            <label className="text-xs font-medium text-gray-700">Terms &amp; conditions</label>
            <textarea
              value={form.termsAndConditions}
              onChange={(e) => set('termsAndConditions', e.target.value)}
              rows={2}
              className="w-full text-sm border border-gray-200 rounded-xl px-3 py-2 resize-none focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
            />
          </div>

          {/* Status */}
          <div className="space-y-1">
            <label className="text-xs font-medium text-gray-700">Status</label>
            <div className="relative">
              <select
                value={form.status}
                onChange={(e) => set('status', e.target.value)}
                className="w-full text-sm border border-gray-200 rounded-xl px-3 py-2 appearance-none bg-white pr-8 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
              >
                <option value="ACTIVE">Active</option>
                <option value="DRAFT">Draft</option>
                <option value="INACTIVE">Inactive</option>
                {/* Shown (not silently displayed as "Active") when the stored item is out of stock. */}
                {editing?.status === 'OUT_OF_STOCK' && <option value="OUT_OF_STOCK">Out of stock</option>}
              </select>
              <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-gray-400 pointer-events-none" />
            </div>
            {form.status === 'OUT_OF_STOCK' && form.stockTracked && form.stockQuantity > 0 && (
              <p className="text-[11px] text-amber-700" role="note">
                This reward is Out of stock. Raising the stock does not list it again by itself — choose Active above
                to show it to members.
              </p>
            )}
          </div>
        </div>

        <div className="flex gap-3 px-6 py-4 border-t border-gray-100 shrink-0">
          <button onClick={onClose} className="flex-1 py-2.5 border border-gray-200 rounded-xl text-sm font-medium text-gray-700 hover:bg-gray-50">
            Cancel
          </button>
          <button
            onClick={submit}
            disabled={saving || imgUploading}
            title={imgUploading ? 'Wait for the image to finish uploading' : undefined}
            className="flex-1 py-2.5 bg-[var(--brand-primary)] text-white rounded-xl text-sm font-semibold hover:bg-[var(--brand-primary-dark)] disabled:opacity-50"
          >
            {saving ? 'Saving…' : imgUploading ? 'Uploading image…' : editing ? 'Save Changes' : 'Add Reward'}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ─── Delete confirm ─────────────────────────────────────────────────────────── */

function DeleteModal({ item, onConfirm, onClose }: { item: CatalogItem; onConfirm: () => void; onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-full bg-red-100 flex items-center justify-center shrink-0">
            <AlertCircle className="h-5 w-5 text-red-500" />
          </div>
          <div>
            <p className="font-semibold text-gray-900 text-sm">Remove reward?</p>
            <p className="text-xs text-gray-500 mt-0.5">
              This soft-deletes <strong>{item.name}</strong> from the catalogue.
            </p>
          </div>
        </div>
        <div className="flex gap-3">
          <button onClick={onClose} className="flex-1 py-2.5 border border-gray-200 rounded-xl text-sm text-gray-700 hover:bg-gray-50">
            Cancel
          </button>
          <button onClick={onConfirm} className="flex-1 py-2.5 bg-red-500 text-white rounded-xl text-sm font-semibold hover:bg-red-600">
            Remove
          </button>
        </div>
      </div>
    </div>
  );
}

/* ════════════════════════════════════════════════════════════════════════════
   Catalogue tab
   ════════════════════════════════════════════════════════════════════════════ */

function CatalogueTab() {
  const perms = usePermissions();
  // Bumped after a reward save so the "Stock returns to review" list re-reads (its "Stock now" stays current).
  const [stockReviewKey, setStockReviewKey] = useState(0);
  const [categories, setCategories] = useState<RewardCategory[]>([]);
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [search, setSearch] = useState('');
  const [catFilter, setCatFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');

  const [modal, setModal] = useState(false);
  const [editing, setEditing] = useState<CatalogItem | null>(null);
  const [deleting, setDeleting] = useState<CatalogItem | null>(null);
  const [saving, setSaving] = useState(false);
  // Live tenant conversion rate (points-per-₹) for the derived-points preview in ItemModal.
  // Fetched from the REAL per-tenant settings (/api/settings → effective settings); null until
  // loaded or if unavailable (preview is then simply skipped — never hardcode a rate).
  const [conversionRate, setConversionRate] = useState<number | null>(null);

  const loadCategories = useCallback(async () => {
    try {
      const data = await apiJson<{ categories: RewardCategory[] }>('/api/admin/rewards/categories');
      setCategories(data.categories ?? []);
    } catch {
      /* surfaced via catalog error if both fail */
    }
  }, []);

  const loadConversionRate = useCallback(async () => {
    try {
      const data = await apiJson<{ conversionRate?: number }>('/api/settings');
      if (typeof data.conversionRate === 'number' && data.conversionRate > 0) {
        setConversionRate(data.conversionRate);
      }
    } catch {
      /* preview is optional — skip it when the rate can't be read */
    }
  }, []);

  const loadCatalog = useCallback(async () => {
    setLoading(true); setError('');
    try {
      // Every page (the API caps a page at 200): a tenant with >200 items (incl. inactive ones) must still
      // see — and be able to edit / restock / deactivate — item 201+. Any failed page fails the whole load.
      const all: CatalogItem[] = [];
      const seen = new Set<string>();
      for (let page = 1; page <= 50; page++) {
        const data = await apiJson<{ items: CatalogItem[]; pagination?: Pagination }>(
          `/api/admin/rewards/catalog?page=${page}&limit=200`,
        );
        for (const it of data.items ?? []) {
          if (seen.has(it.id)) continue;
          seen.add(it.id);
          all.push(it);
        }
        const pages = data.pagination?.pages;
        if (typeof pages !== 'number' || page >= pages || !(data.items ?? []).length) break;
        if (page === 50) throw new Error('The catalogue has more than 50 pages — stopped loading it.');
      }
      setItems(all);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load catalogue');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { loadCategories(); loadCatalog(); loadConversionRate(); }, [loadCategories, loadCatalog, loadConversionRate]);

  const saveItem = async (payload: Record<string, unknown>) => {
    setSaving(true); setError('');
    try {
      if (editing) {
        await apiJson(`/api/admin/rewards/catalog/${editing.id}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
      } else {
        await apiJson('/api/admin/rewards/catalog', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }
      setModal(false); setEditing(null);
      setStockReviewKey((k) => k + 1);
      await loadCatalog();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const removeItem = async (item: CatalogItem) => {
    setError('');
    try {
      await apiJson(`/api/admin/rewards/catalog/${item.id}`, { method: 'DELETE' });
      setDeleting(null);
      await loadCatalog();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Delete failed');
      setDeleting(null);
    }
  };

  const filtered = useMemo(() =>
    items.filter((it) => {
      const matchCat = catFilter === 'all' || it.categoryId === catFilter;
      const matchStatus = statusFilter === 'all' || it.status === statusFilter;
      const q = search.toLowerCase();
      const matchSearch = !q || it.name.toLowerCase().includes(q) || it.code.toLowerCase().includes(q);
      return matchCat && matchStatus && matchSearch;
    }),
  [items, catFilter, statusFilter, search]);

  const stats = useMemo(() => ({
    total: items.length,
    active: items.filter((i) => i.status === 'ACTIVE').length,
    outOfStock: items.filter((i) => i.status === 'OUT_OF_STOCK').length,
    vouchers: items.filter((i) => i.redemptionMode === 'GIFT_CARD').length,
  }), [items]);

  return (
    <div className="space-y-5">
      <CategorySection categories={categories} onReload={() => { loadCategories(); loadCatalog(); }} />

      {/* Stock returns to review — never silent: orders confirmed before stock history started. */}
      <StockReviewBanner
        key={stockReviewKey}
        canDecide={perms.has('rewards:manage_inventory')}
        permissionsPending={perms.role === 'GIFSY_STAFF' && !perms.ready}
        permissionsError={perms.error}
        onChanged={() => { void loadCatalog(); }}
      />

      {/* Stats */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[
          { label: 'Total Rewards', value: stats.total,      color: 'text-gray-900' },
          { label: 'Active',        value: stats.active,     color: 'text-green-600' },
          { label: 'Out of Stock',  value: stats.outOfStock, color: 'text-red-500' },
          { label: 'Vouchers',      value: stats.vouchers,   color: 'text-amber-600' },
        ].map((s) => (
          <div key={s.label} className="bg-white rounded-xl border border-gray-100 p-4 shadow-sm">
            <p className={`text-2xl font-bold ${s.color}`}>{s.value}</p>
            <p className="text-xs text-gray-500 mt-0.5">{s.label}</p>
          </div>
        ))}
      </div>

      {/* Toolbar */}
      <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search rewards or codes…"
              className="w-full pl-9 pr-4 py-2 text-sm border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
            />
          </div>
          <select
            value={catFilter}
            onChange={(e) => setCatFilter(e.target.value)}
            className="text-sm border border-gray-200 rounded-xl px-3 py-2 bg-white focus:outline-none focus:border-gray-400"
          >
            <option value="all">All categories</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="text-sm border border-gray-200 rounded-xl px-3 py-2 bg-white focus:outline-none focus:border-gray-400"
          >
            <option value="all">All statuses</option>
            <option value="ACTIVE">Active</option>
            <option value="DRAFT">Draft</option>
            <option value="INACTIVE">Inactive</option>
            <option value="OUT_OF_STOCK">Out of stock</option>
          </select>
          <button
            onClick={() => { setEditing(null); setModal(true); }}
            className="flex items-center gap-2 px-4 py-2 bg-[var(--brand-primary)] text-white rounded-xl text-sm font-semibold hover:bg-[var(--brand-primary-dark)]"
          >
            <Plus className="h-4 w-4" /> Add Reward
          </button>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2 text-sm text-red-700">
          <XCircle className="w-4 h-4 shrink-0" /> {error}
        </div>
      )}

      {/* Table */}
      {loading ? (
        <div className="flex items-center justify-center py-16" aria-label="Loading">
          <div className="w-6 h-6 border-2 border-gray-200 border-t-[var(--brand-primary)] rounded-full animate-spin" />
        </div>
      ) : filtered.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-16 bg-white rounded-2xl border border-gray-100">
          <Gift className="h-10 w-10 text-gray-300 mb-3" />
          <p className="text-sm font-medium text-gray-500">No rewards found</p>
        </div>
      ) : (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 text-left text-xs text-gray-400">
                  <th className="px-4 py-3 font-medium">Reward</th>
                  <th className="px-4 py-3 font-medium">Category</th>
                  <th className="px-4 py-3 font-medium">Mode</th>
                  <th className="px-4 py-3 font-medium">Points</th>
                  <th className="px-4 py-3 font-medium">Stock</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-50">
                {filtered.map((it) => {
                  const isFree = it.redemptionMode === 'GIFT_CARD'
                    && it.pointsCost === 0 && (it.minRedemptionPoints ?? 0) >= 1;
                  return (
                    <tr key={it.id} className="hover:bg-gray-50/50">
                      <td className="px-4 py-3">
                        <p className="font-medium text-gray-900">{it.name}</p>
                        <p className="text-[10px] font-mono text-gray-400">{it.code}</p>
                      </td>
                      <td className="px-4 py-3 text-gray-600">
                        <span className="inline-flex items-center gap-1 text-xs">
                          <Tag className="h-3 w-3 text-gray-400" />
                          {it.category?.name ?? '—'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-xs text-gray-600">{redemptionModeLabel(it.redemptionMode)}</td>
                      <td className="px-4 py-3">
                        {isFree ? (
                          <span className="text-xs text-purple-600 font-semibold">
                            {fmtPts(it.minRedemptionPoints ?? 0)}–{it.maxRedemptionPoints != null ? fmtPts(it.maxRedemptionPoints) : '∞'}
                          </span>
                        ) : (
                          <span className="font-semibold text-gray-900">{fmtPts(it.pointsCost)}</span>
                        )}
                        {it.mrpPaise != null && (
                          <span className="block text-[10px] text-gray-400">MRP {fmtPaise(it.mrpPaise)}</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs text-gray-600">
                        {it.stockQuantity == null ? 'Untracked' : it.stockQuantity}
                      </td>
                      <td className="px-4 py-3">
                        <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full border ${STATUS_BADGE[it.status] ?? STATUS_BADGE.INACTIVE}`}>
                          {it.status}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center justify-end gap-1">
                          <button
                            onClick={() => { setEditing(it); setModal(true); }}
                            className="p-1.5 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-100"
                            aria-label="Edit reward"
                          >
                            <Edit2 className="h-3.5 w-3.5" />
                          </button>
                          <button
                            onClick={() => setDeleting(it)}
                            className="p-1.5 rounded-lg text-gray-400 hover:text-red-500 hover:bg-red-50"
                            aria-label="Delete reward"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {modal && (
        <ItemModal
          editing={editing}
          categories={categories}
          conversionRate={conversionRate}
          saving={saving}
          onSave={saveItem}
          onClose={() => { setModal(false); setEditing(null); }}
        />
      )}
      {deleting && (
        <DeleteModal item={deleting} onConfirm={() => removeItem(deleting)} onClose={() => setDeleting(null)} />
      )}
    </div>
  );
}

/* ════════════════════════════════════════════════════════════════════════════
   Fulfilment tab
   ════════════════════════════════════════════════════════════════════════════ */

interface TransitionDraft {
  toStatus: string;
  voucherCode: string;
  /** Optional card PIN — sent only together with a voucher code. */
  voucherPin: string;
  voucherProvider: string;
  trackingNumber: string;
  trackingUrl: string;
  notes: string;
}

/** Fields of a transition / voucher-cancel response's order that the queue row displays. */
type OrderPatch = Pick<OrderItem, 'id'> &
  Partial<Pick<OrderItem,
    'status' | 'voucherCode' | 'voucherPin' | 'voucherProvider' | 'trackingNumber' | 'trackingUrl' | 'updatedAt'
    | 'hubbleNeedsReconcile' | 'hubbleReconcileReason' | 'hubbleLatestReason'
    | 'voucherCodeMasked' | 'voucherIssued'>>;

/**
 * The voucher-visibility flags that travel WITH a voucherCode in a response. The server sends them
 * only when the code is not shown in full (masked / withheld); a response carrying a code but no flag
 * is a full-access echo — so the row's flags are reset, never left stale from an earlier read.
 */
function voucherFlagsFrom(r: { voucherCode?: string | null; voucherCodeMasked?: boolean; voucherIssued?: boolean }): Partial<OrderItem> {
  if (r.voucherCode === undefined && r.voucherCodeMasked === undefined && r.voucherIssued === undefined) return {};
  return { voucherCodeMasked: r.voucherCodeMasked ?? undefined, voucherIssued: r.voucherIssued ?? undefined };
}

/** Human copy for the backend's Hubble reconcile reasons (fallback: the raw code). */
const HUBBLE_REASON_LABEL: Record<string, string> = {
  // Neutral words: a CLIENT admin reads these on the view-only list (owner rule 2026-11-26 — "Via API").
  HUBBLE_NOT_CONFIGURED: 'API issuance not configured',
  HUBBLE_INVALID_AMOUNT: 'Amount not issuable via API',
  HUBBLE_SUCCESS_NO_CODE: 'Issued via API without a code',
  HUBBLE_PROCESSING_NOT_FOUND: 'The API provider has no record of this order',
  HUBBLE_INDETERMINATE: 'API state unknown',
  HUBBLE_UNEXPECTED: 'Unexpected API error',
  HUBBLE_SUCCESS_MANUAL_CODE_PRESENT: 'A voucher was issued via API on top of a manual code',
  HUBBLE_FAILED_VOUCHER_PRESENT: 'API issuance failed but a code is on the order',
  HUBBLE_PROCESSING_AFTER_MANUAL: 'API processing after a manual takeover',
  HUBBLE_PROCESSING_CLAIM_LOST: 'Order changed while the API was processing',
  HUBBLE_WEBHOOK_AFTER_NO_ORDER_REFUND: 'API update arrived after the points were refunded — check the order in the API provider’s portal',
  HUBBLE_ISSUED_AFTER_REFUND: 'A voucher may have been issued via API for refunded points — check the order in the API provider’s portal',
  HUBBLE_WEBHOOK_BUT_NOT_FOUND: 'API update received but the provider has no order for this reference — check the order in the API provider’s portal',
  // Set by the automatic re-check when an order is still not delivered an hour after it was sent via API.
  HUBBLE_STILL_OPEN_STALE: 'Still processing via API',
  // The auto re-check found the order no longer eligible for API issuance (tenant flag off / product gone).
  HUBBLE_NOT_ELIGIBLE_NOW: 'API can’t be checked — fulfil manually',
};

/** "just now" / "4 min ago" / "3 h ago" / "2 d ago" — for the "last checked" hint. */
function relativeAgo(iso: string | null | undefined, nowMs: number = Date.now()): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return 'not yet';
  const s = Math.max(0, Math.round((nowMs - t) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/** Flags on an ALREADY-REFUNDED order (late Hubble webhook): only "Acknowledge — resolved" applies. */
const HUBBLE_POST_REFUND_FLAGS = new Set(['HUBBLE_ISSUED_AFTER_REFUND', 'HUBBLE_WEBHOOK_AFTER_NO_ORDER_REFUND']);
/** Terminal, points-returned order statuses: any Hubble flag on one is cleared by "Acknowledge". */
const TERMINAL_REFUND_STATUSES = new Set(['FAILED', 'CANCELLED', 'RETURNED']);
/** A non-Gifsy viewer receives the reason CODE as API_X (owner rule 2026-11-26) — same label either way. */
const hubbleReasonLabel = (raw?: string | null) => {
  if (!raw) return 'Needs review';
  const r = raw.replace(/^API_/, 'HUBBLE_');
  return HUBBLE_REASON_LABEL[r] ?? (r.startsWith('HUBBLE_UNKNOWN_STATUS') ? 'Unknown API status' : neutralFulfillerText(r));
};

/** Human copy for the "Retry with Hubble" outcome (fallback: the raw outcome code). */
const HUBBLE_RETRY_OUTCOME_LABEL: Record<string, string> = {
  DELIVERED: 'Voucher issued',
  PROCESSING: 'Hubble is still processing the order',
  FAILED_REFUNDED: 'Hubble reported the order failed — points refunded',
  PENDING_RECONCILE: 'Still unresolved — Hubble could not confirm the order state',
  SKIPPED: 'Nothing to do — the order is already resolved',
  REFUNDED_NO_HUBBLE_ORDER: 'Hubble confirmed it has no order for this redemption — points refunded',
  PENDING_NO_HUBBLE_ORDER_TOO_RECENT:
    'Hubble has no order yet — too recent to refund; retry later (orders must be at least 2 hours old)',
  NO_HUBBLE_ORDER_NOT_REFUNDABLE:
    'Hubble has no order for this redemption, but it can’t be refunded automatically (Hubble acknowledged it earlier, or its state is unclear) — review manually',
  NO_HUBBLE_ORDER_UNVERIFIED:
    'Hubble says it has no order, but we couldn’t confirm that answer against a known Hubble order — not refunded. Check the order in Hubble’s portal or retry later',
  ALREADY_REFUNDED_FLAGGED:
    'Already refunded — but flagged for review: Hubble contacted us after the refund. Check the order in Hubble’s portal',
};

const FORWARD_VOUCHER_TARGETS = new Set(['PROCESSING', 'DISPATCHED', 'DELIVERED']);

/** A fresh draft for `toStatus` — every target-specific field starts EMPTY, so a value typed for
 *  one target can never ride along on another (e.g. a code typed, then switched to CANCELLED). */
function blankDraft(toStatus: string, notes = ''): TransitionDraft {
  return { toStatus, voucherCode: '', voucherPin: '', voucherProvider: '', trackingNumber: '', trackingUrl: '', notes };
}

/** The auto re-check stops 7 days after hand-off (backend HUBBLE_SWEEP_MAX_AGE_MS). */
const HUBBLE_RECHECK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function OrderRow({
  order, onTransitioned, canManage, canCancelVoucher, loadedAtMs = Date.now(),
  canViewPod = false, podOpen = false, podBusy = false, onTogglePod,
}: {
  order: OrderItem;
  /** When the list was last loaded — "last checked" is relative to it (refreshes with every list refresh). */
  loadedAtMs?: number;
  onTransitioned: (updated: OrderPatch | null) => void;
  /** Gifsy operator → Advance controls; a tenant admin's list is VIEW-ONLY (no action column). */
  canManage: boolean;
  /** GIFSY_ADMIN only — may record "Voucher cancelled with vendor". */
  canCancelVoucher: boolean;
  /**
   * Proof of delivery (2026-11-30). The panel itself is rendered by the PARENT, keyed by order id only, so a status
   * change (which remounts this row) never touches an upload in progress. `canViewPod` = Gifsy ops who manage orders
   * or the client admin (read-only staff: no toggle — same rule as the delivery address).
   */
  canViewPod?: boolean;
  podOpen?: boolean;
  /** An upload is running in this order's panel — the Hide toggle is disabled until it finishes. */
  podBusy?: boolean;
  onTogglePod?: () => void;
}) {
  const voucherIssued = hasIssuedVoucher(order.voucherCode) || order.voucherIssued === true;
  const isHubble = isApiFulfillerProvider(order.voucherProvider);
  const options = nextStatusOptions({
    status: order.status,
    redemptionMode: order.redemptionMode ?? order.reward?.redemptionMode ?? null,
    voucherProvider: order.voucherProvider ?? null,
    voucherCode: order.voucherCode ?? null,
    voucherIssued: order.voucherIssued,
    hubbleNeedsReconcile: order.hubbleNeedsReconcile,
    hubbleReconcileReason: order.hubbleReconcileReason,
    hubbleHanded: order.hubbleHanded,
  });
  // Refund edges the backend would allow for this status, hidden ONLY because a code is issued —
  // the "Voucher cancelled with vendor" action is what unlocks them.
  const refundBlockedByVoucher =
    voucherIssued && !isHubble &&
    nextStatusOptions({
      status: order.status,
      redemptionMode: order.redemptionMode ?? order.reward?.redemptionMode ?? null,
      voucherProvider: order.voucherProvider ?? null,
      voucherCode: null,
    }).some((s) => REFUND_TARGETS.has(s));

  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<TransitionDraft>(() => blankDraft(options[0] ?? ''));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  // "Voucher cancelled with vendor" — inline reason prompt.
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelErr, setCancelErr] = useState('');
  // Hubble ops exits (GIFSY_ADMIN): "Retry with Hubble" + "Fulfil manually" (reasoned override).
  const needsReconcile = order.hubbleNeedsReconcile === true;
  // "Retry with Hubble" only re-reads an EXISTING Hubble order — pointless when none was ever placed
  // (not configured / invalid amount); those keep refund + "Fulfil manually".
  // A post-refund review flag (points already refunded; a Hubble webhook arrived later): retry and
  // manual fulfilment don't apply — ops check Hubble's portal and "Acknowledge — resolved".
  // Any flag left on an order that is already terminal (FAILED / CANCELLED / RETURNED — points returned)
  // or DELIVERED (e.g. a possible double issuance) is treated the same way: Retry can't act on it, so
  // Acknowledge is the exit (the backend accepts exactly these).
  const postRefundFlag =
    needsReconcile &&
    (HUBBLE_POST_REFUND_FLAGS.has(order.hubbleReconcileReason ?? '') ||
      TERMINAL_REFUND_STATUSES.has(order.status) ||
      order.status === 'DELIVERED');
  // Handed to Hubble and still open, with NO flag yet (e.g. waiting on Hubble's PROCESSING): ops may ask
  // Hubble again at any time — the automatic re-check does the same every few minutes.
  const hubbleWaiting = !needsReconcile && order.hubbleHanded === true && !voucherIssued;
  // With Hubble and no code (flagged or not): nobody but a Gifsy admin can move it (backend block).
  const hubbleHeld = !voucherIssued && (order.hubbleHanded === true || isHubble);
  // Past the auto re-check window (7 days after hand-off): say so instead of "last checked".
  const hubbleOverWindow =
    hubbleWaiting && !!order.hubbleWaitingSince &&
    loadedAtMs - Date.parse(order.hubbleWaitingSince) > HUBBLE_RECHECK_WINDOW_MS;
  const canRetryHubble =
    (needsReconcile && !postRefundFlag && !HUBBLE_NEVER_PLACED_REASONS.has(order.hubbleReconcileReason ?? '')) ||
    hubbleWaiting;
  const [ackOpen, setAckOpen] = useState(false);
  const [ackNote, setAckNote] = useState('');
  const [ackBusy, setAckBusy] = useState(false);
  const [ackErr, setAckErr] = useState('');
  // Offered only after the server says Hubble could not be checked: acknowledge anyway (≥ 20-char note).
  const [ackUnreachable, setAckUnreachable] = useState(false);
  const [ackForce, setAckForce] = useState(false);
  const [retryBusy, setRetryBusy] = useState(false);
  const [retryMsg, setRetryMsg] = useState('');
  const [manualOpen, setManualOpen] = useState(false);
  const [manualCode, setManualCode] = useState('');
  const [manualProvider, setManualProvider] = useState('');
  const [manualPin, setManualPin] = useState('');
  const [manualReason, setManualReason] = useState('');
  const [manualBusy, setManualBusy] = useState(false);
  const [manualErr, setManualErr] = useState('');
  // Proof of delivery (2026-11-30): PHYSICAL gifts only (owner scope); the toggle only for who may open POD files.
  const noPod = order.noPod === true;
  // The server's own rule (`podEligible`, incl. "sent as a digital voucher") wins; the mode-only check is the fallback.
  const podEligible =
    typeof order.podEligible === 'boolean'
      ? order.podEligible
      : isPodEligible({ redemptionMode: order.redemptionMode ?? order.reward?.redemptionMode ?? null });
  const podToggle = canViewPod && podEligible && onTogglePod ? (
    <button
      type="button"
      onClick={onTogglePod}
      disabled={podBusy}
      aria-expanded={podOpen}
      title={podBusy ? 'Uploading — wait for it to finish' : undefined}
      className="block mt-1 text-[10px] font-semibold text-[var(--brand-primary)] hover:underline disabled:opacity-50 disabled:no-underline"
      data-testid="order-pod-toggle"
    >
      {podOpen ? 'Hide proof of delivery' : 'Proof of delivery…'}
      <span className="sr-only"> for order {order.orderNumber ?? order.id.slice(-8)}</span>
    </button>
  ) : null;

  const retryWithHubble = async () => {
    setRetryBusy(true); setRetryMsg('');
    try {
      const res = await apiJson<{ outcome?: string } | null>(`/api/rewards/orders/${order.id}/hubble-reconcile`, { method: 'POST' });
      const outcome = res?.outcome ?? '';
      setRetryMsg(`Hubble: ${HUBBLE_RETRY_OUTCOME_LABEL[outcome] ?? (outcome || 'done')}`);
      onTransitioned(null); // the outcome may move status / code → re-fetch the window
    } catch (e) {
      setRetryMsg(e instanceof Error ? e.message : 'Retry failed');
    } finally {
      setRetryBusy(false);
    }
  };

  const acknowledgeFlag = async () => {
    const note = ackNote.trim();
    if (!note) { setAckErr('Enter what you checked in Hubble and concluded.'); return; }
    setAckBusy(true); setAckErr('');
    try {
      const res = await apiJson<{ order?: OrderPatch } | null>(`/api/rewards/orders/${order.id}/hubble-acknowledge`, {
        method: 'POST',
        body: JSON.stringify(ackForce ? { note, force: true } : { note }),
      });
      setAckOpen(false);
      setAckForce(false);
      setAckUnreachable(false);
      onTransitioned(res?.order?.id ? res.order : { id: order.id, hubbleNeedsReconcile: false, hubbleReconcileReason: null, hubbleLatestReason: null });
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not acknowledge the flag';
      if (/could not be checked/i.test(msg)) setAckUnreachable(true);
      setAckErr(msg);
    } finally {
      setAckBusy(false);
    }
  };

  const fulfilManually = async () => {
    const code = manualCode.trim();
    const reason = manualReason.trim();
    if (!code || !reason) { setManualErr('A voucher code and a reason are required.'); return; }
    setManualBusy(true); setManualErr('');
    try {
      const body: Record<string, unknown> = { voucherCode: code, manualOverride: true, overrideReason: reason };
      if (manualProvider.trim()) body.voucherProvider = manualProvider.trim();
      if (manualPin.trim()) body.voucherPin = manualPin.trim();
      const res = await apiJson<{ order?: OrderPatch } | null>(`/api/rewards/orders/${order.id}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      });
      setManualOpen(false);
      onTransitioned({
        id: order.id,
        voucherCode: res?.order?.voucherCode ?? code,
        voucherPin: res?.order?.voucherPin ?? (manualPin.trim() || null),
        voucherProvider: res?.order?.voucherProvider ?? (manualProvider.trim() || 'Manual'),
        hubbleNeedsReconcile: false,
        hubbleReconcileReason: null,
      });
    } catch (e) {
      setManualErr(e instanceof Error ? e.message : 'Manual fulfilment failed');
    } finally {
      setManualBusy(false);
    }
  };

  const isVoucher = VOUCHER_LIKE.has(order.redemptionMode ?? order.reward?.redemptionMode ?? '');
  // The voucher code is captured on a FORWARD move (PENDING→CONFIRMED is the member's OTP, not a
  // console edge). Only when NO code is on the order yet (an existing code is shown read-only)
  // and never for Hubble (auto-issued by the integration).
  const advancingForwardWithVoucher =
    isVoucher && !voucherIssued && !isHubble && !needsReconcile && FORWARD_VOUCHER_TARGETS.has(draft.toStatus);
  const advancingToDispatched = draft.toStatus === 'DISPATCHED';
  // SET-ONCE PIN: a code is stored (and visible to this operator) but no PIN yet → the PIN box is
  // offered on a forward move ONLY when the server says it would take it (`voucherFillable` —
  // canFillStoredVoucher: paid, addable status, not Hubble, not cash; one rule, no client mirror).
  // Once a PIN is saved it is read-only (masked).
  const addingPinToStoredCode =
    isVoucher && hasIssuedVoucher(order.voucherCode) && !order.voucherPin && order.voucherFillable === true &&
    FORWARD_VOUCHER_TARGETS.has(draft.toStatus);

  const submit = async () => {
    if (!draft.toStatus) return;
    setBusy(true); setErr('');
    const body: Record<string, unknown> = { toStatus: draft.toStatus };
    // Target-specific fields are sent ONLY when their inputs are on screen for THIS target —
    // never a hidden leftover (a code must never ride on a refund move).
    if (advancingForwardWithVoucher) {
      if (draft.voucherCode.trim())     body.voucherCode = draft.voucherCode.trim();
      if (draft.voucherPin.trim()) {
        // Mirrors the backend rule: a PIN needs its card number.
        if (!draft.voucherCode.trim()) { setBusy(false); setErr('Enter the card number before the PIN'); return; }
        body.voucherPin = draft.voucherPin.trim();
      }
      if (draft.voucherProvider.trim()) body.voucherProvider = draft.voucherProvider.trim();
    }
    // A PIN added to the already-stored code (the backend sets it once, CAS on a null PIN).
    if (addingPinToStoredCode && draft.voucherPin.trim()) body.voucherPin = draft.voucherPin.trim();
    if (advancingToDispatched) {
      if (draft.trackingNumber.trim()) body.trackingNumber = draft.trackingNumber.trim();
      if (draft.trackingUrl.trim())    body.trackingUrl = draft.trackingUrl.trim();
    }
    if (draft.notes.trim()) body.notes = draft.notes.trim();
    try {
      // Backend returns { order: <updated row> } (or { order, skipped } when already there).
      const res = await apiJson<{ order?: OrderPatch } | null>(`/api/rewards/orders/${order.id}/transition`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      setOpen(false);
      onTransitioned(res?.order?.id ? res.order : null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Transition failed');
    } finally {
      setBusy(false);
    }
  };

  const submitVoucherCancelled = async () => {
    const reason = cancelReason.trim();
    if (!reason) { setCancelErr('Enter a reason (e.g. the vendor cancellation reference).'); return; }
    setCancelBusy(true); setCancelErr('');
    try {
      const res = await apiJson<{ order?: OrderPatch } | null>(`/api/rewards/orders/${order.id}/voucher-cancelled`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      });
      setCancelOpen(false);
      // The code is cleared server-side → the row re-keys and refund targets appear.
      onTransitioned(res?.order?.id ? res.order : { id: order.id, voucherCode: null, voucherPin: null, voucherProvider: null });
    } catch (e) {
      setCancelErr(e instanceof Error ? e.message : 'Could not record the cancellation');
    } finally {
      setCancelBusy(false);
    }
  };

  return (
    <>
      <tr className="hover:bg-gray-50/50 focus:outline-none focus:bg-gray-50" data-order-id={order.id} tabIndex={-1}>
        <td className="px-4 py-3">
          <p className="font-mono text-xs text-gray-600">{order.orderNumber ?? order.id.slice(-8)}</p>
        </td>
        {/* When the partner placed the redemption (order createdAt), in IST. */}
        <td className="px-4 py-3 text-xs text-gray-600 whitespace-nowrap" data-testid="order-redeemed-on">
          {formatISTDateTime(order.createdAt) || '—'}
        </td>
        <td className="px-4 py-3 text-gray-900">{order.reward?.name ?? '—'}</td>
        <td className="px-4 py-3 text-xs text-gray-600">
          <p>{order.partner?.businessName ?? '—'}</p>
          <p className="mt-0.5 font-mono text-[11px] text-gray-400" data-testid="order-outlet-id">
            <span className="sr-only">Outlet ID: </span>{order.partner?.outletCode || '—'}
          </p>
          {order.redemptionMode === 'PHYSICAL_GIFT' && <DeliveryBlock order={order} />}
        </td>
        <td className="px-4 py-3 text-xs text-gray-600 font-mono whitespace-nowrap" data-testid="order-partner-phone">
          {order.partner?.phone || '—'}
        </td>
        <td className="px-4 py-3 text-xs text-gray-600">{redemptionModeLabel(order.redemptionMode)}</td>
        <td className="px-4 py-3 font-semibold text-gray-900">{fmtPts(order.totalPointsCost)}</td>
        <td className="px-4 py-3">
          <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full border ${ORDER_STATUS_BADGE[order.status] ?? ORDER_STATUS_BADGE.REVERSED}`}>
            {order.status}
          </span>
          {noPod && <NoPodBadge className="ml-1" />}
          {/* View-only list (no Action column): the proof-of-delivery toggle sits under the status. */}
          {!canManage && podToggle}
          {/* View-only viewers never receive the code — the server sends only an "issued" flag. */}
          {hasIssuedVoucher(order.voucherCode) && order.voucherCodeMasked ? (
            // Staff without 'View full voucher codes': the server sent only the last 4 (or all dots).
            // (The "needs the permission" hint is ONE note above the table + this cell's tooltip.)
            <>
              <MaskedVoucherCode
                code={order.voucherCode!}
                title={MASKED_CODE_HINT}
                className="block mt-1 text-[10px] font-mono text-emerald-600"
                testId="order-voucher-code"
              />
              {order.voucherPin && (
                <span className="block text-[10px] text-emerald-600" data-testid="order-voucher-pin">PIN saved (hidden)</span>
              )}
            </>
          ) : hasIssuedVoucher(order.voucherCode) ? (
            <>
              <span className="block mt-1 text-[10px] font-mono text-emerald-600" data-testid="order-voucher-code">
                {order.voucherCode}
              </span>
              {order.voucherPin && (
                // Hidden behind a per-row "Show" toggle (operators — never shown in clear by default).
                <MaskedPin
                  pin={order.voucherPin}
                  orderNumber={order.orderNumber}
                  className="block text-[10px] text-emerald-600"
                  testId="order-voucher-pin"
                />
              )}
            </>
          ) : order.voucherIssued ? (
            <span className="block mt-1 text-[10px] font-semibold text-emerald-600" data-testid="order-voucher-code">
              Voucher issued
            </span>
          ) : null}
          {order.trackingNumber && (
            <span className="block mt-1 text-[10px] text-gray-500 flex items-center gap-1">
              <Truck className="h-2.5 w-2.5" />{order.trackingNumber}
            </span>
          )}
          {needsReconcile && (
            <span
              className="block mt-1 text-[10px] font-semibold text-amber-700"
              data-testid="hubble-needs-reconcile"
              title={hubbleReasonLabel(order.hubbleReconcileReason)}
            >
              Needs reconcile · {hubbleReasonLabel(order.hubbleReconcileReason)}
            </span>
          )}
          {needsReconcile && order.hubbleLatestReason && order.hubbleLatestReason !== order.hubbleReconcileReason && (
            <span className="block mt-0.5 text-[10px] text-amber-700" data-testid="hubble-latest-reason" title={hubbleReasonLabel(order.hubbleLatestReason)}>
              Newer: {hubbleReasonLabel(order.hubbleLatestReason)}
            </span>
          )}
          {hubbleWaiting && order.hubbleWaitingSince && (
            <span
              className={`block mt-0.5 text-[10px] ${hubbleOverWindow ? 'text-amber-700' : 'text-gray-400'}`}
              data-testid="hubble-waiting"
            >
              {hubbleOverWindow
                ? <>Waiting via API since {formatISTDateTime(order.hubbleWaitingSince)} — over 7 days — needs ops action</>
                : <>Waiting via API since {formatISTDateTime(order.hubbleWaitingSince)} · last checked {relativeAgo(order.hubbleLastCheckedAt, loadedAtMs)}</>}
            </span>
          )}
          {needsReconcile && order.hubbleNoOrderUnverifiedWhy && (
            <span
              className="block mt-0.5 text-[10px] text-amber-700"
              data-testid="hubble-no-order-unverified"
              title={neutralFulfillerText(order.hubbleNoOrderUnverifiedWhy)}
            >
              API said “no order”, not trusted: {neutralFulfillerText(order.hubbleNoOrderUnverifiedWhy.length > 120
                ? `${order.hubbleNoOrderUnverifiedWhy.slice(0, 120)}…`
                : order.hubbleNoOrderUnverifiedWhy)}
            </span>
          )}
        </td>
        {canManage && (
          <td className="px-4 py-3 text-right">
            <div className="flex flex-col items-end gap-1">
              {options.length > 0 ? (
                <button
                  onClick={() => { setOpen((o) => !o); setErr(''); }}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-50"
                >
                  {open ? 'Close' : 'Advance'}
                </button>
              ) : !canCancelVoucher && hubbleHeld ? (
                <span className="text-[10px] text-gray-500" data-testid="hubble-held-note">
                  With the API — a Gifsy admin can retry or fulfil
                </span>
              ) : (
                <span className="text-[10px] text-gray-300">—</span>
              )}
              {canCancelVoucher && refundBlockedByVoucher && (
                <button
                  onClick={() => { setCancelOpen((o) => !o); setCancelErr(''); }}
                  className="text-[10px] font-semibold text-red-600 hover:underline"
                >
                  Voucher cancelled with vendor…
                </button>
              )}
              {canCancelVoucher && !needsReconcile && hubbleWaiting && (
                <>
                  <button
                    onClick={retryWithHubble}
                    disabled={retryBusy}
                    aria-busy={retryBusy}
                    className="text-[10px] font-semibold text-[var(--brand-primary)] hover:underline disabled:opacity-50"
                  >
                    {retryBusy ? 'Retrying…' : 'Retry with Hubble'}
                  </button>
                  <button
                    onClick={() => { setManualOpen((o) => !o); setManualErr(''); }}
                    className="text-[10px] font-semibold text-amber-700 hover:underline"
                  >
                    Fulfil manually…
                  </button>
                  {retryMsg && <span className="text-[10px] text-gray-500" role="status">{retryMsg}</span>}
                </>
              )}
              {canCancelVoucher && needsReconcile && (
                <>
                  {canRetryHubble && (
                    <button
                      onClick={retryWithHubble}
                      disabled={retryBusy}
                      aria-busy={retryBusy}
                      className="text-[10px] font-semibold text-[var(--brand-primary)] hover:underline disabled:opacity-50"
                    >
                      {retryBusy ? 'Retrying…' : 'Retry with Hubble'}
                    </button>
                  )}
                  {!voucherIssued && !postRefundFlag && (
                    <button
                      onClick={() => { setManualOpen((o) => !o); setManualErr(''); }}
                      className="text-[10px] font-semibold text-amber-700 hover:underline"
                    >
                      Fulfil manually…
                    </button>
                  )}
                  {postRefundFlag && (
                    <button
                      onClick={() => { setAckOpen((o) => !o); setAckErr(''); }}
                      className="text-[10px] font-semibold text-red-700 hover:underline"
                    >
                      Acknowledge — resolved…
                    </button>
                  )}
                  {retryMsg && <span className="text-[10px] text-gray-500" role="status">{retryMsg}</span>}
                </>
              )}
              {/* Operators: upload / remove proof of delivery (last, after the status actions). */}
              {podToggle}
            </div>
          </td>
        )}
      </tr>
      {canManage && canCancelVoucher && postRefundFlag && ackOpen && (
        <tr>
          <td colSpan={canManage ? 9 : 8} className="px-4 py-4 bg-red-50/50">
            <div className="space-y-2 max-w-2xl">
              <p className="text-xs text-gray-700">
                Retry can&apos;t act on this order any more. Check the order in Hubble&apos;s portal, then record what you
                found. This clears the review flag only — nothing else on the order changes.
              </p>
              <label className="text-xs font-medium text-gray-700" htmlFor={`ack-note-${order.id}`}>Note *</label>
              <input
                id={`ack-note-${order.id}`}
                value={ackNote}
                onChange={(e) => setAckNote(e.target.value)}
                maxLength={500}
                placeholder="e.g. Checked Hubble portal — no voucher issued for this reference"
                className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-gray-400"
              />
              {ackErr && <p className="text-xs text-red-600" role="alert">{ackErr}</p>}
              {ackUnreachable && (
                <label className="flex items-center gap-2 text-xs text-gray-700">
                  <input type="checkbox" checked={ackForce} onChange={(e) => setAckForce(e.target.checked)} />
                  Hubble unreachable — acknowledge anyway (note of at least 20 characters; recorded as forced)
                </label>
              )}
              <div className="flex gap-2">
                <button
                  onClick={acknowledgeFlag}
                  disabled={ackBusy || !ackNote.trim() || (ackForce && ackNote.trim().length < 20)}
                  aria-busy={ackBusy}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-gray-900 text-white disabled:opacity-50"
                >
                  {ackBusy ? 'Saving…' : 'Acknowledge — resolved'}
                </button>
                <button
                  onClick={() => setAckOpen(false)}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 text-gray-700"
                >
                  Cancel
                </button>
              </div>
            </div>
          </td>
        </tr>
      )}
      {canManage && canCancelVoucher && (hubbleWaiting || (needsReconcile && !postRefundFlag)) && manualOpen && (
        <tr>
          <td colSpan={canManage ? 9 : 8} className="px-4 py-4 bg-amber-50/50">
            <div className="space-y-2 max-w-2xl">
              <p className="text-xs text-gray-700">
                Fulfil this Hubble order manually: issue a voucher code yourself. This takes the order over from Hubble
                and is logged with your reason. Use it only if Hubble did not issue a voucher.
              </p>
              <div className="flex flex-wrap gap-3">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-gray-700" htmlFor={`mo-code-${order.id}`}>Card no. / code *</label>
                  <input
                    id={`mo-code-${order.id}`}
                    value={manualCode}
                    onChange={(e) => setManualCode(e.target.value)}
                    className="text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-gray-400"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-gray-700" htmlFor={`mo-pin-${order.id}`}>PIN (if the card has one)</label>
                  <input
                    id={`mo-pin-${order.id}`}
                    value={manualPin}
                    onChange={(e) => setManualPin(e.target.value)}
                    maxLength={64}
                    autoComplete="off"
                    className="text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-gray-400"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-gray-700" htmlFor={`mo-prov-${order.id}`}>Provider</label>
                  <input
                    id={`mo-prov-${order.id}`}
                    value={manualProvider}
                    onChange={(e) => setManualProvider(e.target.value)}
                    placeholder="Manual"
                    className="text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-gray-400"
                  />
                </div>
              </div>
              <label className="text-xs font-medium text-gray-700" htmlFor={`mo-reason-${order.id}`}>Reason *</label>
              <input
                id={`mo-reason-${order.id}`}
                value={manualReason}
                onChange={(e) => setManualReason(e.target.value)}
                maxLength={500}
                placeholder="e.g. Hubble down — issued from the Gifsy pool"
                className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-gray-400"
              />
              {manualErr && (
                <div className="flex items-center gap-2 text-xs text-red-600" role="alert">
                  <XCircle className="w-3.5 h-3.5 shrink-0" /> {manualErr}
                </div>
              )}
              <div className="flex gap-2">
                <button
                  onClick={fulfilManually}
                  disabled={manualBusy || !manualCode.trim() || !manualReason.trim()}
                  className="px-4 py-2 bg-amber-600 text-white rounded-lg text-xs font-semibold hover:bg-amber-700 disabled:opacity-50"
                >
                  {manualBusy ? 'Saving…' : 'Confirm manual fulfilment'}
                </button>
                <button
                  onClick={() => setManualOpen(false)}
                  className="px-4 py-2 border border-gray-200 rounded-lg text-xs font-semibold text-gray-700 hover:bg-gray-50"
                >
                  Cancel
                </button>
              </div>
            </div>
          </td>
        </tr>
      )}
      {canManage && canCancelVoucher && cancelOpen && (
        <tr>
          <td colSpan={canManage ? 9 : 8} className="px-4 py-4 bg-red-50/40">
            <div className="space-y-2 max-w-2xl">
              <p className="text-xs text-gray-700">
                Record that voucher{' '}
                <span className="font-mono">
                  {order.voucherCode
                    ? order.voucherCodeMasked ? <MaskedVoucherCode code={order.voucherCode} /> : order.voucherCode
                    : `on order ${order.orderNumber ?? order.id.slice(-8)}`}
                </span>{' '}
                was cancelled with the vendor.
                This clears the code so the order can be refunded. It is logged with your reason.
              </p>
              <label className="text-xs font-medium text-gray-700" htmlFor={`vc-reason-${order.id}`}>Reason *</label>
              <input
                id={`vc-reason-${order.id}`}
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="e.g. Vendor cancellation ref VC-123"
                maxLength={500}
                className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-gray-400"
              />
              {cancelErr && (
                <div className="flex items-center gap-2 text-xs text-red-600" role="alert">
                  <XCircle className="w-3.5 h-3.5 shrink-0" /> {cancelErr}
                </div>
              )}
              <div className="flex gap-2">
                <button
                  onClick={submitVoucherCancelled}
                  disabled={cancelBusy || !cancelReason.trim()}
                  className="px-4 py-2 bg-red-600 text-white rounded-lg text-xs font-semibold hover:bg-red-700 disabled:opacity-50"
                >
                  {cancelBusy ? 'Saving…' : 'Confirm voucher cancelled'}
                </button>
                <button
                  onClick={() => setCancelOpen(false)}
                  className="px-4 py-2 border border-gray-200 rounded-lg text-xs font-semibold text-gray-700 hover:bg-gray-50"
                >
                  Cancel
                </button>
              </div>
            </div>
          </td>
        </tr>
      )}
      {canManage && open && (
        <tr>
          <td colSpan={canManage ? 9 : 8} className="px-4 py-4 bg-gray-50/70">
            <div className="space-y-3 max-w-2xl">
              <div className="flex flex-wrap items-end gap-3">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-gray-700">Advance to</label>
                  <select
                    value={draft.toStatus}
                    // A new target starts with EMPTY target-specific fields (notes kept).
                    onChange={(e) => setDraft((d) => blankDraft(e.target.value, d.notes))}
                    className="text-sm border border-gray-200 rounded-lg px-3 py-2 bg-white focus:outline-none focus:border-gray-400"
                  >
                    {options.map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </div>
                {isVoucher && voucherIssued && FORWARD_VOUCHER_TARGETS.has(draft.toStatus) && (
                  <>
                    <div className="space-y-1">
                      {/* A stored code is read-only (only "Voucher cancelled with vendor" clears it). */}
                      <span className="text-xs font-medium text-gray-700">Card no. / code</span>
                      <p className="text-sm font-mono text-gray-700 px-3 py-2" data-testid="voucher-code-readonly">
                        {order.voucherCodeMasked && order.voucherCode
                          ? <MaskedVoucherCode code={order.voucherCode} title={MASKED_CODE_HINT} />
                          : order.voucherCode ?? 'Voucher issued'}
                      </p>
                    </div>
                    {order.voucherPin ? (
                      <div className="space-y-1">
                        <span className="text-xs font-medium text-gray-700">PIN (if the card has one)</span>
                        <p className="text-sm text-gray-700 px-3 py-2">
                          {order.voucherCodeMasked ? (
                            <span className="text-gray-600" data-testid="voucher-pin-readonly">Saved (hidden)</span>
                          ) : (
                            <MaskedPin pin={order.voucherPin} label="PIN" orderNumber={order.orderNumber} testId="voucher-pin-readonly" />
                          )}
                        </p>
                      </div>
                    ) : addingPinToStoredCode ? (
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-gray-700" htmlFor={`vc-pin-${order.id}`}>PIN (if the card has one)</label>
                        <input
                          id={`vc-pin-${order.id}`}
                          value={draft.voucherPin}
                          onChange={(e) => setDraft((d) => ({ ...d, voucherPin: e.target.value }))}
                          maxLength={64}
                          autoComplete="off"
                          aria-describedby={`vc-pin-hint-${order.id}`}
                          className="text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-gray-400"
                        />
                        <p id={`vc-pin-hint-${order.id}`} className="text-[10px] text-gray-500">
                          Add the PIN for this card — it can be saved once
                        </p>
                      </div>
                    ) : null}
                  </>
                )}
                {advancingForwardWithVoucher && (
                  <>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-gray-700" htmlFor={`vc-code-${order.id}`}>Card no. / code</label>
                      <input
                        id={`vc-code-${order.id}`}
                        value={draft.voucherCode}
                        onChange={(e) => setDraft((d) => ({ ...d, voucherCode: e.target.value }))}
                        placeholder="AMZ-XXXX"
                        className="text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-gray-400"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-gray-700" htmlFor={`vc-pin-${order.id}`}>PIN (if the card has one)</label>
                      <input
                        id={`vc-pin-${order.id}`}
                        value={draft.voucherPin}
                        onChange={(e) => setDraft((d) => ({ ...d, voucherPin: e.target.value }))}
                        maxLength={64}
                        autoComplete="off"
                        className="text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-gray-400"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-gray-700" htmlFor={`vc-prov-${order.id}`}>Provider</label>
                      <input
                        id={`vc-prov-${order.id}`}
                        value={draft.voucherProvider}
                        onChange={(e) => setDraft((d) => ({ ...d, voucherProvider: e.target.value }))}
                        placeholder="Gifsy"
                        className="text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-gray-400"
                      />
                    </div>
                  </>
                )}
                {advancingToDispatched && (
                  <>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-gray-700">Tracking #</label>
                      <input
                        value={draft.trackingNumber}
                        onChange={(e) => setDraft((d) => ({ ...d, trackingNumber: e.target.value }))}
                        className="text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-gray-400"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-gray-700">Tracking URL</label>
                      <input
                        value={draft.trackingUrl}
                        onChange={(e) => setDraft((d) => ({ ...d, trackingUrl: e.target.value }))}
                        className="text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-gray-400"
                      />
                    </div>
                  </>
                )}
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-gray-700">Notes</label>
                <input
                  value={draft.notes}
                  onChange={(e) => setDraft((d) => ({ ...d, notes: e.target.value }))}
                  className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-gray-400"
                />
              </div>
              {err && (
                <div className="flex items-center gap-2 text-xs text-red-600">
                  <XCircle className="w-3.5 h-3.5 shrink-0" /> {err}
                </div>
              )}
              <button
                onClick={submit}
                disabled={busy || !draft.toStatus}
                className="px-4 py-2 bg-[var(--brand-primary)] text-white rounded-lg text-xs font-semibold hover:bg-[var(--brand-primary-dark)] disabled:opacity-50"
              >
                {busy ? 'Saving…' : `Confirm → ${draft.toStatus}`}
              </button>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

const ORDER_STATUS_FILTERS = ['all', 'PENDING', 'CONFIRMED', 'PROCESSING', 'DISPATCHED', 'DELIVERED', 'CANCELLED'];

/** Orders fetched per "Load more" step (and the minimum window on a refresh). */
const ORDERS_PAGE_SIZE = 100;
/** Largest window a Refresh re-fetches in one request; deeper → reset to the first page. */
const REFRESH_WINDOW_MAX = 500;

interface OrdersPage { orders: OrderItem[]; pagination?: Pagination; nextCursor?: string | null }

/**
 * Build the GET /api/rewards/orders URL. The status filter is applied SERVER-side (the only
 * filter this queue has), so the server `pagination.total` is the honest count for the view.
 * `cursor` = the backend keyset cursor (createdAt DESC, id DESC) — stable under new orders
 * landing at the top while the admin pages down, unlike page/offset.
 */
function ordersUrl(status: string, limit: number, cursor?: string | null, q?: string): string {
  const p = new URLSearchParams();
  if (status !== 'all') p.set('status', status);
  p.set('limit', String(limit));
  if (cursor) p.set('cursor', cursor);
  // Search runs on the SERVER (the list is keyset-paged, so filtering loaded rows would miss older orders).
  if (q) p.set('q', q);
  return `/api/rewards/orders?${p.toString()}`;
}

/** Debounce for the orders search box. */
const ORDER_SEARCH_DEBOUNCE_MS = 300;
/** Max search length (the API cuts longer input to the same limit). */
const ORDER_SEARCH_MAX_LEN = 100;

/** What the signed-in user may do on the Fulfilment tab. */
type OrderAccess =
  | { kind: 'loading' }
  | { kind: 'permError'; retry: () => void }
  | { kind: 'none' }
  | { kind: 'view'; note: string; /** May open proof of delivery (client admin yes; read-only staff no). */ podView: boolean }
  | { kind: 'manage'; canCancelVoucher: boolean };

/**
 * Who may see / change orders here (mirrors the backend):
 *  - GIFSY_ADMIN → manage (transition, bulk fulfilment, "Voucher cancelled with vendor");
 *  - GIFSY_STAFF → manage only WITH the rewards:manage_orders grant (RolesGuard defers staff to
 *    PermissionGuard), else a view-only list; the voucher-cancel action stays GIFSY_ADMIN-only;
 *  - CLIENT_ADMIN → VIEW-ONLY list of its own tenant's orders (codes masked server-side);
 *  - anyone else (e.g. MIS_USER) → no order list: GET /rewards/orders scopes them to their own
 *    (non-existent) partner, so an empty table would be a lie.
 * Unknown role (pre-hydration) / staff permissions still loading → render nothing yet.
 */
function resolveOrderAccess(p: Pick<UsePermissionsLike, 'role' | 'ready' | 'error' | 'has' | 'retry'>): OrderAccess {
  if (!p.role) return { kind: 'loading' };
  if (p.role === 'GIFSY_ADMIN') return { kind: 'manage', canCancelVoucher: true };
  if (p.role === 'GIFSY_STAFF') {
    if (p.error) return { kind: 'permError', retry: p.retry };
    if (!p.ready) return { kind: 'loading' };
    return p.has('rewards:manage_orders')
      ? { kind: 'manage', canCancelVoucher: false }
      : { kind: 'view', note: "View only — your role can't update order status.", podView: false };
  }
  if (p.role === 'CLIENT_ADMIN') return { kind: 'view', note: 'View only — Gifsy updates order status.', podView: true };
  return { kind: 'none' };
}

type UsePermissionsLike = ReturnType<typeof usePermissions>;

function FulfilmentTab() {
  const access = resolveOrderAccess(usePermissions());
  if (access.kind === 'loading') {
    return (
      <div className="flex items-center justify-center py-16" aria-label="Loading">
        <div className="w-6 h-6 border-2 border-gray-200 border-t-[var(--brand-primary)] rounded-full animate-spin" />
      </div>
    );
  }
  if (access.kind === 'permError') {
    return (
      <div className="flex items-center gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700" role="alert">
        <XCircle className="h-4 w-4 shrink-0" />
        <span className="flex-1">Couldn&apos;t load your permissions.</span>
        <button onClick={access.retry} className="px-2.5 py-1 text-xs font-semibold rounded-lg border border-red-200 bg-white hover:bg-red-50">
          Retry
        </button>
      </div>
    );
  }
  if (access.kind === 'none') {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-sm text-gray-600" role="note">
        <Info className="h-4 w-4 shrink-0" />
        Redemption orders aren&apos;t available for your role here — ask your client admin or Gifsy.
      </div>
    );
  }
  return access.kind === 'manage'
    ? <FulfilmentQueue canManage canCancelVoucher={access.canCancelVoucher} viewNote={null} canViewPod />
    : <FulfilmentQueue canManage={false} canCancelVoucher={false} viewNote={access.note} canViewPod={access.podView} />;
}

function FulfilmentQueue({
  canManage, canCancelVoucher, viewNote, canViewPod = canManage,
}: {
  canManage: boolean;
  canCancelVoucher: boolean;
  /** Shown when the list is view-only (null for an operator who can manage). */
  viewNote: string | null;
  /** May open proof of delivery: Gifsy ops who manage orders + the client admin (never read-only staff). */
  canViewPod?: boolean;
}) {
  const [orders, setOrders] = useState<OrderItem[]>([]);
  // Proof of delivery: which orders' POD panels are open / uploading. Held HERE (by order id) — not inside the
  // status-keyed OrderRow — so a status change that remounts the row never cuts off an upload.
  const [podOpenIds, setPodOpenIds] = useState<ReadonlySet<string>>(() => new Set());
  const [podBusyIds, setPodBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const toggleSet = (set: ReadonlySet<string>, id: string, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  };
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  // Search: the raw input, and the debounced/trimmed term actually sent to the server.
  const [searchInput, setSearchInput] = useState('');
  const [query, setQuery] = useState('');
  // When the list was last (re)loaded — drives the relative "last checked" on Hubble rows.
  const [loadedAtMs, setLoadedAtMs] = useState(() => Date.now());
  const searchRef = useRef<HTMLInputElement>(null);
  // Server-side total for the current status filter (never derived from the loaded rows).
  const [total, setTotal] = useState<number | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreErr, setLoadMoreErr] = useState('');
  // Request generation: a filter change / refresh bumps it so an in-flight (stale) first-page
  // or load-more response for the previous view can never overwrite or append into the new one.
  const genRef = useRef(0);

  // Bulk
  const fileRef = useRef<HTMLInputElement>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadErr, setDownloadErr] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadErr, setUploadErr] = useState('');
  const [result, setResult] = useState<FulfilmentUploadResult | null>(null);

  // Latest filter + loaded rows, read at CALL time by async callers (bulk upload, a row's
  // transition) — their closures may predate a filter change / load-more.
  const statusRef = useRef(statusFilter);
  statusRef.current = statusFilter;
  const queryRef = useRef(query);
  queryRef.current = query;
  const ordersRef = useRef<OrderItem[]>(orders);
  ordersRef.current = orders;
  // Short note when a refresh had to shrink the window back to the first page.
  const [refreshNote, setRefreshNote] = useState('');
  // Focus target after a load-more: the first newly-appended row (keyboard/screen-reader users
  // otherwise lose their place when the "Load more" button unmounts on the last page).
  const focusOrderIdRef = useRef<string | null>(null);
  /** Per-order sequence of voucherFillable re-reads — only the latest one is applied. */
  const fillableSeqRef = useRef<Record<string, number>>({});
  const tableRef =useRef<HTMLTableSectionElement>(null);

  /**
   * (Re)load the queue from the top with `limit` rows (one page on a filter change; the current
   * window on a refresh). On FAILURE the previous view's rows/total/cursor are CLEARED — they
   * may belong to another filter, and "Load more" must never continue a stale cursor.
   */
  const loadOrders = useCallback(async (status: string, limit = ORDERS_PAGE_SIZE) => {
    const gen = ++genRef.current;
    // Any in-flight load-more is now stale (its result is discarded) — release its spinner.
    setLoading(true); setError(''); setLoadMoreErr(''); setLoadingMore(false);
    try {
      const data = await apiJson<OrdersPage>(ordersUrl(status, limit, null, queryRef.current));
      if (gen !== genRef.current) return;
      setOrders(data.orders ?? []);
      setLoadedAtMs(Date.now());
      setTotal(data.pagination?.total ?? null);
      setNextCursor(data.nextCursor ?? null);
    } catch (e) {
      if (gen !== genRef.current) return;
      setOrders([]);
      setTotal(null);
      setNextCursor(null);
      setError(e instanceof Error ? e.message : 'Failed to load orders');
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, []);

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    const gen = genRef.current;
    setLoadingMore(true); setLoadMoreErr('');
    try {
      const data = await apiJson<OrdersPage>(ordersUrl(statusFilter, ORDERS_PAGE_SIZE, nextCursor, queryRef.current));
      if (gen !== genRef.current) return;
      const seen = new Set(ordersRef.current.map((o) => o.id));
      const fresh = (data.orders ?? []).filter((o) => !seen.has(o.id));
      focusOrderIdRef.current = fresh[0]?.id ?? null;
      setOrders((prev) => {
        const have = new Set(prev.map((o) => o.id));
        return [...prev, ...fresh.filter((o) => !have.has(o.id))];
      });
      setTotal(data.pagination?.total ?? null);
      setNextCursor(data.nextCursor ?? null);
    } catch (e) {
      if (gen !== genRef.current) return;
      setLoadMoreErr(e instanceof Error ? e.message : 'Failed to load more orders');
    } finally {
      if (gen === genRef.current) setLoadingMore(false);
    }
  };

  // Move focus to the first appended row once it renders.
  useEffect(() => {
    const id = focusOrderIdRef.current;
    if (!id) return;
    focusOrderIdRef.current = null;
    const rows = tableRef.current?.querySelectorAll<HTMLElement>('tr[data-order-id]') ?? [];
    Array.from(rows).find((r) => r.dataset.orderId === id)?.focus();
  }, [orders]);

  // Filter change → back to the first page. Also invalidates any in-flight load-more.
  // A new search term (debounced) or filter → back to the first page with a fresh cursor. The
  // request generation (genRef) drops any response for an older term that lands late.
  useEffect(() => { setRefreshNote(''); loadOrders(statusFilter); }, [loadOrders, statusFilter, query]);
  useEffect(() => {
    const term = searchInput.trim().slice(0, ORDER_SEARCH_MAX_LEN);
    if (term === query) return;
    const t = setTimeout(() => setQuery(term), ORDER_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [searchInput, query]);

  /**
   * Refresh (Refresh button / after a bulk upload): re-fetch the CURRENT filter's loaded window in
   * one request, capped at REFRESH_WINDOW_MAX rows. Deeper than that → back to the first page (and
   * say so) rather than one very large request. Reads filter + window from refs (call-time values).
   */
  const refreshOrders = useCallback(async () => {
    const loaded = ordersRef.current.length;
    if (loaded > REFRESH_WINDOW_MAX) {
      setRefreshNote(`Reloaded the first ${ORDERS_PAGE_SIZE} orders — use "Load more" to page further.`);
      await loadOrders(statusRef.current, ORDERS_PAGE_SIZE);
    } else {
      setRefreshNote('');
      await loadOrders(statusRef.current, Math.max(ORDERS_PAGE_SIZE, loaded));
    }
  }, [loadOrders]);

  /**
   * A single-order transition: patch that row IN PLACE from the transition response (no window
   * reload). If the row no longer matches the active status filter it leaves the view and the
   * server total drops by one. No usable response → fall back to a refresh.
   */
  const applyOrderUpdate = useCallback((updated: OrderPatch | null) => {
    if (!updated) { void refreshOrders(); return; }
    const present = ordersRef.current.some((o) => o.id === updated.id);
    if (!present) return; // the view changed since the transition started
    const filter = statusRef.current;
    const leaves = filter !== 'all' && updated.status != null && updated.status !== filter;
    const patch: Partial<OrderItem> = {};
    for (const k of ['status', 'voucherCode', 'voucherPin', 'voucherProvider', 'trackingNumber', 'trackingUrl', 'updatedAt', 'hubbleNeedsReconcile', 'hubbleReconcileReason', 'hubbleLatestReason'] as const) {
      if (updated[k] !== undefined) (patch as Record<string, unknown>)[k] = updated[k];
    }
    // Masked / withheld code flags travel with the code (a masked staff's echo is "••••1234" + masked).
    Object.assign(patch, voucherFlagsFrom(updated));
    // `voucherFillable` (may the set-once PIN be added?) is SERVER-derived (canFillStoredVoucher)
    // and the transition / PATCH / voucher-cancel responses don't carry it — so the in-place row
    // drops the stale value (PIN box hidden, never a stale "yes") and re-reads it from the server.
    if (!leaves) patch.voucherFillable = undefined;
    // "No POD" is SERVER-derived too: only a Delivered order can be flagged, so any other new status clears it at
    // once; a move INTO Delivered is re-read below (never a stale badge either way).
    if (!leaves && updated.status != null && updated.status !== 'DELIVERED') patch.noPod = false;
    setOrders((prev) => (leaves
      ? prev.filter((o) => o.id !== updated.id)
      : prev.map((o) => (o.id === updated.id ? { ...o, ...patch } : o))));
    if (leaves) { setTotal((t) => (t == null ? t : Math.max(0, t - 1))); return; }
    const seq = (fillableSeqRef.current[updated.id] ?? 0) + 1;
    fillableSeqRef.current[updated.id] = seq;
    void apiJson<{
      voucherFillable?: boolean; noPod?: boolean;
      voucherCode?: string | null; voucherPin?: string | null; voucherCodeMasked?: boolean; voucherIssued?: boolean;
    } | null>(`/api/admin/gift-orders/${updated.id}`)
      .then((d) => {
        if (fillableSeqRef.current[updated.id] !== seq) return;
        const reread: Partial<OrderItem> = {};
        if (typeof d?.voucherFillable === 'boolean') reread.voucherFillable = d.voucherFillable;
        if (typeof d?.noPod === 'boolean') reread.noPod = d.noPod;
        // The re-read carries the code at the caller's access level — take code, PIN and flags TOGETHER.
        if (d && d.voucherCode !== undefined) {
          reread.voucherCode = d.voucherCode;
          reread.voucherPin = d.voucherPin ?? null;
          Object.assign(reread, voucherFlagsFrom(d));
        }
        if (!Object.keys(reread).length) return;
        setOrders((prev) => prev.map((o) => (o.id === updated.id ? { ...o, ...reread } : o)));
      })
      .catch(() => { /* stays hidden — Refresh re-reads it from the list */ });
  }, [refreshOrders]);

  // Header count: the SERVER total, but never fewer than the rows actually on screen.
  const shownTotal = total == null ? null : Math.max(total, orders.length);
  // Everything below is loaded (no cursor) yet the server counts more → newer orders arrived above.
  const hasNewAbove = !loading && !nextCursor && total != null && total > orders.length;

  async function downloadTemplate() {
    setDownloading(true); setDownloadErr('');
    try {
      // The sheet follows the console's active status filter AND search (see the note by the button).
      const params = new URLSearchParams();
      if (statusFilter !== 'all') params.set('status', statusFilter);
      if (query) params.set('q', query);
      const qs = params.toString() ? `?${params.toString()}` : '';
      const res = await fetch(`/api/admin/rewards/fulfilment/template${qs}`, { headers: authHeader() });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try { const j = await res.json() as { error?: string }; msg = j.error ?? msg; } catch { /* ignore */ }
        setDownloadErr(msg);
        return;
      }
      const blob = await res.blob();
      downloadBlob(blob, `fulfilment_sheet_${new Date().toISOString().slice(0, 10)}.xlsx`);
    } catch (e) {
      setDownloadErr(e instanceof Error ? e.message : 'Download failed');
    } finally {
      setDownloading(false);
    }
  }

  async function uploadSheet(file: File) {
    setUploading(true); setUploadErr(''); setResult(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      // Do NOT set Content-Type — the browser sets the multipart boundary.
      let res: Response;
      try {
        res = await fetch('/api/admin/rewards/fulfilment/upload', {
          method: 'POST',
          headers: authHeader(),
          body: fd,
        });
      } catch {
        // The upload updates orders — a dropped connection leaves the outcome unknown.
        setUploadErr(networkErrorMessage(MAYBE_SAVED_NOTE));
        return;
      }
      const json = await readJsonSafe<{ success?: boolean; data?: FulfilmentUploadResult; error?: string }>(res);
      if (!json) {
        // Non-JSON (proxy truncation / plain-text 5xx / edge 413) — orders may have been updated.
        setUploadErr(responseErrorMessage(res, json, MAYBE_SAVED_NOTE));
        return;
      }
      if (!res.ok || json.success === false) {
        setUploadErr(json.error ?? `Upload failed (HTTP ${res.status})`);
        return;
      }
      setResult(json.data ?? null);
      // The upload itself succeeded; a failed list refresh must not read as a failed upload.
      try { await refreshOrders(); } catch { /* best-effort — the Refresh button retries */ }
    } catch {
      setUploadErr(`Something went wrong showing the upload result. ${MAYBE_SAVED_NOTE}`);
    } finally {
      setUploading(false);
    }
  }

  function onFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) uploadSheet(file);
    e.target.value = '';
  }

  return (
    <div className="space-y-5">
      {viewNote && (
        <div className="flex items-center gap-2 rounded-xl border border-blue-100 bg-blue-50 px-4 py-2.5 text-xs text-blue-800" role="note">
          <Info className="h-3.5 w-3.5 shrink-0" /> {viewNote}
        </div>
      )}
      {/* Bulk fulfilment (Gifsy operators only — the template/upload endpoints are GIFSY-gated) */}
      {canManage && (
      <div className="bg-white rounded-2xl border border-gray-100 shadow-sm px-6 py-5 space-y-4">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-xl bg-green-50">
            <FileSpreadsheet className="w-4 h-4 text-green-600" />
          </div>
          <div>
            <p className="text-sm font-semibold text-gray-900">Bulk fulfilment</p>
            <p className="text-xs text-gray-500 mt-0.5">
              Download the fulfilment sheet (includes the delivery address for physical gifts), fill in voucher codes / tracking numbers, pick a New Status from the drop-down (a later status such as DELIVERED records every step in between; blank saves voucher / tracking only), optionally add a past Dispatch / Delivery date (type it as DD-MM-YYYY), then upload it back. Upload at most {FULFILMENT_MAX_ROWS} rows at a time. The sheet&rsquo;s &ldquo;Read me&rdquo; tab explains each status.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={downloadTemplate}
            disabled={downloading}
            className="flex items-center gap-2 px-4 py-2 bg-[var(--brand-primary)] text-white text-sm font-semibold rounded-xl hover:opacity-90 disabled:opacity-40"
          >
            {downloading
              ? <div className="w-4 h-4 border-2 border-white/40 border-t-white rounded-full animate-spin" />
              : <Download className="w-4 h-4" />}
            Download fulfilment sheet
          </button>

          <button
            onClick={() => fileRef.current?.click()}
            disabled={uploading}
            className="flex items-center gap-2 px-4 py-2 border border-gray-200 text-gray-700 text-sm font-semibold rounded-xl hover:bg-gray-50 disabled:opacity-40"
          >
            {uploading
              ? <div className="w-4 h-4 border-2 border-gray-200 border-t-[var(--brand-primary)] rounded-full animate-spin" />
              : <Upload className="w-4 h-4 text-gray-400" />}
            Upload filled sheet
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".xlsx,.xls"
            onChange={onFileChange}
            className="hidden"
          />
        </div>
        {/* Say exactly what the download contains — it follows the list's filter + search. */}
        <p className="text-xs text-gray-500" data-testid="fulfilment-export-scope">
          The sheet includes {statusFilter === 'all' ? 'all orders awaiting fulfilment' : `all ${statusFilter} orders`}
          {query ? <> matching &ldquo;{query}&rdquo;</> : null} — not just the rows loaded below. Vouchers still being
          issued via API (no code yet) are left out: the API delivers them, or use Retry / Fulfil manually here.
        </p>

        {downloadErr && (
          <div className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2 text-sm text-red-700">
            <XCircle className="w-4 h-4 shrink-0" /> {downloadErr}
          </div>
        )}
        {uploadErr && (
          <div className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5 text-sm text-red-700">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" /> <span>{uploadErr}</span>
          </div>
        )}

        {/* Upload result */}
        {result && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {[
                { label: 'Processed', value: result.processed, color: 'bg-gray-50 border-gray-200 text-gray-800' },
                { label: 'Succeeded', value: result.succeeded, color: 'bg-green-50 border-green-200 text-green-700' },
                { label: 'Skipped',   value: result.skipped,   color: 'bg-amber-50 border-amber-200 text-amber-700' },
                { label: 'Failed',    value: result.failed,    color: result.failed > 0 ? 'bg-red-50 border-red-200 text-red-700' : 'bg-gray-50 border-gray-200 text-gray-800' },
              ].map((s) => (
                <div key={s.label} className={`rounded-xl border px-4 py-3 text-center ${s.color}`}>
                  <p className="text-2xl font-bold">{s.value}</p>
                  <p className="text-xs font-medium mt-0.5 opacity-70">{s.label}</p>
                </div>
              ))}
            </div>

            <UploadTruncationNote shown={result.errors.length} total={result.failed} truncated={result.errorsTruncated} noun="row errors" next={TRUNCATION_NEXT.PARTIAL_SAVE} />
            {result.errors.length > 0 && (
              <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 space-y-1 max-h-44 overflow-y-auto" data-testid="fulfilment-errors">
                <p className="text-xs font-semibold text-amber-700 mb-2">Row errors</p>
                {result.errors.map((er, i) => (
                  <p key={i} className="text-xs text-amber-700">
                    <span className="font-mono font-semibold">
                      Row {er.row}{er.orderNumber ? ` — ${er.orderNumber}` : ''}:{' '}
                    </span>
                    {er.message}
                  </p>
                ))}
              </div>
            )}
            {result.errors.length === 0 && (
              <div className="flex items-center gap-2 text-sm text-emerald-700">
                <CheckCircle2 className="w-4 h-4" /> All rows processed without errors.
              </div>
            )}
            <FulfilmentUploadNotices notices={result.notices} truncated={result.noticesTruncated} total={result.noticeCount} counts={result.noticeCounts} rowCount={result.noticeRowCount} />
          </div>
        )}
      </div>
      )}

      {/* Orders queue */}
      <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 border-b border-gray-100">
          <div className="flex items-center gap-2">
            <Package className="h-4 w-4 text-[var(--brand-primary)]" />
            <h2 className="text-sm font-bold text-gray-900">Redemption orders</h2>
            {/* Polite announcement of the search result (screen readers); empty when not searching. */}
            <span className="sr-only" role="status" aria-live="polite" data-testid="orders-search-status">
              {query && !loading && !error && shownTotal != null
                ? `${shownTotal} ${shownTotal === 1 ? 'order matches' : 'orders match'} '${query}'`
                : ''}
            </span>
            <span className="text-xs text-gray-400" data-testid="orders-count" aria-live="polite">
              {shownTotal == null
                ? ''
                : orders.length < shownTotal
                  ? `(showing ${fmtPts(orders.length)} of ${fmtPts(shownTotal)})`
                  : `(${fmtPts(shownTotal)})`}
            </span>
            {hasNewAbove && (
              <button
                onClick={() => { void refreshOrders(); }}
                className="text-[11px] font-semibold text-[var(--brand-primary)] hover:underline"
              >
                New orders — Refresh
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-gray-400" aria-hidden="true" />
              <label htmlFor="orders-search" className="sr-only">Search orders</label>
              <input
                id="orders-search"
                ref={searchRef}
                type="search"
                value={searchInput}
                maxLength={ORDER_SEARCH_MAX_LEN}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Reward, order ID, outlet ID, name or phone"
                className="w-64 max-w-full text-sm border border-gray-200 rounded-lg pl-8 pr-14 py-1.5 bg-white focus:outline-none focus:border-gray-400"
              />
              {searchInput && (
                <button
                  type="button"
                  onClick={() => { setSearchInput(''); setQuery(''); searchRef.current?.focus(); }}
                  aria-label="Clear search"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 px-1.5 py-0.5 text-[11px] font-semibold text-gray-500 hover:text-gray-800"
                >
                  Clear
                </button>
              )}
            </div>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="text-sm border border-gray-200 rounded-lg px-3 py-1.5 bg-white focus:outline-none focus:border-gray-400"
            >
              {ORDER_STATUS_FILTERS.map((s) => (
                <option key={s} value={s}>{s === 'all' ? 'All statuses' : s}</option>
              ))}
            </select>
            <button
              onClick={() => { void refreshOrders(); }}
              className="p-2 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-50"
              aria-label="Refresh orders"
            >
              <RefreshCw className="h-4 w-4" />
            </button>
          </div>
        </div>

        {error && (
          <div className="m-4 flex items-center gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2 text-sm text-red-700" role="alert">
            <XCircle className="w-4 h-4 shrink-0" /> <span className="flex-1">{error}</span>
            <button
              onClick={() => { void loadOrders(statusRef.current); }}
              className="px-2.5 py-1 text-xs font-semibold rounded-lg border border-red-200 bg-white hover:bg-red-50"
            >
              Retry
            </button>
          </div>
        )}
        {refreshNote && !error && (
          <p className="mx-4 mt-3 text-xs text-gray-500" role="status">{refreshNote}</p>
        )}

        {loading ? (
          <div className="flex items-center justify-center py-16" aria-label="Loading">
            <div className="w-6 h-6 border-2 border-gray-200 border-t-[var(--brand-primary)] rounded-full animate-spin" />
          </div>
        ) : orders.length === 0 ? (
          error ? null : (
            <p className="text-sm text-gray-400 text-center py-12" role="status">
              {query ? `No orders match '${query}'` : 'No orders in this view.'}
            </p>
          )
        ) : (
          <div className="overflow-x-auto">
            {/* ONE note for the whole queue (not per row) when any code is shown masked to this viewer. */}
            {orders.some((o) => o.voucherCodeMasked && hasIssuedVoucher(o.voucherCode)) && (
              <p className="mx-4 mt-3 text-xs text-gray-500" data-testid="orders-voucher-masked-note">
                Voucher codes show only the last 4 characters. {MASKED_CODE_HINT}.
              </p>
            )}
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 text-left text-xs text-gray-400">
                  <th className="px-4 py-3 font-medium">Order</th>
                  <th className="px-4 py-3 font-medium">Redeemed on (IST)</th>
                  <th className="px-4 py-3 font-medium">Reward</th>
                  <th className="px-4 py-3 font-medium">Partner · Outlet ID</th>
                  <th className="px-4 py-3 font-medium">Phone</th>
                  <th className="px-4 py-3 font-medium">Mode</th>
                  <th className="px-4 py-3 font-medium">Points</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  {canManage && <th className="px-4 py-3 font-medium text-right">Action</th>}
                </tr>
              </thead>
              <tbody ref={tableRef} className="divide-y divide-gray-50">
                {/* Keyed by id+status+voucher-presence so an in-place status change OR a cleared code
                    remounts the row and its "Advance to" draft re-initialises from the NEW options. */}
                {orders.map((o) => (
                  <React.Fragment key={o.id}>
                    <OrderRow
                      key={`${o.id}:${o.status}:${o.voucherCode || o.voucherIssued ? 'v' : '-'}:${o.hubbleNeedsReconcile ? 'r' : '-'}`}
                      order={o}
                      onTransitioned={applyOrderUpdate}
                      canManage={canManage}
                      canCancelVoucher={canCancelVoucher}
                      loadedAtMs={loadedAtMs}
                      canViewPod={canViewPod}
                      podOpen={podOpenIds.has(o.id)}
                      podBusy={podBusyIds.has(o.id)}
                      onTogglePod={() => setPodOpenIds((s) => toggleSet(s, o.id, !s.has(o.id)))}
                    />
                    {canViewPod && podOpenIds.has(o.id) && (
                      <tr>
                        <td colSpan={canManage ? 9 : 8} className="px-4 py-4 bg-gray-50/70">
                          <OrderPodPanel
                            orderId={o.id}
                            audience="portal"
                            refreshKey={o.status}
                            onUploadingChange={(busy) => setPodBusyIds((s) => toggleSet(s, o.id, busy))}
                            onChanged={(l) =>
                              setOrders((prev) => prev.map((x) => (x.id === o.id ? { ...x, noPod: l.noPod } : x)))
                            }
                          />
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {!loading && orders.length > 0 && (nextCursor || loadMoreErr) && (
          <div className="flex flex-col items-center gap-2 px-4 py-4 border-t border-gray-100">
            {loadMoreErr && (
              <div className="flex items-center gap-2 text-xs text-red-600" role="alert">
                <XCircle className="w-3.5 h-3.5 shrink-0" /> {loadMoreErr}
              </div>
            )}
            {nextCursor && (
              <button
                onClick={loadMore}
                disabled={loadingMore}
                aria-busy={loadingMore}
                className="px-4 py-2 text-xs font-semibold rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-50 disabled:opacity-50"
              >
                {loadingMore ? 'Loading…' : loadMoreErr ? 'Retry load more' : 'Load more orders'}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/* ════════════════════════════════════════════════════════════════════════════
   Gifsy Settings panel (retained — localStorage settings, NOT the gift blob)
   ════════════════════════════════════════════════════════════════════════════ */

/** The settings keys the Gifsy Settings panel actually edits — the ONLY keys its Save PUTs. */
function pickPanelSettings(
  s: GifsySettings,
): Pick<GifsySettings, 'redemptionChannels' | 'pointsConversionRate' | 'minBankTransferAmount' | 'minVoucherFreeAmount'> {
  return {
    redemptionChannels:    s.redemptionChannels,
    pointsConversionRate:  s.pointsConversionRate,
    minBankTransferAmount: s.minBankTransferAmount,
    minVoucherFreeAmount:  s.minVoucherFreeAmount,
  };
}

function GifsySettingsPanel() {
  const [settings, setSettings] = useState<GifsySettings>(() => getGifsySettings());
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // These settings persist via PUT /v1/admin/settings, which is GIFSY_ADMIN-only, and they
  // are Gifsy operating config (conversion rate, channels, min thresholds). Hide the panel
  // entirely for non-Gifsy admins rather than show controls whose save would 403.
  const isGifsyAdmin = useAdminSession().role === 'GIFSY_ADMIN';
  if (!isGifsyAdmin) return null;

  const flash = (ok: boolean) => {
    if (ok) { setError(null); setSaved(true); setTimeout(() => setSaved(false), 2000); }
    else {
      setError('Could not save — please retry.');
      // Revert the optimistic change so the UI never shows an unsaved (e.g. 403'd) edit.
      setSettings(getGifsySettings());
    }
  };

  // Save ONLY the keys this panel edits (redemption channels + conversion rate + the two minimum
  // thresholds). Never PUT the whole settings snapshot: that would also write back the DERIVED
  // uniquenessPolicy and a mount-time salesApp / creditsPayouts / visibilityConfig snapshot,
  // clobbering changes made elsewhere since this panel mounted.
  const applyAndSave = (updater: (s: GifsySettings) => GifsySettings) => {
    const next = updater(settings);
    setSettings(next);
    // The only instant-save control here is the channel toggle → persist just that key.
    void saveGifsySettings({ redemptionChannels: next.redemptionChannels }).then(flash);
  };

  const handleSave = () => {
    void saveGifsySettings(pickPanelSettings(settings)).then(flash);
  };

  return (
    <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
      <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100">
        <div className="flex items-center gap-2">
          <Settings2 className="h-4 w-4 text-[var(--brand-primary)]" />
          <h2 className="text-sm font-bold text-gray-900">Gifsy Settings</h2>
        </div>
        <p className="text-xs text-gray-400">Configurable by Gifsy admin only</p>
      </div>

      <div className="px-5 py-4 border-b border-gray-100 space-y-3">
        <p className="text-xs font-semibold text-gray-700">Redemption Channels</p>
        <div className="flex flex-wrap gap-3">
          {(
            [
              { key: 'physicalGifts', label: 'Physical Gifts', icon: Gift,     color: 'text-emerald-600' },
              { key: 'vouchers',      label: 'Vouchers',        icon: Tag,      color: 'text-amber-500'   },
              { key: 'bankTransfer',  label: 'Bank Transfer',   icon: Banknote, color: 'text-blue-500'    },
            ] as const
          ).map(({ key, label, icon: Icon, color }) => {
            const enabled = settings.redemptionChannels?.[key] ?? true;
            return (
              <button
                key={key}
                onClick={() =>
                  applyAndSave((s) => ({
                    ...s,
                    redemptionChannels: {
                      physicalGifts: s.redemptionChannels?.physicalGifts ?? true,
                      vouchers:      s.redemptionChannels?.vouchers      ?? true,
                      bankTransfer:  s.redemptionChannels?.bankTransfer  ?? true,
                      [key]: !enabled,
                    },
                  }))
                }
                className={`flex items-center gap-2 px-3 py-2 rounded-xl border text-xs font-semibold transition-all ${
                  enabled ? 'bg-white border-gray-200 text-gray-800' : 'bg-gray-50 border-gray-200 text-gray-400'
                }`}
              >
                <Icon className={`h-3.5 w-3.5 ${enabled ? color : 'text-gray-300'}`} />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="p-5 grid grid-cols-1 sm:grid-cols-3 gap-5">
        <div className="space-y-1.5">
          <label className="text-xs font-semibold text-gray-700 flex items-center gap-1.5">
            <DollarSign className="h-3.5 w-3.5 text-[var(--brand-primary)]" /> Points Conversion Rate
          </label>
          <div className="flex items-center gap-2 mt-2">
            <span className="text-xs text-gray-500 shrink-0">1 pt =</span>
            <div className="relative flex-1">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">₹</span>
              <input
                type="number" min={0.01} step={0.01}
                value={settings.pointsConversionRate}
                onChange={(e) => setSettings((s) => ({ ...s, pointsConversionRate: parseFloat(e.target.value) || 1 }))}
                className="w-full text-sm border border-gray-200 rounded-xl pl-7 pr-3 py-2 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
              />
            </div>
          </div>
        </div>

        <div className="space-y-1.5">
          <label className="text-xs font-semibold text-gray-700 flex items-center gap-1.5">
            <Banknote className="h-3.5 w-3.5 text-blue-500" /> Min Bank Transfer (₹)
          </label>
          <div className="relative mt-2">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">₹</span>
            <input
              type="number" min={1} step={1}
              value={settings.minBankTransferAmount}
              onChange={(e) => setSettings((s) => ({ ...s, minBankTransferAmount: parseInt(e.target.value) || 100 }))}
              className="w-full text-sm border border-gray-200 rounded-xl pl-7 pr-3 py-2 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <label className="text-xs font-semibold text-gray-700 flex items-center gap-1.5">
            <Ticket className="h-3.5 w-3.5 text-amber-500" /> Min Free-Amount Voucher (₹)
          </label>
          <div className="relative mt-2">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">₹</span>
            <input
              type="number" min={1} step={1}
              value={settings.minVoucherFreeAmount}
              onChange={(e) => setSettings((s) => ({ ...s, minVoucherFreeAmount: parseInt(e.target.value) || 100 }))}
              className="w-full text-sm border border-gray-200 rounded-xl pl-7 pr-3 py-2 focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
            />
          </div>
        </div>
      </div>

      <div className="px-5 pb-4 flex items-center justify-between">
        <p className="text-[10px] text-gray-400 flex items-center gap-1">
          <Info className="h-3 w-3" />
          {error ? <span className="text-red-500">{error}</span> : 'Changes apply immediately to all partner sessions.'}
        </p>
        <button
          onClick={handleSave}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold transition-all ${
            saved ? 'bg-emerald-100 text-emerald-700' : 'bg-[var(--brand-primary)] text-white hover:bg-[var(--brand-primary-dark)]'
          }`}
        >
          {saved ? <><Check className="h-4 w-4" /> Saved</> : <><Save className="h-4 w-4" /> Save Settings</>}
        </button>
      </div>
    </div>
  );
}

/* ════════════════════════════════════════════════════════════════════════════
   Page
   ════════════════════════════════════════════════════════════════════════════ */

type Tab = 'catalogue' | 'fulfilment';

export default function AdminGiftsPage() {
  const [tab, setTab] = useState<Tab>('catalogue');

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-bold text-gray-900">Reward Catalogue &amp; Fulfilment</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            Manage the reward catalogue and process redemption orders.
          </p>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-2 border-b border-gray-100">
        {([
          { key: 'catalogue', label: 'Catalogue',  icon: Gift },
          { key: 'fulfilment', label: 'Fulfilment', icon: Package },
        ] as const).map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={`flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 -mb-px transition-colors ${
              tab === key
                ? 'border-[var(--brand-primary)] text-[var(--brand-primary)]'
                : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}
          >
            <Icon className="h-4 w-4" /> {label}
          </button>
        ))}
      </div>

      {tab === 'catalogue' ? <CatalogueTab /> : <FulfilmentTab />}

      {/* Gifsy settings — shown under both tabs as a global config surface */}
      <GifsySettingsPanel />
    </div>
  );
}
