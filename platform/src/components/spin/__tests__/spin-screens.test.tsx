import type { ReactElement } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  AuthorizationScreen,
  ClaimScreen,
  GOLD_TIER_PALETTE,
  LoginScreen,
  PrizeSelectionScreen,
  SpinHubScreen,
  SpinRoot,
  SpinScreenError,
  ThankYouScreen,
  useSpin,
  type ClaimPrefill,
  type SpinHubScreenProps,
  type SpinOutcome,
} from '..';
import { playSpinSound } from '../sounds';
import { segmentAtPointer } from '../wheel-maths';

const wheelStart = vi.hoisted(() => vi.fn());

vi.mock('next/font/google', () => ({ Poppins: () => ({ variable: 'font-spin' }) }));
vi.mock('../sounds', () => ({ playSpinSound: vi.fn() }));
// The wheel's own turn is replaced so that a test can hold it and read where it was sent.
vi.mock('framer-motion', async (original) => {
  const { useState } = await import('react');
  return {
    ...(await original<typeof import('framer-motion')>()),
    useAnimation: () =>
      useState(() => ({ start: wheelStart, stop: vi.fn(), set: vi.fn(), subscribe: () => () => undefined, mount: () => () => undefined }))[0],
  };
});

const tier = { name: 'Gold', palette: GOLD_TIER_PALETTE };
const inRoot = (ui: ReactElement) => render(<SpinRoot brand={{}}>{ui}</SpinRoot>);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// jsdom has no ResizeObserver; the checkbox needs one.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal('ResizeObserver', ResizeObserverStub);
afterAll(() => vi.unstubAllGlobals());

beforeEach(() => {
  wheelStart.mockReset().mockResolvedValue(undefined);
  vi.mocked(playSpinSound).mockClear();
});

describe('SpinHubScreen', () => {
  const setup = (over: Partial<SpinHubScreenProps> = {}) => {
    const props: SpinHubScreenProps = {
      participantName: 'Test Outlet',
      tier,
      spinsTotal: 3,
      initialSpinsRemaining: 3,
      initialHistory: [],
      onSpin: vi.fn(async (): Promise<SpinOutcome> => ({ result: 'lose', spinsRemaining: 2 })),
      onClaimReady: vi.fn(),
      onFinishedWithoutWin: vi.fn(),
      onExit: vi.fn(),
      ...over,
    };
    return { props, ...inRoot(<SpinHubScreen {...props} />) };
  };
  const spinButton = () => screen.getByRole('button', { name: /spin now/i });

  it('sends one spin for two taps in the same instant', async () => {
    const reply = deferred<SpinOutcome>();
    const { props } = setup({ onSpin: vi.fn(() => reply.promise) });
    const button = spinButton();
    act(() => {
      button.click();
      button.click();
    });
    expect(props.onSpin).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /spinning/i })).toBeDisabled();
    await act(async () => reply.resolve({ result: 'lose', spinsRemaining: 2 }));
    await screen.findByRole('dialog');
    expect(props.onSpin).toHaveBeenCalledTimes(1);
  });

  it.each(['win', 'lose'] as const)('turns the wheel to the answer: %s', async (result) => {
    setup({ onSpin: vi.fn(async () => ({ result, spinsRemaining: 2 })) });
    fireEvent.click(spinButton());
    await screen.findByRole('dialog');
    const [move] = wheelStart.mock.calls[0];
    expect(segmentAtPointer(move.rotate)).toBe(result);
    expect(move.transition).toEqual({ duration: 4, ease: [0.15, 0.6, 0.2, 1] });
    expect(playSpinSound).toHaveBeenCalledWith(result);
  });

  it('shows nothing of the result until the wheel has stopped', async () => {
    const turning = deferred<void>();
    wheelStart.mockReturnValue(turning.promise);
    setup({ onSpin: vi.fn(async () => ({ result: 'win' as const, spinsRemaining: 2 })) });
    fireEvent.click(spinButton());
    await waitFor(() => expect(wheelStart).toHaveBeenCalled());
    expect(screen.getByTestId('spins-count')).toHaveTextContent('3/3');
    expect(screen.queryByText('🎉 Won!')).toBeNull();
    expect(playSpinSound).not.toHaveBeenCalled();
    await act(async () => turning.resolve());
    expect(screen.getByTestId('spins-count')).toHaveTextContent('2/3');
    expect(screen.getByText('🎉 Won!')).toBeInTheDocument();
  });

  it('a failed spin shows no result, and the retry sends the same key', async () => {
    const onSpin = vi
      .fn<SpinHubScreenProps['onSpin']>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue({ result: 'lose', spinsRemaining: 2 });
    setup({ onSpin });
    fireEvent.click(spinButton());
    expect(await screen.findByText('Unable to spin')).toBeInTheDocument();
    expect(screen.queryByText(/failed to fetch/i)).toBeNull();
    expect(wheelStart).not.toHaveBeenCalled();
    expect(playSpinSound).not.toHaveBeenCalled();
    expect(screen.getByTestId('spins-count')).toHaveTextContent('3/3');
    expect(screen.queryByText('Spin History')).toBeNull();

    fireEvent.click(spinButton());
    const popup = await screen.findByRole('dialog');
    expect(onSpin.mock.calls[1][0].requestKey).toBe(onSpin.mock.calls[0][0].requestKey);

    fireEvent.click(within(popup).getByRole('button', { name: 'Try Again' }));
    fireEvent.click(spinButton());
    await waitFor(() => expect(onSpin).toHaveBeenCalledTimes(3));
    expect(onSpin.mock.calls[2][0].requestKey).not.toBe(onSpin.mock.calls[0][0].requestKey);
  });

  it('treats an unreadable answer as a failure, not as a loss', async () => {
    setup({ onSpin: vi.fn(async () => undefined as unknown as SpinOutcome) });
    fireEvent.click(spinButton());
    expect(await screen.findByText('Unable to spin')).toBeInTheDocument();
    expect(wheelStart).not.toHaveBeenCalled();
  });

  it('fades a closed popup out with its words unchanged, then removes it', async () => {
    setup();
    fireEvent.click(spinButton());
    const popup = await screen.findByRole('dialog');
    const words = popup.textContent;
    fireEvent.click(within(popup).getByRole('button', { name: 'Try Again' }));
    // Still drawn, but gone for the keyboard and screen readers.
    expect(popup).toBeInTheDocument();
    expect(popup.textContent).toBe(words);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(spinButton()).toHaveFocus();
    await waitFor(() => expect(Number(popup.style.opacity)).toBeLessThan(1));
    await waitFor(() => expect(popup).not.toBeInTheDocument());
  });

  it('a popup closed in the instant it opens never stays behind', async () => {
    setup({ initialSpinsRemaining: 40, spinsTotal: 40, onSpin: vi.fn().mockRejectedValue(new SpinScreenError('not-active')) });
    for (let i = 0; i < 12; i += 1) {
      fireEvent.click(spinButton());
      const popup = await screen.findByRole('dialog');
      fireEvent.keyDown(popup, { key: 'Escape' });
      await waitFor(() => expect(popup).not.toBeInTheDocument(), { timeout: 900 });
    }
  });

  it('starts with the results of an earlier visit, and lists a repeated spin once', async () => {
    setup({
      initialSpinsRemaining: 1,
      initialHistory: [{ spinNumber: 1, result: 'win' }, { spinNumber: 2, result: 'lose' }],
      onSpin: vi.fn(async () => ({ result: 'lose' as const, spinsRemaining: 1, spinNumber: 2 })),
    });
    const lines = () => screen.getAllByRole('listitem').map((li) => li.textContent);
    expect(lines()).toEqual(['#1🎉 Won!', '#2Try Again']);
    fireEvent.click(spinButton());
    await screen.findByRole('dialog');
    expect(lines()).toEqual(['#1🎉 Won!', '#2Try Again']);
  });

  it.each([
    [2, 'Complete your remaining 2 spins to claim it.'],
    [1, 'Complete your remaining 1 spin to claim it.'],
  ])('keeps the wording after a win with %i spins left word for word', async (spinsRemaining, line) => {
    const { props } = setup({ onSpin: vi.fn(async () => ({ result: 'win' as const, spinsRemaining })) });
    fireEvent.click(spinButton());
    const popup = await screen.findByRole('dialog', { name: '🎉 Congratulations!' });
    // The whole popup, so that an added hint about the remaining spins fails this test.
    expect(popup.textContent).toBe(`🎉 Congratulations!You won a prize!${line}Continue Spinning`);
    expect(within(popup).getByRole('button', { name: 'Continue Spinning' })).toHaveFocus();
    expect(props.onClaimReady).not.toHaveBeenCalled();
  });

  it('keeps the wording after a loss, and gives the focus back to the spin button', async () => {
    setup();
    fireEvent.click(spinButton());
    const popup = await screen.findByRole('dialog');
    expect(popup.textContent).toBe('Better Luck Next Time!You still have 2 spins remaining.Try Again');
    fireEvent.keyDown(popup, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(spinButton()).toHaveFocus());
  });

  it('after the last spin: a win or an earlier win goes to the gifts, no win goes to the end page', async () => {
    const last = { spinsTotal: 1, initialSpinsRemaining: 1 };
    const win = setup({ ...last, onSpin: vi.fn(async () => ({ result: 'win' as const, spinsRemaining: 0 })) });
    fireEvent.click(spinButton());
    await waitFor(() => expect(win.props.onClaimReady).toHaveBeenCalledTimes(1));
    win.unmount();

    const lost = vi.fn(async () => ({ result: 'lose' as const, spinsRemaining: 0 }));
    const earlier = setup({ ...last, onSpin: lost, initialHistory: [{ spinNumber: 1, result: 'win' }] });
    fireEvent.click(spinButton());
    await waitFor(() => expect(earlier.props.onClaimReady).toHaveBeenCalledTimes(1));
    expect(earlier.props.onFinishedWithoutWin).not.toHaveBeenCalled();
    earlier.unmount();

    const none = setup({ ...last, onSpin: lost });
    fireEvent.click(spinButton());
    await waitFor(() => expect(none.props.onFinishedWithoutWin).toHaveBeenCalledTimes(1));
    expect(none.props.onClaimReady).not.toHaveBeenCalled();
  });

  it('lets a winner try again when the gifts could not be loaded', async () => {
    const onClaimReady = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);
    setup({ initialSpinsRemaining: 1, onClaimReady, onSpin: vi.fn(async () => ({ result: 'win' as const, spinsRemaining: 0 })) });
    fireEvent.click(spinButton());
    expect(await screen.findByText("Couldn't load prizes")).toBeInTheDocument();
    fireEvent.click(spinButton());
    await waitFor(() => expect(onClaimReady).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('No Spins Left')).toBeNull();
  });

  it('shows "No Spins Left" without asking for a spin', async () => {
    const { props } = setup({ initialSpinsRemaining: 0 });
    fireEvent.click(spinButton());
    const popup = await screen.findByRole('dialog', { name: 'No Spins Left' });
    expect(props.onSpin).not.toHaveBeenCalled();
    fireEvent.click(within(popup).getByRole('button', { name: 'Exit' }));
    expect(props.onExit).toHaveBeenCalledTimes(1);
  });

  it('shows "Event Not Active" when the parent says so', async () => {
    setup({ onSpin: vi.fn().mockRejectedValue(new SpinScreenError('not-active')) });
    fireEvent.click(spinButton());
    expect(await screen.findByRole('dialog', { name: 'Event Not Active' })).toBeInTheDocument();
    expect(wheelStart).not.toHaveBeenCalled();
  });

  it('hides the cases card without a value, and shows it for 0', () => {
    const none = setup({ casesPurchased: null });
    expect(screen.queryByText('Cases Purchased')).toBeNull();
    expect(screen.queryByText('Eligible')).toBeNull();
    none.unmount();
    setup({ casesPurchased: 0 });
    expect(screen.getByText('Cases Purchased').nextSibling).toHaveTextContent('0');
    expect(screen.getByText('Eligible')).toBeInTheDocument();
  });

  it('shows the closing time in Indian time', () => {
    setup({ closesAt: '2030-01-31T12:30:00.000Z' });
    expect(screen.getByText('Closes on 31 January 2030, 6:00 PM IST')).toBeInTheDocument();
  });
});

describe('SpinHubScreen: the result always comes', () => {
  const TURN = 4000;
  let visible = 'visible';
  const setup = (answer: SpinOutcome) => {
    const props = {
      participantName: 'Test Outlet', tier, spinsTotal: 3, initialSpinsRemaining: 3, initialHistory: [],
      onSpin: vi.fn(async () => answer), onClaimReady: vi.fn(), onFinishedWithoutWin: vi.fn(), onExit: vi.fn(), onResultShown: vi.fn(),
    };
    inRoot(<SpinHubScreen {...props} />);
    return props;
  };
  const LOSS: SpinOutcome = { result: 'lose', spinsRemaining: 2 };
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const tap = () => act(async () => screen.getByRole('button', { name: /spin now/i }).click());
  const show = (state: 'visible' | 'hidden') =>
    act(async () => {
      visible = state;
      document.dispatchEvent(new Event('visibilitychange'));
    });

  beforeEach(() => {
    vi.useFakeTimers();
    visible = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visible as DocumentVisibilityState);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('when the end of the turn is never reported: shortly after its normal end, once', async () => {
    wheelStart.mockReturnValue(new Promise(() => undefined));
    const props = setup(LOSS);
    await tap();
    await pass(TURN - 100);
    expect(screen.getByTestId('spins-count')).toHaveTextContent('3/3');
    expect(playSpinSound).not.toHaveBeenCalled();
    await pass(1600);
    expect(screen.getByRole('dialog')).toHaveTextContent('Better Luck Next Time!');
    expect(screen.getByTestId('spins-count')).toHaveTextContent('2/3');
    expect(playSpinSound).toHaveBeenCalledTimes(1);
    expect(props.onResultShown).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('stopped'))],
    ['throws', () => { throw new Error('not mounted'); }],
  ])('when the turn %s', async (_, start) => {
    wheelStart.mockImplementation(start);
    setup(LOSS);
    await tap();
    await pass(TURN + 1500);
    expect(screen.getByRole('dialog')).toHaveTextContent('Better Luck Next Time!');
  });

  it('when both the turn and the timer end: one popup, one sound, and it stays closed', async () => {
    wheelStart.mockImplementation(() => new Promise<void>((resolve) => setTimeout(resolve, TURN)));
    const props = setup(LOSS);
    await tap();
    await pass(TURN + 499);
    expect(screen.queryByRole('dialog')).toBeNull();
    await pass(1);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Try Again' }));
    await pass(5000);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(playSpinSound).toHaveBeenCalledTimes(1);
    expect(props.onResultShown).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  it('when the tab was hidden during the turn and its timers stood still: on coming back', async () => {
    wheelStart.mockReturnValue(new Promise(() => undefined));
    setup(LOSS);
    await tap();
    await pass(1000);
    await show('hidden');
    await show('visible');
    // Back before the end: the wheel goes on turning.
    expect(screen.getByTestId('spins-count')).toHaveTextContent('3/3');
    await show('hidden');
    vi.setSystemTime(Date.now() + 60_000);
    await show('visible');
    expect(screen.getByTestId('spins-count')).toHaveTextContent('2/3');
    vi.setSystemTime(Date.now() + 60_000);
    await show('visible');
    expect(screen.getByRole('dialog')).toHaveTextContent('Better Luck Next Time!');
  });

  it('when the browser never answers whether the sound plays', async () => {
    const { playSpinSound: real } = await vi.importActual<typeof import('../sounds')>('../sounds');
    const play = vi.fn(() => new Promise(() => undefined));
    vi.stubGlobal('Audio', class { play = play; });
    vi.mocked(playSpinSound).mockImplementation(real);
    setup(LOSS);
    await tap();
    await pass(500);
    expect(play).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog')).toHaveTextContent('Better Luck Next Time!');
    vi.mocked(playSpinSound).mockReset();
  });
});

describe('ClaimScreen', () => {
  const prefill: ClaimPrefill = {
    fullName: 'Test Owner',
    phone: '+91 98765 43210',
    pan: 'abcde1234f',
    addressLine1: '1 Test Street',
    city: 'Pune',
    state: 'MAHARASHTRA',
    pincode: '411001',
  };
  const photo = () => new File(['x'], 'pan.png', { type: 'image/png' });
  const submit = () => fireEvent.click(screen.getByRole('button', { name: /submit details/i }));

  it('starts with the given values and sends them with the photo', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    inRoot(<ClaimScreen prefill={prefill} onSubmit={onSubmit} />);
    expect(screen.getByLabelText('PAN Number *')).toHaveValue('ABCDE1234F');
    expect(screen.getByLabelText('Phone Number *')).toHaveValue('9876543210');
    expect(screen.getByRole('combobox', { name: 'State *' })).toHaveTextContent('Maharashtra');
    expect(screen.queryByText(/you agree/i)).toBeNull();

    const file = photo();
    await userEvent.upload(screen.getByLabelText('Upload PAN Card *'), file);
    submit();
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        fullName: 'Test Owner',
        phone: '9876543210',
        pan: 'ABCDE1234F',
        panPhoto: file,
        addressLine1: '1 Test Street',
        addressLine2: '',
        city: 'Pune',
        state: 'Maharashtra',
        pincode: '411001',
      }),
    );
  });

  it('leaves out everything about PAN when it is not asked for', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    inRoot(<ClaimScreen prefill={prefill} askForPan={false} onSubmit={onSubmit} />);
    expect(document.body.textContent).not.toMatch(/PAN/);
    submit();
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ pan: null, panPhoto: null });
  });

  it('refuses a missing photo and a wrong PAN with a message, without opening the keyboard', async () => {
    const onSubmit = vi.fn();
    inRoot(<ClaimScreen prefill={prefill} onSubmit={onSubmit} />);
    submit();
    expect(await screen.findByText('PAN card image required')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('PAN Number *'), { target: { value: 'ABC' } });
    submit();
    expect(await screen.findByText('Invalid PAN number')).toBeInTheDocument();
    expect(screen.getByLabelText('PAN Number *')).not.toHaveFocus();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('sends once for two taps, and keeps the form after a failure', async () => {
    const reply = deferred<void>();
    const onSubmit = vi.fn(() => reply.promise);
    inRoot(<ClaimScreen prefill={prefill} askForPan={false} onSubmit={onSubmit} />);
    const button = screen.getByRole('button', { name: /submit details/i });
    act(() => {
      button.click();
      button.click();
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    await act(async () => reply.reject(new Error('ECONNRESET')));
    expect(await screen.findByText('Failed to submit')).toBeInTheDocument();
    expect(screen.queryByText(/ECONNRESET/)).toBeNull();
    expect(screen.getByLabelText('Full Name *')).toHaveValue('Test Owner');
  });
});

describe('ClaimScreen photo type', () => {
  const choose = (file: File) => {
    inRoot(<ClaimScreen onSubmit={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Upload PAN Card *'), { target: { files: [file] } });
  };

  it.each([
    ['notes.txt', 'text/plain'],
    ['pan.pdf', 'application/pdf'],
    ['pan.gif', 'image/gif'],
    ['pan', ''],
  ])('refuses %s when it is chosen', async (name, type) => {
    choose(new File(['x'], name, { type }));
    expect(await screen.findByText('Photo not accepted')).toBeInTheDocument();
    expect(screen.queryByText(/Photo chosen/)).toBeNull();
  });

  it.each([
    ['pan.jpg', 'image/jpeg'],
    ['pan.webp', 'image/webp'],
    ['IMG_1.HEIC', 'image/heic'],
    ['IMG_1.HEIC', ''],
    ['IMG_1.heif', 'application/octet-stream'],
  ])('takes %s (%s)', async (name, type) => {
    choose(new File(['x'], name, { type }));
    expect(await screen.findByText(`Photo chosen: ${name}`)).toBeInTheDocument();
    expect(screen.queryByText('Photo not accepted')).toBeNull();
  });
});

describe('messages', () => {
  it('each one has its own full time, whatever was shown before it', () => {
    vi.useFakeTimers();
    try {
      const Say = () => {
        const { notify } = useSpin();
        return ['First', 'Second'].map((title) => (
          <button key={title} type="button" onClick={() => notify({ title, description: 'words' })}>
            say {title}
          </button>
        ));
      };
      inRoot(<Say />);
      const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
      fireEvent.click(screen.getByText('say First'));
      pass(3000);
      fireEvent.click(screen.getByText('say Second'));
      pass(4500);
      expect(screen.getByText('Second')).toBeInTheDocument();
      expect(screen.queryByText('First')).toBeNull();
      pass(1000);
      expect(screen.queryByText('Second')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PrizeSelectionScreen', () => {
  const gifts = [
    { id: 'a', name: 'Kettle', imageUrl: '/spin-images/a.png' },
    { id: 'b', name: 'Watch', imageUrl: '⌚' },
  ];

  it('claims the chosen gift once', async () => {
    const reply = deferred<void>();
    const onClaim = vi.fn(() => reply.promise);
    inRoot(<PrizeSelectionScreen tier={tier} gifts={gifts} onRetryLoad={vi.fn()} onClaim={onClaim} />);
    const claim = screen.getByRole('button', { name: 'Claim Your Prize' });
    expect(claim).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Select prize Watch' }), { key: 'Enter' });
    act(() => {
      claim.click();
      claim.click();
    });
    expect(onClaim).toHaveBeenCalledTimes(1);
    expect(onClaim).toHaveBeenCalledWith('b');
    await act(async () => reply.reject(new SpinScreenError('other', 'That prize has just gone.')));
    expect(await screen.findByText('That prize has just gone.')).toBeInTheDocument();
  });

  it('starts with the gift chosen earlier marked, ready to go on', async () => {
    const onClaim = vi.fn().mockResolvedValue(undefined);
    inRoot(<PrizeSelectionScreen tier={tier} gifts={gifts} initialGiftId="b" onRetryLoad={vi.fn()} onClaim={onClaim} />);
    expect(screen.getByRole('button', { name: 'Select prize Watch' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Go to prize 2' })).toHaveAttribute('aria-current', 'true');
    await act(async () => screen.getByRole('button', { name: 'Claim Your Prize' }).click());
    expect(onClaim).toHaveBeenCalledWith('b');
  });

  it('offers a retry when there are no gifts', async () => {
    const onRetryLoad = vi.fn().mockResolvedValue([]);
    inRoot(<PrizeSelectionScreen tier={tier} gifts={[]} onRetryLoad={onRetryLoad} onClaim={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Claim Your Prize' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Still no prizes')).toBeInTheDocument();
  });
});

describe('ThankYouScreen', () => {
  it('never promises a prize to an outlet that did not win', () => {
    inRoot(
      <ThankYouScreen won={false} participantName="Test" delivery={{ name: 'x', phone: 'x', address: 'x' }} onExit={vi.fn()} />,
    );
    expect(screen.getByText('Thank You for Playing!')).toBeInTheDocument();
    expect(screen.queryByText(/will be delivered/)).toBeNull();
    expect(screen.queryByText('Delivery Details')).toBeNull();
  });
});

describe('AuthorizationScreen', () => {
  it('shows each step for its original time, then goes on once', async () => {
    vi.useFakeTimers();
    const onContinue = vi.fn();
    inRoot(<AuthorizationScreen status="authorized" participantName="Test" onContinue={onContinue} />);
    expect(screen.getByText('Verifying Access')).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTime(2000));
    expect(screen.getByText('Access Granted!')).toBeInTheDocument();
    expect(onContinue).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1500));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });
});

describe('LoginScreen', () => {
  const terms = { title: 'Terms and Conditions (Lucky Draw)', content: <p>Campaign terms here</p> };
  const enterPhone = async (value: string) => {
    fireEvent.change(screen.getByLabelText('Phone Number'), { target: { value } });
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Send OTP' }));
  };

  it('needs the terms, then sends the code and checks it', async () => {
    const onSendOtp = vi.fn().mockResolvedValue(undefined);
    const onVerifyOtp = vi.fn().mockResolvedValue(undefined);
    inRoot(<LoginScreen terms={terms} onSendOtp={onSendOtp} onVerifyOtp={onVerifyOtp} />);
    expect(screen.getByRole('button', { name: 'Send OTP' })).toBeDisabled();
    await enterPhone('+91 98765 43210');
    expect(onSendOtp).toHaveBeenCalledWith('9876543210');
    const code = await screen.findByLabelText('Verification Code');
    expect(code).not.toHaveFocus();
    expect(screen.queryByRole('button', { name: /resend/i })).toBeNull();
    fireEvent.change(code, { target: { value: '123 456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify OTP' }));
    await waitFor(() => expect(onVerifyOtp).toHaveBeenCalledWith('9876543210', '123456'));
  });

  it('tells an unlisted number at once and stays on the first step', async () => {
    const onSendOtp = vi.fn().mockRejectedValue(new SpinScreenError('not-listed'));
    inRoot(<LoginScreen terms={terms} onSendOtp={onSendOtp} onVerifyOtp={vi.fn()} />);
    await enterPhone('9876543210');
    expect(await screen.findByText("We couldn't find your registration for this number.")).toBeInTheDocument();
    expect(screen.queryByLabelText('Verification Code')).toBeNull();
  });

  it('opens the terms without ticking the box, and closes them with Escape', async () => {
    inRoot(<LoginScreen terms={terms} onSendOtp={vi.fn()} onVerifyOtp={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Terms & Conditions' }));
    const popup = await screen.findByRole('dialog', { name: terms.title });
    expect(within(popup).getByText('Campaign terms here')).toBeInTheDocument();
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    fireEvent.keyDown(popup, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
