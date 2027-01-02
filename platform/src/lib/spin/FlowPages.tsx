'use client';

/** The plain pages of the flow, in the wheel's own look: a message, and the outlet list. */
import { Fragment, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { formatClosing, SpinLogo } from '@/components/spin';
import look from '@/components/spin/spin.module.css';
import type { EntryRow, OutletLists } from './spin-api';
import { campaignWords } from './refusals';
import styles from './flow.module.css';

function Page({ children, live }: { children: ReactNode; live?: boolean }) {
  return (
    <div className={clsx(look.screen, look.centred, look.accessScreen)}>
      <SpinLogo />
      <div className={look.column}>
        <div className={clsx(look.card, look.messageCard)} role={live ? 'status' : undefined}>
          {children}
        </div>
      </div>
    </div>
  );
}

export function LoadingPage() {
  return (
    <Page live>
      <p className={clsx(look.messageText, look.lastText)}>Loading...</p>
    </Page>
  );
}

export interface PageAction {
  label: string;
  onClick: () => void;
}

export function MessagePage({ title, text, detail, actions }: { title: string; text: string; detail?: string | null; actions: PageAction[] }) {
  return (
    <Page>
      <h1 className={look.messageTitle}>{title}</h1>
      <p className={clsx(look.messageText, look.lastText)}>{text}</p>
      {detail && <p className={styles.detail}>{detail}</p>}
      {actions.length > 0 && (
        <div className={styles.actions}>
          {actions.map((a, i) => (
            <button
              key={a.label}
              type="button"
              onClick={a.onClick}
              className={clsx(look.button, look.buttonLarge, i === 0 ? look.buttonPrimary : look.buttonOutline)}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}
    </Page>
  );
}

/**
 * What to tell an owner about a gift that still has to be chosen or claimed, so that it is not forgotten among several
 * shops. Null for every other shop. One that won but has spins left is among those: its own page does not say more either.
 */
export function waitingGift({ step, campaign }: EntryRow): string | null {
  if (step !== 'CHOOSE_GIFT' && step !== 'CLAIM') return null;
  if (campaign.state === 'LIVE') return step === 'CHOOSE_GIFT' ? 'Gift waiting: choose your gift' : 'Gift waiting: send your details';
  // Nothing can be done any more once the campaign has stopped.
  return campaign.state === 'PAUSED' ? 'Gift waiting. The campaign is paused; you can finish when it resumes.' : null;
}

/** Waiting gifts first, those that can be finished now before the paused ones; otherwise the server's order. */
const urgency = (e: EntryRow) => (!waitingGift(e) ? 2 : e.campaign.state === 'LIVE' ? 0 : 1);

function when(entry: EntryRow): string {
  const { state, startAt, endAt } = entry.campaign;
  if (state === 'LIVE') {
    const closes = formatClosing(endAt);
    const spins = entry.spinsRemaining;
    if (waitingGift(entry)) return closes ? `Closes on ${closes}` : '';
    return [spins > 0 ? `${spins} spin${spins === 1 ? '' : 's'} left` : 'All spins used', closes && `Closes on ${closes}`].filter(Boolean).join(' · ');
  }
  const opens = state === 'NOT_STARTED' ? formatClosing(startAt) : null;
  return opens ? `Opens on ${opens}` : campaignWords(state).title;
}

/** Another outlet of the same login. It must be switched to before its wheel can be opened. */
export interface SiblingOutlet {
  partnerId: string;
  name: string;
  code: string;
}

export interface OutletListPageProps {
  entries: EntryRow[];
  siblings: SiblingOutlet[];
  /** The campaigns of the siblings, as far as the server told them. */
  others: OutletLists['others'];
  busy: boolean;
  onOpen: (entry: EntryRow) => void;
  onSwitch: (sibling: SiblingOutlet) => void;
  leave: PageAction;
}

/** The gift picture and name above the claim form, with the way back to the gifts while it may still be changed. */
export function ChosenGift({ name, imageUrl, onChange }: { name: string; imageUrl: string | null; onChange?: () => void }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return (
    <div className={clsx(styles.note, styles.gift)}>
      {imageUrl && imageUrl !== failedUrl && (
        // eslint-disable-next-line @next/next/no-img-element -- address is set per campaign
        <img src={imageUrl} alt="" onError={() => setFailedUrl(imageUrl)} />
      )}
      <span className={styles.giftWords}>
        <span>Your gift</span>
        <strong>{name}</strong>
      </span>
      {onChange && (
        <button type="button" onClick={onChange} className={styles.changeGift}>
          Change gift
        </button>
      )}
    </div>
  );
}

export function OutletListPage({ entries, siblings, others, busy, onOpen, onSwitch, leave }: OutletListPageProps) {
  const elsewhere = siblings
    .map((sibling) => {
      const waiting = (others.find((o) => o.partnerId === sibling.partnerId)?.entries ?? []).filter((e) => waitingGift(e));
      return { sibling, waiting: waiting.sort((a, b) => urgency(a) - urgency(b)) };
    })
    .sort((a, b) => (a.waiting[0] ? urgency(a.waiting[0]) : 2) - (b.waiting[0] ? urgency(b.waiting[0]) : 2));
  const campaigns = new Set(entries.map((e) => e.campaign.code)).size;
  return (
    <Page>
      <h1 className={look.messageTitle}>Choose Your Outlet</h1>
      <p className={clsx(look.messageText, look.lastText)}>
        {entries.length > 0 ? 'Which outlet do you want to spin for?' : 'This outlet is not in a wheel campaign right now.'}
      </p>
      {entries.length > 0 && (
        <ul className={styles.list}>
          {[...entries].sort((a, b) => urgency(a) - urgency(b)).map((e) => (
            <li key={e.entryId}>
              <button type="button" disabled={busy} onClick={() => onOpen(e)} className={styles.row}>
                <span className={styles.name}>{e.outletName}</span>
                <span className={styles.detail}>{[e.outletCode, `${e.tierName} Tier`].filter(Boolean).join(' · ')}</span>
                {campaigns > 1 && <span className={styles.detail}>{e.campaign.name}</span>}
                {waitingGift(e) && <span className={styles.waiting}>{waitingGift(e)}</span>}
                <span className={styles.detail}>{when(e)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {siblings.length > 0 && (
        <>
          <h2 className={styles.heading}>Your other outlets</h2>
          <ul className={styles.list}>
            {elsewhere.map(({ sibling: s, waiting }) => (
              <li key={s.partnerId}>
                <button type="button" disabled={busy} onClick={() => onSwitch(s)} className={styles.row}>
                  <span className={styles.name}>{s.name}</span>
                  <span className={styles.detail}>{s.code}</span>
                  {waiting.map((e) => (
                    <Fragment key={e.entryId}>
                      {waiting.length > 1 && <span className={styles.detail}>{e.campaign.name}</span>}
                      <span className={styles.waiting}>{waitingGift(e)}</span>
                      <span className={styles.detail}>{when(e)}</span>
                    </Fragment>
                  ))}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className={styles.actions}>
        <button type="button" onClick={leave.onClick} className={clsx(look.button, look.buttonLarge, look.buttonOutline)}>
          {leave.label}
        </button>
      </div>
    </Page>
  );
}
