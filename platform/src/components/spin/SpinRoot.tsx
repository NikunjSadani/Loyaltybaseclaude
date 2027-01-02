'use client';

/**
 * Wraps every wheel screen: brand colours, typeface, short messages (toasts) and the "Powered by Gifsy"
 * footer. All styling hangs off this element, so nothing outside the wheel changes.
 */
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import * as ToastPrimitive from '@radix-ui/react-toast';
import clsx from 'clsx';
import { X } from 'lucide-react';
import { spinFont } from './spin-font';
import { brandVariables } from './theme';
import type { SpinBrand } from './types';
import styles from './spin.module.css';

export interface SpinNotice {
  title: string;
  description: string;
  /** Red, and read out at once. */
  problem?: boolean;
}

/** Heights in pixels of the fixed bars above and below the wheel. */
export interface SpinInsets {
  top: number;
  bottom: number;
}

interface SpinContextValue {
  brand: SpinBrand;
  /** Menus are drawn inside the wheel's root so that they get its colours. */
  container: HTMLElement | null;
  /** Where popups and confetti go when the wheel sits inside another layout; null = they cover the whole screen. */
  layer: HTMLElement | null;
  insets: SpinInsets | null;
  notify: (notice: SpinNotice) => void;
  /** Takes the message away, e.g. because its step is over. */
  dismiss: () => void;
}

const SpinContext = createContext<SpinContextValue | null>(null);

export function useSpin(): SpinContextValue {
  const value = useContext(SpinContext);
  if (!value) throw new Error('Spin screens must be placed inside <SpinRoot>');
  return value;
}

function scrollToTop(from: HTMLElement | null): void {
  for (let el = from; el; el = el.parentElement) if (el.scrollTop > 0) el.scrollTop = 0;
}

/** Scrolls to the top when `step` changes, in whatever scrolls around the wheel: the window, or a layout's own area. */
export function useStartAtTop(step: string): void {
  const { container } = useSpin();
  const last = useRef(step);
  useLayoutEffect(() => {
    if (last.current === step) return;
    last.current = step;
    scrollToTop(container);
  }, [step, container]);
}

export interface SpinRootProps {
  brand: SpinBrand;
  /** Default true. */
  showFooter?: boolean;
  /**
   * Give this when the wheel sits inside a layout with its own fixed bars (the partner portal). Backgrounds, popups,
   * confetti and messages then stay in the visible space between the bars, below them in stacking order.
   */
  insets?: SpinInsets | null;
  children: ReactNode;
}

export function SpinRoot({ brand, showFooter = true, insets = null, children }: SpinRootProps) {
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const [layer, setLayer] = useState<HTMLElement | null>(null);
  const [notice, setNotice] = useState<(SpinNotice & { id: number }) | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  const nextId = useRef(0);

  const notify = useCallback((n: SpinNotice) => {
    nextId.current += 1;
    setNotice({ ...n, id: nextId.current });
    setOpenId(nextId.current);
  }, []);
  const dismiss = useCallback(() => setOpenId(null), []);

  const value = useMemo(() => ({ brand, container, layer, insets, notify, dismiss }), [brand, container, layer, insets, notify, dismiss]);
  const viewport = <ToastPrimitive.Viewport className={styles.toastViewport} />;

  return (
    <div
      ref={setContainer}
      className={clsx(styles.root, spinFont.variable, insets && styles.embedded, brand.backgroundUrl && styles.withPicture)}
      style={
        {
          ...brandVariables(brand.colors),
          ...(insets && { '--spin-top': `${insets.top}px`, '--spin-bottom': `${insets.bottom}px` }),
          ...(brand.backgroundUrl && { '--spin-picture': `url("${brand.backgroundUrl.replace(/["\\\s]/g, encodeURIComponent)}")` }),
        } as CSSProperties
      }
    >
      {insets && <div ref={setLayer} className={styles.layer} />}
      <SpinContext.Provider value={value}>
        <ToastPrimitive.Provider>
          <div className={styles.main}>{children}</div>
          {showFooter && (
            <footer className={styles.footer}>
              <p>Powered by Gifsy</p>
            </footer>
          )}
          {notice && (
            <ToastPrimitive.Root
              key={notice.id}
              type={notice.problem ? 'foreground' : 'background'}
              open={openId === notice.id}
              // The timer of a message that was replaced still runs out; it may close only its own.
              onOpenChange={(open) => !open && setOpenId((id) => (id === notice.id ? null : id))}
              className={clsx(styles.toast, notice.problem && styles.toastProblem)}
            >
              <div className={styles.toastText}>
                <ToastPrimitive.Title className={styles.toastTitle}>{notice.title}</ToastPrimitive.Title>
                <ToastPrimitive.Description className={styles.toastDescription}>
                  {notice.description}
                </ToastPrimitive.Description>
              </div>
              <ToastPrimitive.Close className={styles.toastClose} aria-label="Close message">
                <X width={16} height={16} />
              </ToastPrimitive.Close>
            </ToastPrimitive.Root>
          )}
          {insets ? layer && createPortal(viewport, layer) : viewport}
        </ToastPrimitive.Provider>
      </SpinContext.Provider>
    </div>
  );
}

/** The client's logo, top left. Nothing is drawn when the campaign has no logo, or it cannot be loaded. */
export function SpinLogo() {
  const { brand } = useSpin();
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (!brand.logoUrl || brand.logoUrl === failedUrl) return null;
  return (
    <div className={styles.logo}>
      {/* eslint-disable-next-line @next/next/no-img-element -- address is set per campaign, any host */}
      <img src={brand.logoUrl} alt={brand.logoAlt ?? ''} onError={() => setFailedUrl(brand.logoUrl ?? null)} />
    </div>
  );
}
