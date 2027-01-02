/** Result of every spin rule: allowed (maybe with warnings the user must accept), or refused with ALL the reasons. */
export type RuleCheck<T extends object = object> = ({ ok: true; warnings: string[] } & T) | RuleRefusal;

export interface RuleRefusal {
  ok: false;
  reasons: string[];
}

export const refuse = (...reasons: string[]): RuleRefusal => ({ ok: false, reasons });

/** Whole number >= 0 that fits a Postgres INTEGER column. */
export const isCount = (n: number): boolean => Number.isInteger(n) && n >= 0 && n <= 2_147_483_647;
