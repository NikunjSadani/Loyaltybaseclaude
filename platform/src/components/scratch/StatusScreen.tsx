'use client';

/**
 * Terminal / problem states of the outlet link (design §7.2). Each has its own honest wording — never a fake
 * "received" like the old app.
 */
export type LinkProblem =
  | { kind: 'INVALID' }
  | { kind: 'REPLACED'; message?: string }
  | { kind: 'CLOSED'; message: string }
  | { kind: 'NO_LONGER_VALID'; message?: string }
  | { kind: 'NETWORK' };

const COPY: Record<LinkProblem['kind'], { icon: string; title: string; body: string }> = {
  INVALID: {
    icon: '🔗',
    title: 'This link is not valid',
    body: 'Please check that you opened the complete link from your message. If it still does not work, contact your sales representative.',
  },
  REPLACED: {
    icon: '🔄',
    title: 'This link has been replaced',
    body:
      'A newer link was sent to you. Please open the latest message we sent you and use that link. If you did not get a new message, contact your sales representative.',
  },
  CLOSED: {
    icon: '⏸️',
    title: 'This campaign is closed',
    // Owner: no summary here, but never imply the outlet lost what it already won.
    body: 'Rewards you already scratched will still be processed, and paid if the company approves them.',
  },
  NO_LONGER_VALID: {
    icon: '🚫',
    title: 'This link is no longer valid.',
    body: 'If you have a question about your scratch cards, contact your sales representative.',
  },
  NETWORK: {
    icon: '📶',
    title: "We couldn't load your scratch cards",
    body: "We couldn't reach the server. Check your internet connection and try again.",
  },
};

export function StatusScreen({ problem, onRetry, retrying }: { problem: LinkProblem; onRetry?: () => void; retrying?: boolean }) {
  const c = COPY[problem.kind];
  // The server's own wording (why it closed / that it was replaced) leads; CLOSED always says the campaign ended.
  const detail =
    problem.kind === 'CLOSED'
      ? problem.message || 'This campaign has ended.'
      : problem.kind === 'REPLACED'
        ? problem.message || null
        : problem.kind === 'NO_LONGER_VALID' && problem.message && problem.message.trim() !== c.title
          ? problem.message
          : null;
  return (
    <div className="mx-auto w-full max-w-md rounded-2xl bg-white/95 p-8 text-center shadow-2xl">
      <div className="mb-4 text-5xl" aria-hidden="true">
        {c.icon}
      </div>
      <h1 className="mb-3 text-2xl font-bold text-purple-900">{c.title}</h1>
      {detail && <p className="mb-2 font-semibold text-purple-800">{detail}</p>}
      <p className="text-sm text-gray-600">{c.body}</p>
      {problem.kind === 'NETWORK' && onRetry && (
        <button
          type="button"
          onClick={onRetry}
          disabled={retrying}
          className="mt-6 h-12 w-full rounded-lg bg-purple-700 font-semibold text-white disabled:opacity-60"
        >
          {retrying ? 'Retrying…' : 'Retry'}
        </button>
      )}
    </div>
  );
}
