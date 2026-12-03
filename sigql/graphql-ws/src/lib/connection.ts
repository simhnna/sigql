import { signal } from '@angular/core';
import type { Client, ClientOptions } from 'graphql-ws';
import { SigqlError } from 'sigql';

/**
 * What a subscription error means, which decides what happens next:
 * - `'retry'` — transient (network drop, server restart): resubscribe after a shared backoff.
 * - `'unauthorized'` — needs outside action (a fresh token, a login): handled per `onUnauthorized`.
 * - `'fatal'` — will not resolve by retrying (validation error, server bug): error the subscription.
 */
export type SubscriptionErrorKind = 'retry' | 'unauthorized' | 'fatal';

export interface SubscriptionErrorContext {
  /**
   * Whether the server acknowledged the connection (`connection_ack`) before it failed. `false`
   * for a connection that never got going, e.g. an HTTP 401 from a proxy on the WebSocket upgrade,
   * which browsers report as a bare close code 1006. Always `true` for GraphQL (operation) errors.
   */
  acknowledged: boolean;
}

export type ClassifySubscriptionError = (
  error: SigqlError,
  context: SubscriptionErrorContext,
) => SubscriptionErrorKind;

/**
 * - `'unauthorized'` — the probe confirmed an auth problem.
 * - `'ok'` — auth is fine, so the failure was something else; retry as usual.
 * - `'unknown'` — the probe itself failed; retry as usual.
 */
export type AuthProbeResult = 'unauthorized' | 'ok' | 'unknown';

export interface AuthProbeContext {
  /** The resolved WebSocket URL the client connects to. */
  url: string;
  /** The error that triggered the probe. */
  error: SigqlError;
}

/**
 * Checks whether a connection that failed before it was acknowledged was rejected for auth.
 * Browsers hide the HTTP status of a rejected WebSocket upgrade, so this makes a separate request
 * whose status can be read. Runs in an injection context (synchronous part only), so `inject()`
 * works at its top.
 */
export type AuthProbe = (context: AuthProbeContext) => Promise<AuthProbeResult>;

export interface SubscriptionRetryOptions {
  /** Delay before the first retry. Default `1000`. */
  initialDelayMs?: number;
  /** Upper bound for the exponential backoff. Default `30000`. */
  maxDelayMs?: number;
  /** Consecutive failed attempts before giving up and erroring all subscriptions. Default `Infinity`. */
  maxAttempts?: number;
  /** Random spread applied to each delay, as a fraction of it. Default `0.25` (±25%). */
  jitter?: number;
}

/**
 * - `'error'` — error the affected subscriptions with the `SigqlError` (it shows up in a
 *   `subscriptionResource`'s `error()`; `reload()` it once the user is authenticated again).
 * - `'wait'` — keep the subscriptions open but parked, and resubscribe them all when
 *   `GraphqlWsConnection.retry()` is called or `retryOn` changes. Resources keep their last value.
 */
export type UnauthorizedPolicy = 'error' | 'wait';

export interface SubscriptionErrorPolicy {
  /** Backoff for `'retry'` errors; `false` errors the subscription instead. Default: enabled. */
  retry?: SubscriptionRetryOptions | false;
  /** Decides what an error means. Default `defaultClassifySubscriptionError`. */
  classifyError?: ClassifySubscriptionError;
  /**
   * Run when a `'retry'` error comes from a connection that was never acknowledged, to detect auth
   * rejections the browser hides (see `httpAuthProbe()`). Default: none.
   */
  authProbe?: AuthProbe;
  /** What to do with subscriptions once an error is `'unauthorized'`. Default `'error'`. */
  onUnauthorized?: UnauthorizedPolicy;
}

export type ConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'retrying'
  | 'unauthorized'
  | 'failed';

/** graphql-ws close codes that mean the client is not (or no longer) authenticated. */
const UNAUTHORIZED_CLOSE_CODES = [4401, 4403];
/** graphql-ws close codes that won't resolve by retrying. */
const FATAL_CLOSE_CODES = [4400, 4004, 4005, 4406, 4409, 4429, 4500];

/** The WebSocket close code carried by a `SigqlError`'s `networkError`, if it has one. */
export function closeCodeOf(error: SigqlError): number | undefined {
  const cause: unknown = error.networkError;
  return typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    typeof cause.code === 'number'
    ? cause.code
    : undefined;
}

/**
 * The default classification:
 * - GraphQL errors: `'unauthorized'` if any has `extensions.code === 'UNAUTHENTICATED'`, else `'fatal'`.
 * - Close codes 4401/4403: `'unauthorized'`. graphql-ws protocol errors (4400, 4500, ...): `'fatal'`.
 * - Anything else (1006, 1001, 4499, plain network errors): `'retry'`.
 *
 * Wrap it to adjust a single case: `(err, ctx) => myCheck(err) ? 'unauthorized' : defaultClassifySubscriptionError(err, ctx)`.
 */
export const defaultClassifySubscriptionError: ClassifySubscriptionError = (error) => {
  if (error.graphqlErrors.length) {
    return error.graphqlErrors.some((e) => e.extensions?.['code'] === 'UNAUTHENTICATED')
      ? 'unauthorized'
      : 'fatal';
  }
  const code = closeCodeOf(error);
  if (code !== undefined) {
    if (UNAUTHORIZED_CLOSE_CODES.includes(code)) return 'unauthorized';
    if (FATAL_CLOSE_CODES.includes(code)) return 'fatal';
  }
  return 'retry';
};

export interface HttpAuthProbeOptions {
  /**
   * The URL to request. Default: the WebSocket URL with `ws:`/`wss:` swapped for `http:`/`https:`,
   * which goes through the same proxy route (and the same external auth) as the upgrade.
   */
  url?: string | ((webSocketUrl: string) => string);
  /** Extra `fetch` options. Defaults: `credentials: 'include'`, `cache: 'no-store'`. */
  init?: RequestInit;
  /** Response statuses that mean "unauthorized". Default `[401, 403]`. */
  unauthorizedStatuses?: number[];
  /** Abort the probe after this long and treat the result as `'unknown'`. Default `5000`. */
  timeoutMs?: number;
}

/**
 * An `AuthProbe` that makes a plain HTTP request and checks its status. With the defaults it
 * requests the WebSocket URL over HTTP(S): a proxy doing external auth (Envoy ext_authz, nginx
 * `auth_request`) answers 401/403 before it would look at the upgrade, while an authenticated
 * request gets some other status (typically 400/404/426 from the GraphQL server).
 */
export function httpAuthProbe(options: HttpAuthProbeOptions = {}): AuthProbe {
  const statuses = options.unauthorizedStatuses ?? [401, 403];
  const timeoutMs = options.timeoutMs ?? 5000;
  return async ({ url: webSocketUrl }) => {
    const target =
      typeof options.url === 'function'
        ? options.url(webSocketUrl)
        : (options.url ?? webSocketUrl.replace(/^ws(s?):/i, 'http$1:'));
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(target, {
        credentials: 'include',
        cache: 'no-store',
        ...options.init,
        signal: controller.signal,
      });
      return statuses.includes(response.status) ? 'unauthorized' : 'ok';
    } catch {
      return 'unknown';
    } finally {
      clearTimeout(timeout);
    }
  };
}

/** @internal How the transport hands a subscription to the connection while it waits. */
export interface ParkedSubscription {
  /** Start (or restart) the subscription. */
  resume: () => void;
  /** Give up and error the subscription. */
  fail: (error: SigqlError) => void;
}

const DEFAULT_INITIAL_DELAY = 1000;
const DEFAULT_MAX_DELAY = 30_000;
const DEFAULT_JITTER = 0.25;

/**
 * The state of the shared graphql-ws connection, and the error policy applied to every
 * subscription that uses it. All subscriptions share one socket, so they also share one backoff:
 * one failure parks every affected subscription, and they resubscribe together.
 *
 * Inject it (it's provided by `provideGraphqlWs()`) to show connection state or recover from auth
 * failures:
 *
 * ```ts
 * const connection = inject(GraphqlWsConnection);
 * connection.status();      // 'connected' | 'retrying' | 'unauthorized' | ...
 * connection.nextRetryAt(); // epoch ms of the next attempt while 'retrying'
 * connection.retry();       // retry now, e.g. after refreshing a token
 * ```
 */
export class GraphqlWsConnection {
  private readonly _status = signal<ConnectionStatus>('idle');
  private readonly _error = signal<SigqlError | undefined>(undefined);
  private readonly _nextRetryAt = signal<number | undefined>(undefined);

  /** The connection's state, aggregated over all subscriptions. */
  readonly status = this._status.asReadonly();
  /** The error behind the current `'retrying'`/`'unauthorized'`/`'failed'` status. */
  readonly error = this._error.asReadonly();
  /** When the next retry happens (epoch ms), while a retry is scheduled. */
  readonly nextRetryAt = this._nextRetryAt.asReadonly();

  private readonly retryOptions: Required<SubscriptionRetryOptions> | false;
  private readonly classifyError: ClassifySubscriptionError;
  private readonly authProbe: AuthProbe | undefined;
  private readonly onUnauthorized: UnauthorizedPolicy;

  private readonly parked = new Set<ParkedSubscription>();
  private readonly unlisten: Array<() => void>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private probing = false;
  /** Bumped by `retry()`/`dispose()` so a probe that resolves afterwards is ignored. */
  private generation = 0;
  private attempt = 0;
  private acknowledged = false;
  private lastCloseAcknowledged = false;
  private disposed = false;

  constructor(
    /** @internal */ readonly client: Client,
    private readonly url: ClientOptions['url'],
    policy: SubscriptionErrorPolicy = {},
  ) {
    this.retryOptions =
      policy.retry === false
        ? false
        : {
            initialDelayMs: policy.retry?.initialDelayMs ?? DEFAULT_INITIAL_DELAY,
            maxDelayMs: policy.retry?.maxDelayMs ?? DEFAULT_MAX_DELAY,
            maxAttempts: policy.retry?.maxAttempts ?? Infinity,
            jitter: policy.retry?.jitter ?? DEFAULT_JITTER,
          };
    this.classifyError = policy.classifyError ?? defaultClassifySubscriptionError;
    this.authProbe = policy.authProbe;
    this.onUnauthorized = policy.onUnauthorized ?? 'error';

    this.unlisten = [
      client.on('connecting', () => {
        this.acknowledged = false;
        this._status.set('connecting');
      }),
      client.on('connected', () => {
        this.acknowledged = true;
        this.attempt = 0;
        this._error.set(undefined);
        this._status.set('connected');
      }),
      client.on('closed', () => {
        this.lastCloseAcknowledged = this.acknowledged;
        this.acknowledged = false;
        // A clean (lazy) close after the last subscription went away. An error, if any, arrives
        // right after and moves the status on.
        if (this._status() === 'connected' || this._status() === 'connecting') {
          this._status.set('idle');
        }
      }),
    ];
  }

  /**
   * Retry now: resets the backoff and resubscribes every parked subscription (including ones
   * parked as `'unauthorized'` under the `'wait'` policy). Call it after re-authenticating.
   */
  retry(): void {
    this.generation++;
    this.probing = false;
    this.attempt = 0;
    this._error.set(undefined);
    this.release();
  }

  /** @internal Called by the transport for each new subscription; parks it while the connection is backing off. */
  start(subscription: ParkedSubscription): () => void {
    const blocked =
      this.timer !== undefined ||
      this.probing ||
      (this._status() === 'unauthorized' && this.onUnauthorized === 'wait');
    if (!blocked) {
      subscription.resume();
      return () => undefined;
    }
    return this.park(subscription);
  }

  /** @internal Called by the transport when a subscription gets data. */
  reportData(): void {
    this.attempt = 0;
  }

  /** @internal Called by the transport when a subscription fails; applies the policy. */
  handleError(error: SigqlError, subscription: ParkedSubscription): () => void {
    const isConnectionError = error.graphqlErrors.length === 0;
    const acknowledged = isConnectionError ? this.lastCloseAcknowledged : true;
    const kind = this.classifyError(error, { acknowledged });

    if (kind === 'fatal') {
      if (isConnectionError) this.setFailure('failed', error);
      subscription.fail(error);
      return () => undefined;
    }

    if (kind === 'unauthorized') {
      const cancel = this.park(subscription);
      this.enterUnauthorized(error);
      return cancel;
    }

    if (this.retryOptions === false) {
      subscription.fail(error);
      return () => undefined;
    }

    const cancel = this.park(subscription);
    if (this._status() === 'unauthorized' && this.onUnauthorized === 'wait') {
      // Already waiting for re-authentication; this subscription waits with the others.
      return cancel;
    }
    if (this.authProbe && isConnectionError && !acknowledged) {
      this.probe(error);
    } else {
      this.scheduleRetry(error);
    }
    return cancel;
  }

  /** @internal */
  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.clearTimer();
    this.parked.clear();
    this.unlisten.forEach((unlisten) => unlisten());
  }

  private park(subscription: ParkedSubscription): () => void {
    this.parked.add(subscription);
    return () => this.parked.delete(subscription);
  }

  private probe(error: SigqlError): void {
    this.setFailure('retrying', error);
    if (this.probing) return; // the running probe's outcome applies to this subscription too
    this.probing = true;
    const generation = this.generation;
    const probe = this.authProbe!;
    const url = this.url;
    void (async (): Promise<AuthProbeResult> => {
      try {
        const resolvedUrl = typeof url === 'function' ? await url() : url;
        return await probe({ url: resolvedUrl, error });
      } catch {
        return 'unknown';
      }
    })().then((result) => {
      if (this.disposed || generation !== this.generation) return;
      this.probing = false;
      if (result === 'unauthorized') this.enterUnauthorized(error);
      else this.scheduleRetry(error);
    });
  }

  private enterUnauthorized(error: SigqlError): void {
    this.clearTimer();
    this.setFailure('unauthorized', error);
    if (this.onUnauthorized === 'error') this.failAll(error);
  }

  private scheduleRetry(error: SigqlError): void {
    const options = this.retryOptions;
    if (options === false) {
      this.failAll(error);
      return;
    }
    this.setFailure('retrying', error);
    if (this.timer !== undefined) return; // already scheduled; this subscription joins it
    if (this.attempt >= options.maxAttempts) {
      this.setFailure('failed', error);
      this.failAll(error);
      return;
    }
    const base = Math.min(options.initialDelayMs * 2 ** this.attempt, options.maxDelayMs);
    const delay = Math.max(0, base + (Math.random() * 2 - 1) * base * options.jitter);
    this.attempt++;
    this._nextRetryAt.set(Date.now() + delay);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.release();
    }, delay);
  }

  private release(): void {
    this.clearTimer();
    const subscriptions = [...this.parked];
    this.parked.clear();
    if (subscriptions.length) this._status.set(this.acknowledged ? 'connected' : 'connecting');
    else if (this._status() !== 'connected') this._status.set('idle');
    subscriptions.forEach((s) => s.resume());
  }

  private failAll(error: SigqlError): void {
    const subscriptions = [...this.parked];
    this.parked.clear();
    subscriptions.forEach((s) => s.fail(error));
  }

  private setFailure(status: ConnectionStatus, error: SigqlError): void {
    this._error.set(error);
    this._status.set(status);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this._nextRetryAt.set(undefined);
  }
}
