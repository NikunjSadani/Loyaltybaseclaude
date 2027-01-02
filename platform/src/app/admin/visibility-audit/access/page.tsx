'use client';

/**
 * /admin/visibility-audit/access — "Auditor access" (Visibility campaigns, VISIBILITY-CAMPAIGNS-DESIGN.md "Auditor
 * role"): head office (CLIENT_ADMIN) and an assumed Gifsy admin choose which of the client's active MIS users are
 * Visibility Auditors. GET / POST / DELETE /api/visibility/audit/grants (server: role, tenant, campaigns switch,
 * active-MIS check, audit log on every change, automatic turn-off when a user stops being an active MIS user).
 *
 * - Every change is confirmed in a dialog that says exactly what the person gets / loses; one request per confirm
 *   (ref guard); a refusal is a focused red alert and the list is re-read (the old list stays meanwhile).
 * - Access the server turned off by itself says why ("Turned off automatically: user was deactivated").
 * - MIS users are created by Gifsy in User Accounts — this screen never creates a user (said on screen).
 * - Anyone else gets a plain note and no API call; a tenant without campaigns gets the server's refusal.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, Loader2, ShieldCheck } from 'lucide-react';
import { useAdminSession } from '@/lib/admin-session';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import {
  actorLine,
  phoneEnding,
  visibilityAuditApi,
  VISIBILITY_AUDIT_ROUTE,
  type AuditorEligibleUser,
  type AuditorGrantListResponse,
  type AuditorGrantRow,
} from '@/lib/visibility-audit';
import { formatISTDateTime } from '@/lib/ist-date';
import { formatCampaignCount } from '@/lib/visibility-campaigns-shared';

type ListState =
  | { status: 'loading' }
  | { status: 'refused'; message: string }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: AuditorGrantListResponse; refreshing: boolean };
type Pending = { kind: 'grant'; user: AuditorEligibleUser } | { kind: 'revoke'; grant: AuditorGrantRow } | null;

const REVOKE_NOTE_MAX = 500;

export default function AuditorAccessPage() {
  const session = useAdminSession();
  const role = session.role as string;
  return (
    <div className="space-y-5 fade-in">
      <div>
        <Link href={VISIBILITY_AUDIT_ROUTE} className="inline-flex items-center gap-1 text-xs text-gray-600 hover:underline">
          <ArrowLeft className="h-3 w-3" aria-hidden /> Visibility audit
        </Link>
        <h1 className="mt-1 flex items-center gap-2 text-lg font-bold text-gray-900">
          <ShieldCheck className="h-5 w-5 text-[var(--brand-primary)]" aria-hidden /> Auditor access
        </h1>
      </div>
      {session.loading ? (
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-gray-500" role="status" aria-live="polite">
          <Loader2 className="h-6 w-6 animate-spin text-gray-300" aria-hidden />
          <span>Loading…</span>
        </div>
      ) : role !== 'CLIENT_ADMIN' && role !== 'GIFSY_ADMIN' ? (
        <p role="status" data-testid="access-role-note" className="rounded-2xl border border-gray-200 bg-white px-4 py-6 text-sm text-gray-700">
          Head office chooses who is a Visibility Auditor. Your role can&apos;t change this.
        </p>
      ) : (
        <AuditorAccess gifsy={role === 'GIFSY_ADMIN'} />
      )}
    </div>
  );
}

function who(u: { name: string | null; phone: string | null; email: string | null }): string {
  return u.name?.trim() || u.email || phoneEnding(u.phone) || 'Unnamed user';
}

function contact(u: { phone: string | null; email: string | null }): string {
  return [phoneEnding(u.phone) ? `Mobile ${phoneEnding(u.phone)}` : null, u.email].filter(Boolean).join(' · ');
}

function AuditorAccess({ gifsy }: { gifsy: boolean }) {
  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [pick, setPick] = useState('');
  const [pending, setPending] = useState<Pending>(null);
  const [outcome, setOutcome] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setList((s) => (s.status === 'ready' ? { ...s, refreshing: true } : { status: 'loading' }));
    const r = await visibilityAuditApi.grants();
    if (mine !== seq.current) return;
    if (r.ok) {
      setReloadError(null);
      setList({ status: 'ready', data: r.data, refreshing: false });
      return;
    }
    if (r.status === 403) {
      setList({ status: 'refused', message: r.message });
      return;
    }
    setList((s) => (s.status === 'ready' ? { ...s, refreshing: false } : { status: 'error', message: r.message }));
    setReloadError(r.message);
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on mount (repo pattern)
    void load();
  }, [load]);

  useEffect(() => {
    if (outcome) alertRef.current?.focus();
  }, [outcome]);

  if (list.status === 'refused') {
    return (
      <p role="status" data-testid="access-refused" className="rounded-2xl border border-gray-200 bg-white px-4 py-6 text-sm text-gray-700">
        {list.message}
      </p>
    );
  }

  const live = list.status === 'ready' ? list.data.grants.filter((g) => g.revokedAt == null) : [];
  const past = list.status === 'ready' ? list.data.grants.filter((g) => g.revokedAt != null) : [];
  const eligible = list.status === 'ready' ? list.data.eligibleUsers : [];
  const picked = eligible.find((u) => u.userId === pick) ?? null;

  return (
    <div className="space-y-4">
      <div className="space-y-1 text-sm text-gray-600">
        <p>
          {gifsy ? 'Choose which of this client’s MIS users are Visibility Auditors.' : 'Choose which of your MIS users are Visibility Auditors.'} A
          Visibility Auditor sees every visibility capture of the client (standing and campaign) and can approve it, reject it (the rep can take it again
          that month) or put it on hold for head office. Their decisions are recorded under their own name. Everything else
          stays as it is for them.
        </p>
        <p className="text-xs text-gray-500">
          MIS users are created by Gifsy in User Accounts.{gifsy ? ' Add one there for this client.' : ' Ask your Gifsy account manager to add one.'} Every
          change here is recorded in the audit log.
        </p>
      </div>

      {outcome && (
        <div
          ref={alertRef}
          tabIndex={-1}
          role={outcome.tone === 'bad' ? 'alert' : 'status'}
          data-testid="access-outcome"
          className={`rounded-lg border px-4 py-3 text-sm focus:outline-none ${
            outcome.tone === 'bad' ? 'border-red-200 bg-red-50 text-red-800' : 'border-emerald-200 bg-emerald-50 text-emerald-800'
          }`}
        >
          {outcome.text}
          <button type="button" className="ml-3 text-xs underline" onClick={() => setOutcome(null)}>
            Dismiss
          </button>
        </div>
      )}

      {list.status === 'loading' && (
        <div className="flex items-center justify-center gap-2 py-12 text-sm text-gray-500" role="status" aria-live="polite" data-testid="access-loading">
          <Loader2 className="h-6 w-6 animate-spin text-gray-300" aria-hidden />
          <span>Loading auditors…</span>
        </div>
      )}
      {list.status === 'error' && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          Couldn&apos;t load Auditor access: {list.message}
          <button type="button" className="ml-2 underline" onClick={() => void load()}>
            Retry
          </button>
        </div>
      )}
      {list.status === 'ready' && (
        <>
          {reloadError && (
            <p role="alert" className="text-xs text-red-700">
              Couldn&apos;t refresh the list: {reloadError} What you see may be out of date.{' '}
              <button type="button" className="underline" onClick={() => void load()}>
                Retry
              </button>
            </p>
          )}
          {list.refreshing && (
            <p role="status" aria-live="polite" className="text-xs text-gray-500">
              <Loader2 className="mr-1 inline h-3 w-3 animate-spin" aria-hidden /> Checking the latest state…
            </p>
          )}

          <section aria-labelledby="give-access" className="space-y-2 rounded-xl border border-gray-200 bg-white p-4">
            <h2 id="give-access" className="text-sm font-semibold text-gray-900">
              Give Visibility Auditor access
            </h2>
            {eligible.length === 0 ? (
              <p className="text-sm text-gray-600" data-testid="access-no-eligible">
                No active MIS user is left without access. New MIS users appear here once Gifsy adds them.
              </p>
            ) : (
              <div className="flex flex-wrap items-end gap-2">
                <div>
                  <label htmlFor="access-pick" className="mb-1 block text-xs text-gray-600">
                    MIS user
                  </label>
                  <select
                    id="access-pick"
                    value={pick}
                    onChange={(e) => setPick(e.target.value)}
                    className="min-w-[16rem] rounded-lg border border-gray-300 px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]"
                  >
                    <option value="">Choose an MIS user…</option>
                    {eligible.map((u) => (
                      <option key={u.userId} value={u.userId}>
                        {who(u)}
                        {contact(u) ? ` — ${contact(u)}` : ''}
                      </option>
                    ))}
                  </select>
                </div>
                <Button type="button" disabled={!picked || pending != null} onClick={() => picked && setPending({ kind: 'grant', user: picked })}>
                  Give access
                </Button>
              </div>
            )}
          </section>

          <section aria-labelledby="current-auditors" className="space-y-2">
            <h2 id="current-auditors" className="text-sm font-semibold text-gray-900">
              Visibility Auditors ({formatCampaignCount(live.length)})
            </h2>
            {live.length === 0 ? (
              <p className="rounded-xl border border-gray-200 bg-white px-4 py-4 text-sm text-gray-600" data-testid="access-none">
                Nobody has Visibility Auditor access yet.
              </p>
            ) : (
              <ul className="space-y-2" aria-label="Visibility Auditors">
                {live.map((g) => (
                  <li key={g.userId} className="flex flex-wrap items-center gap-3 rounded-xl border border-gray-200 bg-white p-3" data-testid={`grant-${g.userId}`}>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-gray-900">
                        {who(g)}
                        {!g.active && <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900">Not active</span>}
                      </p>
                      <p className="text-xs text-gray-600">
                        {contact(g) ? `${contact(g)} · ` : ''}Auditor since {formatISTDateTime(g.grantedAt)}
                        {g.grantedBy ? `, given by ${actorLine(g.grantedBy.name, g.grantedBy.role)}` : ''}
                      </p>
                      {!g.active && (
                        <p className="text-xs text-amber-800">This user is no longer an active MIS user, so the access does not work.</p>
                      )}
                    </div>
                    <Button type="button" variant="outline" disabled={pending != null} onClick={() => setPending({ kind: 'revoke', grant: g })} aria-label={`Turn off access: ${who(g)}`}>
                      Turn off access
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {past.length > 0 && (
            <section aria-labelledby="past-auditors" className="space-y-2">
              <h2 id="past-auditors" className="text-sm font-semibold text-gray-900">
                Access turned off ({formatCampaignCount(past.length)})
              </h2>
              <ul className="space-y-1.5" aria-label="Access turned off">
                {past.map((g) => (
                  <li key={g.userId} className="rounded-lg border border-gray-100 bg-gray-50 px-3 py-2 text-xs text-gray-700" data-testid={`past-${g.userId}`}>
                    <span className="font-medium text-gray-900">{who(g)}</span> · {g.revokedText ?? 'Turned off'}
                    {g.revokedAt ? ` on ${formatISTDateTime(g.revokedAt)}` : ''}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}

      {pending && (
        <ConfirmDialog
          pending={pending}
          onClose={() => setPending(null)}
          onDone={(text) => {
            setPending(null);
            setPick('');
            setOutcome({ tone: 'ok', text });
            void load();
          }}
          onFailed={(text) => {
            setPending(null);
            setOutcome({ tone: 'bad', text });
            void load();
          }}
          onRefused={() => void load()}
        />
      )}
    </div>
  );
}

function ConfirmDialog({
  pending,
  onClose,
  onDone,
  onFailed,
  onRefused,
}: {
  pending: NonNullable<Pending>;
  onClose: () => void;
  onDone: (text: string) => void;
  onFailed: (text: string) => void;
  /** A refusal shown inside the dialog (turn-off) — the page re-reads the list meanwhile. */
  onRefused: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  // A refused turn-off keeps the dialog (and the typed note) open with the server's words — never a lost note.
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const revokeErrorRef = useRef<HTMLParagraphElement>(null);
  const sending = useRef(false);
  const isGrant = pending.kind === 'grant';
  const person = isGrant ? pending.user : pending.grant;
  const name = who(person);

  useEffect(() => {
    if (revokeError) revokeErrorRef.current?.focus();
  }, [revokeError]);

  const confirm = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setRevokeError(null);
    const r = isGrant ? await visibilityAuditApi.grant(pending.user.userId) : await visibilityAuditApi.revoke(pending.grant.userId, note);
    sending.current = false;
    setBusy(false);
    if (!r.ok) {
      if (!isGrant) {
        setRevokeError(`Nothing was changed for ${name}: ${r.message}`);
        onRefused();
        return;
      }
      return onFailed(`Nothing was changed for ${name}: ${r.message}`);
    }
    onDone(isGrant ? `${name} is now a Visibility Auditor.` : `${name} is no longer a Visibility Auditor.`);
  };

  return (
    <Modal
      open
      onOpenChange={(o) => (!o && !busy ? onClose() : undefined)}
      title={isGrant ? `Make ${name} a Visibility Auditor?` : `Turn off Visibility Auditor access for ${name}?`}
      description={contact(person) ? `MIS user · ${contact(person)}` : 'MIS user'}
    >
      <div className="space-y-3">
        <p className="text-sm text-gray-700">
          {isGrant
            ? 'They will see every visibility capture of this client — standing and campaign (photos, answers and locations) — and can approve it, reject it or put it on hold for head office. Approved captures count for the visibility payout.'
            : 'From the moment you confirm they can no longer see or decide visibility captures (a decision already being saved finishes first). Decisions they already made stay as they are.'}
        </p>
        {!isGrant && (
          <div>
            <label htmlFor="revoke-note" className="mb-1 block text-xs text-gray-600">
              Why (optional — kept in the audit log)
            </label>
            <textarea
              id="revoke-note"
              value={note}
              maxLength={REVOKE_NOTE_MAX}
              onChange={(e) => setNote(e.target.value)}
              rows={2}
              className="w-full resize-none rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]"
            />
          </div>
        )}
        {revokeError && (
          <p
            ref={revokeErrorRef}
            tabIndex={-1}
            role="alert"
            data-testid="revoke-error"
            className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 focus:outline-none"
          >
            {revokeError} Your note is kept — try again or cancel.
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="button" variant={isGrant ? 'default' : 'destructive'} onClick={() => void confirm()} disabled={busy}>
            {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden /> : null}
            {isGrant ? 'Give access' : 'Turn off access'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
