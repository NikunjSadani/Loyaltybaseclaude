'use client';

/**
 * /scratch/approvers — "Approver access" (owner 2026-12-07: "MIS user + approve right"). Head office (CLIENT_ADMIN) and
 * an assumed Gifsy admin choose which of the brand's MIS users may approve scratch cards (any number of them).
 *
 * - Lists the brand's MIS users (name, masked mobile, active or not) with a "Can approve scratch cards" switch. Only
 *   ACTIVE users can be turned on (the server refuses too); a non-active user's switch says why (aria-describedby).
 * - A right the server turned off by itself (user deactivated / removed / no longer MIS) says so on the row — it never
 *   comes back on its own.
 * - Every change is confirmed in a dialog that says exactly what the person gets / loses; the server's own message is
 *   shown after (incl. "nothing changed"). The switch can't be pressed twice while a change is saving. A refusal is a
 *   red alert (focused) and the list is re-read in the background — the old list stays on screen meanwhile.
 * - More MIS users than the list shows ⇒ said on screen with the total (never cut silently).
 * - MIS users are created by Gifsy in User Accounts — this screen never creates a user (said on screen).
 * - Anyone else (MIS, SALES) sees a plain "not for your role" note; the API refuses them too.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { useScratchMe } from '@/lib/scratch/me';
import { scratchApproversApi, type ScratchApprover, type ScratchApproverList } from '@/lib/scratch/approvers';
import { istDateTime } from '@/lib/scratch/reports';
import { ErrorBox, Loading } from '../_components/scratch-shared';

type ListState = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; data: ScratchApproverList; refreshing: boolean };
type Pending = { user: ScratchApprover; to: boolean } | null;

export default function ScratchApproversPage() {
  const state = useScratchMe();
  if (state.status === 'loading') return <Loading label="Loading…" />;
  if (state.status === 'error') return <ErrorBox message={`Couldn't load your scratch-card profile: ${state.message}`} onRetry={state.retry} />;
  if (state.me.kind !== 'HO' && state.me.kind !== 'GIFSY') {
    return (
      <Card>
        <CardContent className="py-6 text-sm text-gray-700" role="status">
          Head office chooses who may approve scratch cards. Your role can&apos;t change this.
        </CardContent>
      </Card>
    );
  }
  return <ApproverAccess gifsy={state.me.kind === 'GIFSY'} />;
}

/** "••••3210" read out as "ending 3210" (the bullets mean nothing to a screen reader). */
function Mobile({ masked }: { masked: string }) {
  const last = /(\d{2,})$/.exec(masked)?.[1];
  if (!last) return <>{masked}</>;
  return (
    <>
      <span aria-hidden="true">{masked}</span>
      <span className="sr-only">ending {last}</span>
    </>
  );
}

function ApproverAccess({ gifsy }: { gifsy: boolean }) {
  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [pending, setPending] = useState<Pending>(null);
  const [outcome, setOutcome] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const seq = useRef(0);
  const alertRef = useRef<HTMLDivElement>(null);

  /** First load shows the loading state; a re-read keeps the current list on screen (no flash). */
  const load = useCallback(async () => {
    const mine = ++seq.current;
    setList((s) => (s.status === 'ready' ? { ...s, refreshing: true } : { status: 'loading' }));
    const r = await scratchApproversApi.list();
    if (mine !== seq.current) return; // a newer load was asked for
    if (r.ok) {
      setReloadError(null);
      setList({ status: 'ready', data: r.data, refreshing: false });
    } else {
      setList((s) => (s.status === 'ready' ? { ...s, refreshing: false } : { status: 'error', message: r.message }));
      setReloadError(r.message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (outcome?.tone === 'bad') alertRef.current?.focus();
  }, [outcome]);

  const put = (u: ScratchApprover) =>
    setList((s) => (s.status === 'ready' ? { ...s, data: { ...s.data, users: s.data.users.map((x) => (x.userId === u.userId ? u : x)) } } : s));

  const who = gifsy ? 'Choose which of this brand’s MIS users may approve scratch cards.' : 'Choose which of your MIS users may approve scratch cards.';

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-gray-900">Approver access</h1>
        <p className="text-sm text-gray-500">
          {who} With “Can approve scratch cards” on, an MIS user can open Approvals: approve or reject cards one by one, and download and
          upload the approvals Excel. Everything else stays view-only for them — no allocating, redeeming, payments, setup or resending
          links. Their decisions are recorded under their own name.
        </p>
        <p className="mt-1 text-xs text-gray-500">
          MIS users are created by Gifsy in User Accounts.{gifsy ? ' Add one there for this brand.' : ' Ask your Gifsy account manager to add one.'}
        </p>
      </div>

      {outcome && (
        <div
          ref={alertRef}
          tabIndex={-1}
          role={outcome.tone === 'bad' ? 'alert' : 'status'}
          className={
            outcome.tone === 'bad'
              ? 'rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 focus:outline-none focus:ring-2 focus:ring-red-400'
              : 'rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800'
          }
        >
          {outcome.text}
          <button type="button" className="ml-3 underline text-xs" onClick={() => setOutcome(null)}>
            Dismiss
          </button>
        </div>
      )}
      {list.status === 'ready' && reloadError && <ErrorBox message={`Couldn't refresh the list: ${reloadError} What you see may be out of date.`} onRetry={() => void load()} />}

      {list.status === 'loading' && <Loading label="Loading MIS users…" />}
      {list.status === 'error' && <ErrorBox message={list.message} onRetry={() => void load()} />}
      {list.status === 'ready' && (
        <>
          {list.refreshing && (
            <p className="text-xs text-gray-500" role="status">
              <Loader2 className="w-3 h-3 animate-spin inline mr-1" aria-hidden="true" />
              Checking the latest state…
            </p>
          )}
          {list.data.truncated && (
            <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              Showing the first {list.data.users.length.toLocaleString('en-IN')} of {list.data.total.toLocaleString('en-IN')} MIS users (by name).
            </p>
          )}
          {list.data.users.length === 0 ? (
            <Card>
              <CardContent className="py-6 text-sm text-gray-600" role="status">
                This brand has no MIS users yet. Gifsy creates them in User Accounts; they appear here once added.
              </CardContent>
            </Card>
          ) : (
            <ul className="space-y-2" aria-label="MIS users">
              {list.data.users.map((u) => {
                const blocked = !u.canApprove && !u.active;
                const noteId = `approver-note-${u.userId}`;
                return (
                  <li key={u.userId} className="flex flex-wrap items-center gap-3 rounded-xl border border-gray-200 bg-white p-3" data-testid={`approver-${u.userId}`}>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-gray-900">
                        {u.name}
                        {!u.active && (
                          <Badge variant="default" className="ml-2">
                            Not active
                          </Badge>
                        )}
                      </p>
                      <p className="text-xs text-gray-500">
                        Mobile <Mobile masked={u.mobileMasked} />
                        {u.canApprove && u.grantedAt ? ` · allowed to approve since ${istDateTime(u.grantedAt)}${u.grantedBy ? ` by ${u.grantedBy}` : ''}` : ''}
                      </p>
                      {u.autoRevokedNote && <p className="text-xs font-medium text-amber-800">{u.autoRevokedNote}.</p>}
                    </div>
                    <label className="flex min-h-11 items-center gap-2 text-sm text-gray-800">
                      <input
                        type="checkbox"
                        role="switch"
                        aria-checked={u.canApprove}
                        aria-label={`Can approve scratch cards: ${u.name}`}
                        aria-describedby={blocked ? noteId : undefined}
                        className="h-5 w-5"
                        checked={u.canApprove}
                        disabled={pending != null || blocked}
                        onChange={() => setPending({ user: u, to: !u.canApprove })}
                      />
                      Can approve scratch cards
                    </label>
                    {blocked && (
                      <p id={noteId} className="w-full text-xs text-gray-500">
                        Only active users can be allowed to approve. Gifsy can reactivate them in User Accounts.
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}

      {pending && (
        <ConfirmDialog
          pending={pending}
          onClose={() => setPending(null)}
          onDone={(u, text) => {
            put(u);
            setPending(null);
            setOutcome({ tone: 'ok', text });
          }}
          onFailed={(text) => {
            setPending(null);
            setOutcome({ tone: 'bad', text });
            void load(); // show the real state after a refusal (the current list stays on screen meanwhile)
          }}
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
}: {
  pending: NonNullable<Pending>;
  onClose: () => void;
  onDone: (u: ScratchApprover, text: string) => void;
  onFailed: (text: string) => void;
}) {
  const { user, to } = pending;
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const confirm = async () => {
    if (sending.current) return; // one request, however fast the clicks
    sending.current = true;
    setBusy(true);
    const r = await scratchApproversApi.set(user.userId, to);
    sending.current = false;
    setBusy(false);
    if (!r.ok) return onFailed(`Nothing was changed for ${user.name}: ${r.message}`);
    onDone(r.data.user, r.data.message);
  };
  return (
    <Modal
      open
      onOpenChange={(o) => (!o && !busy ? onClose() : undefined)}
      title={to ? `Allow ${user.name} to approve scratch cards?` : `Stop ${user.name} approving scratch cards?`}
      description={`MIS user · mobile ${user.mobileMasked}`}
    >
      <div className="space-y-3">
        <p className="text-sm text-gray-700">
          {to
            ? 'They will be able to approve or reject cards (one by one and with the approvals Excel). Approved cards go on to be paid. Everything else stays view-only for them.'
            : 'They can no longer approve or reject cards from the moment you confirm (a decision already being saved finishes first). Decisions they already made stay as they are.'}
        </p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="button" onClick={() => void confirm()} disabled={busy}>
            {busy ? <Loader2 className="w-4 h-4 animate-spin mr-1" aria-hidden="true" /> : null}
            {to ? 'Allow to approve' : 'Stop approving'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
