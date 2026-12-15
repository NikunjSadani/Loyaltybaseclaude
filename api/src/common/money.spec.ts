import { formatAmountNumber, formatINR } from './money';

describe('formatAmountNumber — the amount without the ₹ sign (scratch `amountNumber` template variable)', () => {
  it('whole rupees ⇒ no decimals', () => {
    expect(formatAmountNumber(25000)).toBe('250');
    expect(formatAmountNumber(25000n)).toBe('250');
    expect(formatAmountNumber(0)).toBe('0');
  });
  it('not whole ⇒ exactly 2 decimals', () => {
    expect(formatAmountNumber(25050)).toBe('250.50');
    expect(formatAmountNumber(25001n)).toBe('250.01');
  });
  it('Indian digit grouping', () => {
    expect(formatAmountNumber(12500000)).toBe('1,25,000');
    expect(formatAmountNumber(125000)).toBe('1,250');
    expect(formatAmountNumber(1234567850n)).toBe('1,23,45,678.50');
  });
  it('never carries the ₹ sign; formatINR (totalAmount) is unchanged', () => {
    expect(formatAmountNumber(25000)).not.toContain('₹');
    expect(formatINR(25000)).toBe('₹250.00');
    expect(formatINR(12500000n)).toBe('₹1,25,000.00');
  });
});
