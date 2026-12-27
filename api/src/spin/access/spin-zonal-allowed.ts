/**
 * The ONLY wheel handlers a zonal admin (ZONAL_ADMIN) may call: "<file relative to src/spin>#<Class>.<method>". Read by the
 * two access pins (spin-roles.pin.spec.ts, scratch-only.allow-list.spec.ts); it grants nothing by itself. Adding an entry
 * opens client data to a new role: follow the steps on @SpinZonalRead.
 */
export const SPIN_ZONAL_ALLOWED: readonly string[] = [
  'results/spin-results.controller.ts#SpinResultsController.campaigns',
  'results/spin-results.controller.ts#SpinResultsController.outlet',
  'results/spin-results.controller.ts#SpinResultsController.outlets',
  'results/spin-results.controller.ts#SpinResultsController.summary',
  'results/spin-results.controller.ts#SpinResultsController.winners',
];
