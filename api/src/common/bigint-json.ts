/**
 * Money is stored as BigInt paise, and JSON.stringify throws on a BigInt. This writes one as a plain JSON number
 * (paise « Number.MAX_SAFE_INTEGER, so lossless). Every process entrypoint that serialises money calls it before it
 * boots: main.ts, exports/worker.main.ts, sales-import/worker.main.ts.
 *
 * Keep this file free of imports: the workers load it before their heap decision (sales-import/ingest/worker-heap.ts).
 */
export function installBigIntJson(): void {
  (BigInt.prototype as unknown as { toJSON: () => number }).toJSON = function () {
    return Number(this);
  };
}
