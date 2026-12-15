import { parseCampaignSettings, switchOnSettingsGaps, switchOnSettingsWarnings } from './campaign-settings';

const wa = (vars: string[]) => ({ templateName: 'scratch_tpl_1', bodyVars: vars });
const full = {
  gradient: { from: '#FF0000', to: '#00ff00' },
  productLabel: 'Pladis biscuits',
  termsUrl: 'https://pladisindia.gifsy.in/terms',
  payoutPromiseText: 'Paid to your UPI within 7 working days of approval.',
  otp: { msg91TemplateId: 'abc123def456' },
  whatsapp: {
    link: wa(['outletName', 'link']),
    linkResend: wa(['link']),
    amountRevealed: wa(['totalAmount']),
    approved: wa(['totalAmount']),
    credited: wa(['totalAmount']),
  },
  sms: { link: { dltTemplateId: '6650a1b2c3', registeredUrlPrefix: 'https://pladisindia.gifsy.in/sc/', vars: { var1: 'link' } } },
};
const PREFIX = 'https://pladisindia.gifsy.in/sc/';

describe('parseCampaignSettings — strict shape (D20, D23, M2b)', () => {
  it('accepts a full valid settings object and an empty one', () => {
    expect(parseCampaignSettings(full).errors).toEqual([]);
    expect(parseCampaignSettings({}).errors).toEqual([]);
  });
  it('refuses a non-object and unknown keys (incl. languageCode — M2)', () => {
    expect(parseCampaignSettings([]).errors.join(' ')).toMatch(/object/);
    expect(parseCampaignSettings({ languageCode: 'hi' }).errors.join(' ')).toMatch(/languageCode/);
    expect(parseCampaignSettings({ whatsapp: { link: { ...wa(['link']), buttonUrl: 'x' } } }).errors.join(' ')).toMatch(/buttonUrl/);
  });
  it('gradient colours must be #RRGGBB', () => {
    expect(parseCampaignSettings({ gradient: { from: 'red', to: '#000000' } }).errors.join(' ')).toMatch(/colour/i);
  });
  it('termsUrl must be https', () => {
    expect(parseCampaignSettings({ termsUrl: 'http://x.com' }).errors.join(' ')).toMatch(/https/);
  });
  it('link templates must carry the link token; others must not (M2b)', () => {
    expect(parseCampaignSettings({ whatsapp: { link: wa(['outletName']) } }).errors.join(' ')).toMatch(/must include the link/i);
    expect(parseCampaignSettings({ whatsapp: { approved: wa(['link']) } }).errors.join(' ')).toMatch(/cannot carry the link/i);
  });
  it('link / link-resend templates (WhatsApp + SMS) refuse the totalAmount variable — the value is secret until revealed (D1′)', () => {
    const e1 = parseCampaignSettings({ whatsapp: { link: wa(['link', 'totalAmount']) } });
    expect(e1.errors.join(' ')).toMatch(/link message cannot carry the amount/i);
    expect(e1.settings.whatsapp?.link).toBeUndefined();
    const e2 = parseCampaignSettings({ whatsapp: { linkResend: wa(['totalAmount', 'link']) } });
    expect(e2.errors.join(' ')).toMatch(/link-resend message cannot carry the amount/i);
    expect(e2.settings.whatsapp?.linkResend).toBeUndefined();
    const e3 = parseCampaignSettings({ sms: { link: { ...full.sms.link, vars: { var1: 'link', var2: 'totalAmount' } } } });
    expect(e3.errors.join(' ')).toMatch(/SMS link template cannot carry the amount/i);
    expect(e3.settings.sms).toBeUndefined();
    // the other kinds keep it
    expect(parseCampaignSettings({ whatsapp: { amountRevealed: wa(['totalAmount']), approved: wa(['totalAmount']) } }).errors).toEqual([]);
  });
  it('amountNumber (amount without ₹): accepted wherever totalAmount is, refused in every link template like totalAmount (D1′)', () => {
    const ok = parseCampaignSettings({
      whatsapp: { amountRevealed: wa(['amountNumber']), approved: wa(['ref', 'amountNumber']), credited: wa(['amountNumber', 'ref']) },
    });
    expect(ok.errors).toEqual([]);
    expect(ok.settings.whatsapp?.credited).toEqual({ templateName: 'scratch_tpl_1', bodyVars: ['amountNumber', 'ref'] });
    const e1 = parseCampaignSettings({ whatsapp: { link: wa(['link', 'amountNumber']) } });
    expect(e1.errors.join(' ')).toMatch(/link message cannot carry the amount \(totalAmount \/ amountNumber\)/i);
    expect(e1.settings.whatsapp?.link).toBeUndefined();
    const e2 = parseCampaignSettings({ whatsapp: { linkResend: wa(['amountNumber', 'link']) } });
    expect(e2.errors.join(' ')).toMatch(/link-resend message cannot carry the amount/i);
    expect(e2.settings.whatsapp?.linkResend).toBeUndefined();
    const e3 = parseCampaignSettings({ sms: { link: { ...full.sms.link, vars: { var1: 'link', var2: 'amountNumber' } } } });
    expect(e3.errors.join(' ')).toMatch(/SMS link template cannot carry the amount/i);
    expect(e3.settings.sms).toBeUndefined();
  });
  it('unknown template tokens are refused', () => {
    expect(parseCampaignSettings({ whatsapp: { link: wa(['link', 'upiId']) } }).errors.join(' ')).toMatch(/upiId/);
  });
  it('SMS link: vars must include link, prefix must be https and end in /sc/', () => {
    const e1 = parseCampaignSettings({ sms: { link: { ...full.sms.link, vars: { var1: 'outletName' } } } }).errors.join(' ');
    expect(e1).toMatch(/must include the link/i);
    const e2 = parseCampaignSettings({ sms: { link: { ...full.sms.link, registeredUrlPrefix: 'http://x.gifsy.in/r/' } } }).errors.join(' ');
    expect(e2).toMatch(/\/sc\//);
  });
  it('trims strings and returns the cleaned object', () => {
    const r = parseCampaignSettings({ productLabel: '  Biscuits  ', otp: { msg91TemplateId: ' t1 ' } });
    expect(r.settings).toEqual({ productLabel: 'Biscuits', otp: { msg91TemplateId: 't1' } });
  });
});

describe('switchOnSettingsGaps — switch-on refuses, listing everything missing (§5.1)', () => {
  it('a full set with a matching prefix has no gaps', () => {
    expect(switchOnSettingsGaps(full, PREFIX)).toEqual([]);
  });
  it('lists every missing required item from an empty settings object (incl. the OTP template)', () => {
    const gaps = switchOnSettingsGaps({}, PREFIX).join(' | ');
    for (const re of [/OTP template/, /link message/i, /link-resend/i, /amount-revealed/i, /SMS link template/i, /gradient/i, /product label/i, /terms/i, /payout promise/i]) {
      expect(gaps).toMatch(re);
    }
  });
  it('refuses when the link prefix differs from the DLT-registered prefix (§8.1)', () => {
    const gaps = switchOnSettingsGaps(full, 'https://uat-pladisindia.gifsy.in/sc/').join(' ');
    expect(gaps).toMatch(/uat-pladisindia/);
    expect(gaps).toMatch(/registered/i);
  });
  it('prefix comparison ignores letter case', () => {
    expect(switchOnSettingsGaps(full, PREFIX.toUpperCase())).toEqual([]);
  });
});

describe('switchOnSettingsWarnings — Phase 1b templates are warned about, not required', () => {
  it('warns (loudly) when approved / credited templates are missing', () => {
    const w = switchOnSettingsWarnings({ whatsapp: {} }).join(' ');
    expect(w).toMatch(/approved/i);
    expect(w).toMatch(/credited/i);
    expect(switchOnSettingsWarnings(full)).toEqual([]);
  });
});
