import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Client } from 'graphql-ws';
import { SigqlError } from 'sigql';
import {
  defaultClassifySubscriptionError,
  GraphqlWsConnection,
  httpAuthProbe,
  SubscriptionErrorPolicy,
} from './connection';
import { GraphqlWsTransport } from './graphql-ws-transport';

type Sink = {
  next: (value: unknown) => void;
  error: (err: unknown) => void;
  complete: () => void;
};

function fakeClient() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const sinks: Sink[] = [];
  const disposers: Array<ReturnType<typeof vi.fn>> = [];
  const subscribe = vi.fn((_payload: unknown, sink: Sink) => {
    sinks.push(sink);
    // Like graphql-ws: disposing completes the sink.
    const dispose = vi.fn(() => sink.complete());
    disposers.push(dispose);
    return dispose;
  });
  const on = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event)!.add(listener);
    return () => listeners.get(event)!.delete(listener);
  });
  const emitEvent = (event: string, ...args: unknown[]) =>
    listeners.get(event)?.forEach((l) => l(...args));
  return {
    client: { subscribe, on } as unknown as Client,
    subscribe,
    sinks,
    disposers,
    /** Simulates a socket that connects, gets acknowledged, then drops. */
    dropAfterAck(code = 1006) {
      const event = { code, reason: '' };
      emitEvent('closed', event);
      return event;
    },
    connect() {
      emitEvent('connecting');
      emitEvent('connected');
    },
    /** Simulates a socket that never gets acknowledged (e.g. a 401 on the upgrade). */
    failBeforeAck(code = 1006) {
      emitEvent('connecting');
      const event = { code, reason: '' };
      emitEvent('closed', event);
      return event;
    },
  };
}

function setup(policy: SubscriptionErrorPolicy = {}) {
  const fake = fakeClient();
  const connection = new GraphqlWsConnection(fake.client, 'wss://api.example.com/graphql', policy);
  const transport = new GraphqlWsTransport(fake.client, connection);
  const listen = () => {
    const state = { values: [] as unknown[], error: undefined as unknown, completed: false };
    const sub = transport.subscribe({ query: 'subscription { tick }' }).subscribe({
      next: (v) => state.values.push(v),
      error: (e) => (state.error = e),
      complete: () => (state.completed = true),
    });
    return { state, sub };
  };
  return { fake, connection, listen };
}

describe('GraphqlWsConnection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // no jitter
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('tracks connecting/connected from client events', () => {
    const { fake, connection, listen } = setup();
    expect(connection.status()).toBe('idle');
    listen();
    fake.connect();
    expect(connection.status()).toBe('connected');
  });

  it('retries a dropped connection after a backoff instead of erroring', () => {
    const { fake, connection, listen } = setup({ retry: { initialDelayMs: 1000 } });
    const { state } = listen();
    fake.connect();
    const event = fake.dropAfterAck();
    fake.sinks[0].error(event);

    expect(state.error).toBeUndefined();
    expect(connection.status()).toBe('retrying');
    expect(connection.error()?.networkError).toBe(event);
    expect(connection.nextRetryAt()).toBe(Date.now() + 1000);
    expect(fake.subscribe).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1000);
    expect(fake.subscribe).toHaveBeenCalledTimes(2);
    fake.connect();
    fake.sinks[1].next({ data: { tick: 1 } });
    expect(state.values).toEqual([{ tick: 1 }]);
    expect(connection.status()).toBe('connected');
    expect(connection.error()).toBeUndefined();
  });

  it('shares one backoff between subscriptions and holds back new ones while it runs', () => {
    const { fake, listen } = setup({ retry: { initialDelayMs: 1000 } });
    listen();
    listen();
    fake.connect();
    const event = fake.dropAfterAck();
    fake.sinks[0].error(event);
    fake.sinks[1].error(event);
    listen(); // started during the backoff
    expect(fake.subscribe).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(1000);
    expect(fake.subscribe).toHaveBeenCalledTimes(5);
  });

  it('backs off exponentially up to maxDelayMs and resets after reconnecting', () => {
    const { fake, connection, listen } = setup({
      retry: { initialDelayMs: 1000, maxDelayMs: 3000 },
    });
    listen();
    const delays: number[] = [];
    for (let i = 0; i < 3; i++) {
      fake.sinks[i].error(fake.failBeforeAck());
      delays.push(connection.nextRetryAt()! - Date.now());
      vi.advanceTimersByTime(delays[i]);
    }
    expect(delays).toEqual([1000, 2000, 3000]);

    fake.connect();
    fake.sinks[3].error(fake.dropAfterAck());
    expect(connection.nextRetryAt()! - Date.now()).toBe(1000);
  });

  it('gives up after maxAttempts and errors the subscription', () => {
    const { fake, connection, listen } = setup({ retry: { maxAttempts: 1, initialDelayMs: 10 } });
    const { state } = listen();
    fake.sinks[0].error(fake.failBeforeAck());
    vi.advanceTimersByTime(10);
    fake.sinks[1].error(fake.failBeforeAck());

    expect(state.error).toBeInstanceOf(SigqlError);
    expect(connection.status()).toBe('failed');
  });

  it('errors immediately when retry is disabled', () => {
    const { fake, listen } = setup({ retry: false });
    const { state } = listen();
    fake.sinks[0].error(fake.failBeforeAck());
    expect(state.error).toBeInstanceOf(SigqlError);
  });

  it('errors a subscription on a fatal GraphQL error without touching the connection status', () => {
    const { fake, connection, listen } = setup();
    const { state } = listen();
    const other = listen();
    fake.connect();
    fake.sinks[0].next({ errors: [{ message: 'Cannot query field' }] });

    expect((state.error as SigqlError).graphqlErrors).toEqual([{ message: 'Cannot query field' }]);
    expect(other.state.error).toBeUndefined();
    expect(connection.status()).toBe('connected');
  });

  it('does not complete a subscription when its abandoned graphql-ws subscription completes', () => {
    const { fake, listen } = setup({
      classifyError: () => 'retry',
      retry: { initialDelayMs: 10 },
    });
    const { state } = listen();
    fake.connect();
    fake.sinks[0].next({ errors: [{ message: 'flaky' }] });
    expect(fake.disposers[0]).toHaveBeenCalled(); // tells the server to stop
    expect(state.completed).toBe(false);

    vi.advanceTimersByTime(10);
    expect(fake.subscribe).toHaveBeenCalledTimes(2);
  });

  describe("onUnauthorized: 'error' (default)", () => {
    it('errors subscriptions on close code 4401 and reports unauthorized', () => {
      const { fake, connection, listen } = setup();
      const { state } = listen();
      fake.sinks[0].error(fake.failBeforeAck(4401));
      expect(state.error).toBeInstanceOf(SigqlError);
      expect(connection.status()).toBe('unauthorized');
    });

    it('treats an UNAUTHENTICATED GraphQL error as unauthorized', () => {
      const { fake, connection, listen } = setup();
      const { state } = listen();
      fake.connect();
      fake.sinks[0].error([{ message: 'no', extensions: { code: 'UNAUTHENTICATED' } }]);
      expect(state.error).toBeInstanceOf(SigqlError);
      expect(connection.status()).toBe('unauthorized');
    });
  });

  describe("onUnauthorized: 'wait'", () => {
    it('parks subscriptions, holds back new ones, and resubscribes all on retry()', () => {
      const { fake, connection, listen } = setup({ onUnauthorized: 'wait' });
      const { state } = listen();
      fake.sinks[0].error(fake.failBeforeAck(4403));
      expect(state.error).toBeUndefined();
      expect(connection.status()).toBe('unauthorized');

      listen();
      expect(fake.subscribe).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(60_000);
      expect(fake.subscribe).toHaveBeenCalledTimes(1);

      connection.retry();
      expect(fake.subscribe).toHaveBeenCalledTimes(3);
      expect(connection.error()).toBeUndefined();
    });

    it('drops a parked subscription that is unsubscribed', () => {
      const { fake, connection, listen } = setup({ onUnauthorized: 'wait' });
      const { sub } = listen();
      fake.sinks[0].error(fake.failBeforeAck(4401));
      sub.unsubscribe();
      connection.retry();
      expect(fake.subscribe).toHaveBeenCalledTimes(1);
    });
  });

  describe('authProbe', () => {
    it('runs once per failure when the connection was never acknowledged and applies its result to all', async () => {
      const authProbe = vi.fn(async () => 'unauthorized' as const);
      const { fake, connection, listen } = setup({ authProbe, onUnauthorized: 'wait' });
      const a = listen();
      const b = listen();
      const event = fake.failBeforeAck(1006);
      fake.sinks[0].error(event);
      fake.sinks[1].error(event);
      expect(connection.status()).toBe('retrying');

      await vi.advanceTimersByTimeAsync(0);
      expect(authProbe).toHaveBeenCalledTimes(1);
      expect(authProbe).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'wss://api.example.com/graphql' }),
      );
      expect(connection.status()).toBe('unauthorized');
      expect(a.state.error).toBeUndefined();
      expect(b.state.error).toBeUndefined();
    });

    it("errors subscriptions after a positive probe with onUnauthorized: 'error'", async () => {
      const { fake, listen } = setup({ authProbe: async () => 'unauthorized' });
      const { state } = listen();
      fake.sinks[0].error(fake.failBeforeAck());
      await vi.advanceTimersByTimeAsync(0);
      expect(state.error).toBeInstanceOf(SigqlError);
    });

    it('falls back to the normal backoff when the probe says ok or throws', async () => {
      const authProbe = vi
        .fn<() => Promise<'ok'>>()
        .mockResolvedValueOnce('ok')
        .mockRejectedValueOnce(new Error('offline'));
      const { fake, connection, listen } = setup({ authProbe, retry: { initialDelayMs: 100 } });
      listen();

      fake.sinks[0].error(fake.failBeforeAck());
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.status()).toBe('retrying');
      await vi.advanceTimersByTimeAsync(100);
      expect(fake.subscribe).toHaveBeenCalledTimes(2);

      fake.sinks[1].error(fake.failBeforeAck());
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.status()).toBe('retrying');
      await vi.advanceTimersByTimeAsync(200);
      expect(fake.subscribe).toHaveBeenCalledTimes(3);
    });

    it('is not run when the connection was acknowledged before it dropped', async () => {
      const authProbe = vi.fn(async () => 'unauthorized' as const);
      const { fake, connection, listen } = setup({ authProbe });
      listen();
      fake.connect();
      fake.sinks[0].error(fake.dropAfterAck());
      await vi.advanceTimersByTimeAsync(0);
      expect(authProbe).not.toHaveBeenCalled();
      expect(connection.status()).toBe('retrying');
    });

    it('ignores a probe result that arrives after retry()', async () => {
      let resolve!: (r: 'unauthorized') => void;
      const authProbe = () => new Promise<'unauthorized'>((r) => (resolve = r));
      const { fake, connection, listen } = setup({ authProbe });
      const { state } = listen();
      fake.sinks[0].error(fake.failBeforeAck());
      await vi.advanceTimersByTimeAsync(0);
      connection.retry();
      resolve('unauthorized');
      await vi.advanceTimersByTimeAsync(0);
      expect(state.error).toBeUndefined();
      expect(connection.status()).toBe('connecting');
    });
  });

  it('uses a custom classifyError and passes whether the connection was acknowledged', () => {
    const classifyError = vi.fn(() => 'fatal' as const);
    const { fake, listen } = setup({ classifyError });
    const { state } = listen();
    fake.sinks[0].error(fake.failBeforeAck());
    expect(classifyError).toHaveBeenCalledWith(expect.any(SigqlError), { acknowledged: false });
    expect(state.error).toBeInstanceOf(SigqlError);
  });
});

describe('defaultClassifySubscriptionError', () => {
  const close = (code: number) => new SigqlError([], { code, reason: '' } as unknown as Error);
  const ctx = { acknowledged: true };

  it.each([
    [close(4401), 'unauthorized'],
    [close(4403), 'unauthorized'],
    [close(4400), 'fatal'],
    [close(4500), 'fatal'],
    [close(1006), 'retry'],
    [close(1001), 'retry'],
    [new SigqlError([], new Error('offline')), 'retry'],
    [new SigqlError([{ message: 'x', extensions: { code: 'UNAUTHENTICATED' } }]), 'unauthorized'],
    [new SigqlError([{ message: 'x' }]), 'fatal'],
  ])('classifies %o as %s', (error, kind) => {
    expect(defaultClassifySubscriptionError(error, ctx)).toBe(kind);
  });
});

describe('httpAuthProbe', () => {
  const error = new SigqlError([]);
  afterEach(() => vi.unstubAllGlobals());

  it('requests the WebSocket URL over https with credentials and maps 401/403 to unauthorized', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(httpAuthProbe()({ url: 'wss://api.example.com/graphql', error })).resolves.toBe(
      'unauthorized',
    );
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.example.com/graphql',
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('reports ok for other statuses and unknown when the request fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 426 })),
    );
    await expect(httpAuthProbe()({ url: 'ws://localhost/graphql', error })).resolves.toBe('ok');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    await expect(httpAuthProbe()({ url: 'ws://localhost/graphql', error })).resolves.toBe(
      'unknown',
    );
  });

  it('accepts a custom url and statuses', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 419 }));
    vi.stubGlobal('fetch', fetchMock);
    const probe = httpAuthProbe({ url: '/auth/me', unauthorizedStatuses: [419] });
    await expect(probe({ url: 'ws://localhost/graphql', error })).resolves.toBe('unauthorized');
    expect(fetchMock).toHaveBeenCalledWith('/auth/me', expect.anything());
  });
});
