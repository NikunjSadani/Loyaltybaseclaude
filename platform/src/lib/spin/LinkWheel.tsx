'use client';

/** The campaign link: sign in with mobile number and OTP, then the wheel. No Loyaltybase login. */
import { useState } from 'react';
import { createLinkApi } from './spin-api';
import { SpinFlow, type SpinDoor } from './SpinFlow';

export function LinkWheel({ code }: { code: string }) {
  const [door] = useState<SpinDoor>(() => {
    const api = createLinkApi(code);
    return { api, link: api, siblings: [] };
  });
  return <SpinFlow door={door} />;
}
