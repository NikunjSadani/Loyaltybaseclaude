// @vitest-environment node
import { formatClaimAddress, formatClosing, toTenDigits } from '../format';
import { IDLE_ROTATION, segmentAtPointer, targetRotation } from '../wheel-maths';

describe('wheel', () => {
  it('rests on a "Try Again" wedge, so it never suggests a win before a spin', () => {
    expect(segmentAtPointer(IDLE_ROTATION)).toBe('lose');
  });

  it('always stops in the middle of a wedge that matches, after at least five turns', () => {
    let rotation = IDLE_ROTATION;
    for (let i = 0; i < 200; i++) {
      const result = i % 3 === 0 ? 'win' : 'lose';
      const next = targetRotation(rotation, result);
      expect(segmentAtPointer(next)).toBe(result);
      expect(((next % 45) + 45) % 45).toBeCloseTo(22.5);
      expect(next - rotation).toBeGreaterThanOrEqual(1800);
      expect(next - rotation).toBeLessThan(2160);
      rotation = next;
    }
  });
});

describe('format', () => {
  it('writes the closing time in Indian time', () => {
    expect(formatClosing('2030-06-30T18:29:00Z')).toBe('30 June 2030, 11:59 PM IST');
    expect(formatClosing('2030-06-30T18:30:00Z')).toBe('1 July 2030, 12:00 AM IST');
    expect(formatClosing('not a date')).toBeNull();
    expect(formatClosing(null)).toBeNull();
  });

  it('leaves an empty second address line out', () => {
    const a = { addressLine1: '1 Test Street', addressLine2: ' ', city: 'Pune', state: 'Maharashtra', pincode: '411001' };
    expect(formatClaimAddress(a)).toBe('1 Test Street, Pune, Maharashtra - 411001');
  });

  it('accepts a mobile with or without +91, and nothing else', () => {
    expect(toTenDigits('+91 98765 43210')).toBe('9876543210');
    expect(toTenDigits('09876543210')).toBe('9876543210');
    expect(toTenDigits('98765-43210')).toBe('9876543210');
    expect(toTenDigits('987654321')).toBeNull();
    expect(toTenDigits('987654321012')).toBeNull();
  });
});
