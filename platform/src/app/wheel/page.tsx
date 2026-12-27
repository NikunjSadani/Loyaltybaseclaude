/** /wheel — the portal root redirects to Home, so the menu highlight is right on every sub-page (as /scratch does). */
import { redirect } from 'next/navigation';
import { WHEEL_HOME_PATH } from './wheel-paths';

export default function WheelRootRedirectPage() {
  redirect(WHEEL_HOME_PATH);
}
