import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  createEnvironmentInjector,
  EnvironmentInjector,
  InjectionToken,
  inject,
  signal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { SIGQL_SUBSCRIPTION_TRANSPORT, SigqlError } from 'sigql';
import { GraphqlWsConnection } from './connection';
import { GraphqlWsTransport } from './graphql-ws-transport';
import { provideGraphqlWs } from './provide-graphql-ws';

const createClientMock = vi.fn((_options: unknown) => ({
  subscribe: vi.fn(),
  dispose: vi.fn(),
  on: vi.fn(() => () => undefined),
}));
vi.mock('graphql-ws', () => ({
  createClient: (options: unknown) => createClientMock(options),
}));

type Sink = {
  next: (value: unknown) => void;
  error: (err: unknown) => void;
  complete: () => void;
};

function fakeClient() {
  const disposeSpy = vi.fn();
  let sink: Sink | undefined;
  const subscribe = vi.fn((_payload: unknown, s: Sink) => {
    sink = s;
    return disposeSpy;
  });
  return {
    client: { subscribe } as unknown as import('graphql-ws').Client,
    subscribe,
    disposeSpy,
    emit: (value: unknown) => sink!.next(value),
    fail: (err: unknown) => sink!.error(err),
    complete: () => sink!.complete(),
  };
}

describe('GraphqlWsTransport', () => {
  let fake: ReturnType<typeof fakeClient>;
  let transport: GraphqlWsTransport;

  beforeEach(() => {
    fake = fakeClient();
    transport = new GraphqlWsTransport(fake.client);
  });

  it('calls client.subscribe with the given query/variables/operationName', () => {
    transport
      .subscribe({ query: '{ hello }', variables: { id: '1' }, operationName: 'Hello' })
      .subscribe();

    expect(fake.subscribe).toHaveBeenCalledWith(
      { query: '{ hello }', variables: { id: '1' }, operationName: 'Hello' },
      expect.anything(),
    );
  });

  it('emits data from a next message', () => {
    const values: unknown[] = [];
    transport.subscribe({ query: '{ hello }' }).subscribe((v) => values.push(v));

    fake.emit({ data: { hello: 'world' } });

    expect(values).toEqual([{ hello: 'world' }]);
  });

  it('errors with a SigqlError and does not emit when a next message carries errors', () => {
    const values: unknown[] = [];
    let error: unknown;
    transport
      .subscribe({ query: '{ hello }' })
      .subscribe({ next: (v) => values.push(v), error: (e) => (error = e) });

    fake.emit({ data: null, errors: [{ message: 'nope' }] });

    expect(values).toEqual([]);
    expect(error).toBeInstanceOf(SigqlError);
    expect((error as SigqlError).graphqlErrors).toEqual([{ message: 'nope' }]);
  });

  it('wraps a GraphQLError[] sink error as SigqlError.errors', () => {
    let error: unknown;
    transport.subscribe({ query: '{ hello }' }).subscribe({ error: (e) => (error = e) });

    fake.fail([{ message: 'boom' }]);

    expect(error).toBeInstanceOf(SigqlError);
    expect((error as SigqlError).graphqlErrors).toEqual([{ message: 'boom' }]);
    expect((error as SigqlError).networkError).toBeUndefined();
  });

  it('wraps a non-array sink error as SigqlError.networkError', () => {
    let error: unknown;
    transport.subscribe({ query: '{ hello }' }).subscribe({ error: (e) => (error = e) });

    const closeEvent = new Error('socket closed');
    fake.fail(closeEvent);

    expect(error).toBeInstanceOf(SigqlError);
    expect((error as SigqlError).graphqlErrors).toEqual([]);
    expect((error as SigqlError).networkError).toBe(closeEvent);
  });

  it('completes when the sink completes', () => {
    let completed = false;
    transport.subscribe({ query: '{ hello }' }).subscribe({ complete: () => (completed = true) });

    fake.complete();

    expect(completed).toBe(true);
  });

  it('calls the client dispose function on unsubscribe', () => {
    const sub = transport.subscribe({ query: '{ hello }' }).subscribe();
    sub.unsubscribe();

    expect(fake.disposeSpy).toHaveBeenCalledTimes(1);
  });
});

describe('provideGraphqlWs', () => {
  it('creates a graphql-ws client with the given options and provides it as the SIGQL_SUBSCRIPTION_TRANSPORT', () => {
    createClientMock.mockClear();
    const injector = createEnvironmentInjector(
      provideGraphqlWs({ url: 'ws://localhost:4000/graphql' }),
      TestBed.inject(EnvironmentInjector),
    );

    const transport = injector.get(SIGQL_SUBSCRIPTION_TRANSPORT);

    expect(createClientMock).toHaveBeenCalledWith({
      url: 'ws://localhost:4000/graphql',
      retryAttempts: 0,
    });
    expect(transport).toBeInstanceOf(GraphqlWsTransport);
  });

  it('passes client options through but keeps the error policy for itself', () => {
    createClientMock.mockClear();
    const connectionParams = { token: 't' };
    const injector = createEnvironmentInjector(
      provideGraphqlWs({
        url: 'ws://localhost:4000/graphql',
        connectionParams,
        onUnauthorized: 'wait',
        retry: false,
      }),
      TestBed.inject(EnvironmentInjector),
    );
    injector.get(SIGQL_SUBSCRIPTION_TRANSPORT);
    expect(createClientMock).toHaveBeenCalledWith({
      url: 'ws://localhost:4000/graphql',
      connectionParams,
      retryAttempts: 0,
    });
  });

  it('retries when the retryOn signal changes', () => {
    const token = signal('a');
    const injector = createEnvironmentInjector(
      provideGraphqlWs({ url: 'ws://localhost:4000/graphql', retryOn: () => token }),
      TestBed.inject(EnvironmentInjector),
    );
    const connection = injector.get(GraphqlWsConnection);
    const retry = vi.spyOn(connection, 'retry');

    TestBed.tick();
    expect(retry).not.toHaveBeenCalled();

    token.set('b');
    TestBed.tick();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('runs the auth probe in an injection context', async () => {
    const PROBE_RESULT = new InjectionToken<'ok'>('PROBE_RESULT');
    let injected: unknown;
    const injector = createEnvironmentInjector(
      [
        { provide: PROBE_RESULT, useValue: 'ok' },
        provideGraphqlWs({
          url: 'ws://localhost:4000/graphql',
          authProbe: async () => (injected = inject(PROBE_RESULT)),
        }),
      ],
      TestBed.inject(EnvironmentInjector),
    );
    const connection = injector.get(GraphqlWsConnection);
    const listeners = (connection.client.on as ReturnType<typeof vi.fn>).mock.calls;
    const emit = (event: string, ...args: unknown[]) =>
      listeners.filter(([e]) => e === event).forEach(([, l]) => l(...args));

    connection.start({ resume: () => undefined, fail: () => undefined });
    emit('connecting');
    emit('closed', { code: 1006, reason: '' });
    connection.handleError(new SigqlError([], { code: 1006, reason: '' } as unknown as Error), {
      resume: () => undefined,
      fail: () => undefined,
    });
    await new Promise((r) => setTimeout(r));
    expect(injected).toBe('ok');
    connection.dispose();
  });

  it('disposes the graphql-ws client when the injector is destroyed', () => {
    createClientMock.mockClear();
    const injector = createEnvironmentInjector(
      provideGraphqlWs({ url: 'ws://localhost:4000/graphql' }),
      TestBed.inject(EnvironmentInjector),
    );
    injector.get(SIGQL_SUBSCRIPTION_TRANSPORT);
    const client = createClientMock.mock.results[0].value;

    injector.destroy();

    expect(client.dispose).toHaveBeenCalledTimes(1);
  });
});
