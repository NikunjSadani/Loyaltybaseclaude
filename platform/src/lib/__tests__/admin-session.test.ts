/// <reference types="vitest/globals" />
/**
 * TDD — Admin session + scheme access control
 *
 * A: canManageSchemes() — role-based access
 * B: getAdminSession() — reads stored role
 * C: multi-tenant: CLIENT_ADMIN cannot manage schemes for any tenant
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  canManageSchemes,
  getAdminSession,
  adminRoleLabel,
  setDemoAdminRole,
  useAdminSession,
  isAdminDemoEnabled,
  LOADING_SESSION,
  type AdminRole,
} from '@/lib/admin-session';

describe('A — canManageSchemes()', () => {
  it('A1: GIFSY_ADMIN can manage schemes', () => {
    expect(canManageSchemes('GIFSY_ADMIN')).toBe(true);
  });

  it('A2: CLIENT_ADMIN cannot manage schemes', () => {
    expect(canManageSchemes('CLIENT_ADMIN')).toBe(false);
  });

  it('A3: MIS_USER cannot manage schemes', () => {
    expect(canManageSchemes('MIS_USER')).toBe(false);
  });

  it('A4: null (unauthenticated) cannot manage schemes', () => {
    expect(canManageSchemes(null)).toBe(false);
  });

  it('A5: unknown role cannot manage schemes', () => {
    expect(canManageSchemes('SOME_RANDOM_ROLE' as AdminRole)).toBe(false);
  });
});

describe('B — getAdminSession() demo switch (ONLY with NEXT_PUBLIC_DEMO_MODE=true in a non-production build)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'true');
    vi.stubEnv('NODE_ENV', 'test');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('B0: demo mode is on for this block', () => {
    expect(isAdminDemoEnabled()).toBe(true);
  });

  it('B1: defaults to the CLIENT_ADMIN demo persona when nothing stored (demo mode only)', () => {
    const session = getAdminSession();
    expect(session.role).toBe('CLIENT_ADMIN');
    expect(session.name).toBe('Rahul Agarwal');
    expect(session.loading).toBeUndefined();
  });

  it('B2: returns GIFSY_ADMIN when stored as such', () => {
    setDemoAdminRole('GIFSY_ADMIN');
    expect(getAdminSession().role).toBe('GIFSY_ADMIN');
  });

  it('B3: returns CLIENT_ADMIN when stored as such', () => {
    setDemoAdminRole('CLIENT_ADMIN');
    expect(getAdminSession().role).toBe('CLIENT_ADMIN');
  });

  it('B4: session includes canManageSchemes derived field', () => {
    setDemoAdminRole('GIFSY_ADMIN');
    expect(getAdminSession().canManageSchemes).toBe(true);

    setDemoAdminRole('CLIENT_ADMIN');
    expect(getAdminSession().canManageSchemes).toBe(false);
  });

  it('B5: the session carries NO clientId (it was a hard-coded guess — never a write target)', () => {
    for (const role of ['GIFSY_ADMIN', 'CLIENT_ADMIN', 'MIS_USER'] as const) {
      setDemoAdminRole(role);
      expect(getAdminSession()).not.toHaveProperty('clientId');
    }
  });
});

describe('D — getAdminSession() resolves the REAL logged-in user (no demo persona, #40)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  /** Mirror what login stores: USER_KEY = 'user' → { id, name, role, phone }. */
  function login(role: string, name: string) {
    localStorage.setItem('user', JSON.stringify({ id: 'u1', name, role, phone: '9000000001' }));
  }

  it('D1: a real CLIENT_ADMIN shows their real name + role — never the demo "Rahul Agarwal"', () => {
    login('CLIENT_ADMIN', 'Deoleo Client Admin');
    const s = getAdminSession();
    expect(s.role).toBe('CLIENT_ADMIN');
    expect(s.name).toBe('Deoleo Client Admin');
    expect(s.name).not.toBe('Rahul Agarwal');
  });

  it('D2: a real MIS_USER resolves to the real user + the "MIS User" label', () => {
    login('MIS_USER', 'Deoleo MIS User');
    const s = getAdminSession();
    expect(s.role).toBe('MIS_USER');
    expect(s.name).toBe('Deoleo MIS User');
    expect(adminRoleLabel(s.role)).toBe('MIS User');
  });

  it('D3: a real GIFSY_ADMIN keeps platform scope (canManageSchemes) — and no clientId guess', () => {
    login('GIFSY_ADMIN', 'Operator One');
    const s = getAdminSession();
    expect(s.role).toBe('GIFSY_ADMIN');
    expect(s.canManageSchemes).toBe(true);
    expect(s).not.toHaveProperty('clientId');
  });

  it.each([['Deoleo Client Admin'], ['Bajaj Client Admin']])(
    'D3b: a real CLIENT_ADMIN (%s) gets no hard-coded tenant (previously always "deoleo")',
    (name) => {
      login('CLIENT_ADMIN', name);
      const s = getAdminSession();
      expect(s.role).toBe('CLIENT_ADMIN');
      expect(s.name).toBe(name);
      expect(s).not.toHaveProperty('clientId');
      expect(JSON.stringify(s)).not.toContain('deoleo');
    },
  );

  it('D4: a stored non-admin role falls back safely (no crash, the neutral loading session — no name)', () => {
    login('WHOLESALER', 'Some Partner');
    const s = getAdminSession();
    expect(s).toBe(LOADING_SESSION);
    expect(s.name).toBe('');
  });

  it('D5: the real user takes precedence over a stale demo-switch key (even in demo mode)', () => {
    vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'true');
    try {
      setDemoAdminRole('GIFSY_ADMIN');
      login('CLIENT_ADMIN', 'Real Admin');
      const s = getAdminSession();
      expect(s.role).toBe('CLIENT_ADMIN');
      expect(s.name).toBe('Real Admin');
      expect(s.loading).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('E — no stored user, demo mode OFF (staging / production / plain dev): never a fabricated identity', () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('E1: returns the neutral loading session — no name, no user id, loading flag set', () => {
    const s = getAdminSession();
    expect(s).toBe(LOADING_SESSION);
    expect(s.name).toBe('');
    expect(s.userId).toBe('');
    expect(s.loading).toBe(true);
    expect(s.canManageSchemes).toBe(false);
    expect(JSON.stringify(s)).not.toContain('Rahul');
  });

  it('E2: a leftover demo-switch key is IGNORED when demo mode is off (no GIFSY persona from localStorage)', () => {
    localStorage.setItem('admin_role_demo', 'GIFSY_ADMIN');
    const s = getAdminSession();
    expect(s).toBe(LOADING_SESSION);
    expect(s.canManageSchemes).toBe(false);
  });

  it('E3: NEXT_PUBLIC_DEMO_MODE=true is ignored in a production build', () => {
    vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'true');
    vi.stubEnv('NODE_ENV', 'production');
    expect(isAdminDemoEnabled()).toBe(false);
    expect(getAdminSession()).toBe(LOADING_SESSION);
  });

  it('E4: any value other than "true" does not enable demo mode', () => {
    vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', '1');
    expect(isAdminDemoEnabled()).toBe(false);
  });
});

describe('F — useAdminSession()', () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('F1: a component mounting with a stored user gets the REAL session on its FIRST render (no placeholder pass)', () => {
    localStorage.setItem('user', JSON.stringify({ id: 'u7', name: 'Bajaj Admin', role: 'GIFSY_ADMIN', phone: '9' }));
    const seen: string[] = [];
    renderHook(() => {
      const s = useAdminSession();
      seen.push(`${s.role}:${s.name}`);
      return s;
    });
    expect(seen[0]).toBe('GIFSY_ADMIN:Bajaj Admin');
    expect(seen).not.toContain('CLIENT_ADMIN:');
  });

  it('F2: no stored user → loading session; storing the user + admin-session-change → the real user', () => {
    const { result } = renderHook(() => useAdminSession());
    expect(result.current).toBe(LOADING_SESSION);
    act(() => {
      localStorage.setItem('user', JSON.stringify({ id: 'u8', name: 'Real MIS', role: 'MIS_USER', phone: '9' }));
      window.dispatchEvent(new Event('admin-session-change'));
    });
    expect(result.current.name).toBe('Real MIS');
    expect(result.current.role).toBe('MIS_USER');
    expect(result.current.userId).toBe('u8');
    expect(result.current.loading).toBeUndefined();
  });

  it('F3: the snapshot is stable while nothing changes (no render loop)', () => {
    localStorage.setItem('user', JSON.stringify({ id: 'u1', name: 'A', role: 'CLIENT_ADMIN', phone: '9' }));
    let renders = 0;
    const { result, rerender } = renderHook(() => { renders += 1; return useAdminSession(); });
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
    expect(renders).toBe(2);
  });

  it('F4: demo mode on → the hook serves the demo session and follows setDemoAdminRole', () => {
    vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'true');
    const { result } = renderHook(() => useAdminSession());
    expect(result.current.name).toBe('Rahul Agarwal');
    act(() => setDemoAdminRole('GIFSY_ADMIN'));
    expect(result.current.role).toBe('GIFSY_ADMIN');
    expect(result.current.canManageSchemes).toBe(true);
  });
});

describe('C — multi-tenant: CLIENT_ADMIN is tenant-scoped', () => {
  it('C1: CLIENT_ADMIN for tenant A cannot manage schemes even for their own tenant', () => {
    expect(canManageSchemes('CLIENT_ADMIN')).toBe(false);
  });

  it('C2: GIFSY_ADMIN can manage schemes for any tenant (platform-wide)', () => {
    expect(canManageSchemes('GIFSY_ADMIN')).toBe(true);
  });
});
