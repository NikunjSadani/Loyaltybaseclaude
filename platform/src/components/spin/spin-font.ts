import { Poppins } from 'next/font/google';

/** The original wheel's typeface. Exposed as a CSS variable that only the wheel's stylesheet uses. */
export const spinFont = Poppins({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-spin',
  display: 'swap',
});
