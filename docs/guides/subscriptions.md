# Subscriptions

sigql doesn't hard-code a subscription protocol. `subscribe()` (and `subscriptionResource()`) delegate to whatever `SubscriptionTransport` is provided under the `SIGQL_SUBSCRIPTION_TRANSPORT` injection token — if none is configured, calling `subscribe()` throws a `SigqlError` telling you so.

## Using the built-in `graphql-ws` transport

The `sigql/graphql-ws` secondary entry point implements `SubscriptionTransport` on top of the `graphql-ws` client:

```bash
pnpm add graphql-ws
```

```ts
import { provideGraphqlWs } from 'sigql/graphql-ws';

export const appConfig: ApplicationConfig = {
  providers: [
    // ...provideSigql(...),
    provideGraphqlWs({ url: 'ws://localhost:4000/graphql' }),
  ],
};
```

`provideGraphqlWs(options)` accepts the same options as `graphql-ws`'s `createClient`, except `retryAttempts`, `retryWait` and `shouldRetry`: sigql does the reconnecting itself, following the error policy described below.

## Error handling and reconnects

All subscriptions share one WebSocket, so they also share one error policy and one backoff. When a subscription fails, its error is **classified** and handled by kind:

| Kind             | Typical cause                                                   | What happens                                                                                    |
| ---------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `'retry'`        | Network drop, server restart, proxy hiccup (close code 1006, …) | The subscription stays open and resubscribes after an exponential backoff shared by all of them |
| `'unauthorized'` | Close code 4401/4403, `UNAUTHENTICATED` GraphQL error           | Depends on `onUnauthorized`: error the subscriptions (default) or park them until you retry     |
| `'fatal'`        | Validation errors, other GraphQL errors, protocol errors        | The subscription errors (`subscriptionResource().error()`); `reload()` restarts it              |

While a subscription is waiting to retry, it doesn't error, so a `subscriptionResource` keeps its last value.

```ts
import { httpAuthProbe, provideGraphqlWs } from 'sigql/graphql-ws';

provideGraphqlWs({
  url: 'wss://api.example.com/graphql',
  connectionParams: async () => ({ token: await getToken() }), // evaluated on every connect

  // Backoff for 'retry' errors. `false` errors the subscription instead.
  retry: { initialDelayMs: 1000, maxDelayMs: 30_000, maxAttempts: Infinity, jitter: 0.25 },

  // 'error' (default): subscriptions error, reload them once authenticated again.
  // 'wait': subscriptions stay open and resubscribe on retry() / when `retryOn` changes.
  onUnauthorized: 'wait',
  retryOn: () => inject(AuthService).token,

  // Detect auth rejections that the browser hides (see below).
  authProbe: httpAuthProbe(),
});
```

### Connection state

`GraphqlWsConnection` (provided by `provideGraphqlWs()`) exposes the shared state as signals, for a "live updates interrupted" banner or to react to auth failures:

```ts
const connection = inject(GraphqlWsConnection);

connection.status(); // 'idle' | 'connecting' | 'connected' | 'retrying' | 'unauthorized' | 'failed'
connection.error(); // the SigqlError behind 'retrying' / 'unauthorized' / 'failed'
connection.nextRetryAt(); // epoch ms of the next attempt while a retry is scheduled
connection.retry(); // reset the backoff and resubscribe everything that's waiting, now

effect(() => {
  if (connection.status() === 'unauthorized') auth.refreshOrRedirectToLogin();
});
```

### Auth rejected before the WebSocket upgrade

If a proxy does the authentication (Envoy ext_authz, nginx `auth_request`, …), it answers the upgrade request with an HTTP 401/403. Browsers don't expose that status: the socket just closes with code 1006, which looks like a network error. An `authProbe` closes that gap. When a `'retry'` error comes from a connection the server never acknowledged, sigql runs the probe once (shared by all affected subscriptions) before scheduling the retry. If it reports `'unauthorized'`, the error is handled as `'unauthorized'`.

`httpAuthProbe()` requests the WebSocket URL over HTTP(S) (`wss:` → `https:`), with `credentials: 'include'`. That request goes through the same proxy route and auth check, so 401/403 means unauthorized, and anything else (usually 400/404/426 from the GraphQL server) means auth is fine. Options: `url` (request another URL instead, e.g. `'/auth/me'`), `init` (extra `fetch` options), `unauthorizedStatuses` (default `[401, 403]`), `timeoutMs` (default `5000`).

A probe can also be any function returning `'unauthorized' | 'ok' | 'unknown'`. It runs in an injection context, so `inject()` works at its top:

```ts
authProbe: async () => (inject(AuthService).isTokenExpired() ? 'unauthorized' : 'ok'),
```

If the probe throws or returns `'unknown'`, the normal backoff applies. Pointing a cross-origin probe at another host requires CORS on that host (the WebSocket itself doesn't need it).

### Custom classification

`classifyError(error, { acknowledged })` decides the kind. `acknowledged` tells whether the server had acknowledged the connection before it failed (always `true` for GraphQL errors). Wrap `defaultClassifySubscriptionError` to change single cases:

```ts
import { closeCodeOf, defaultClassifySubscriptionError } from 'sigql/graphql-ws';

classifyError: (error, context) =>
  closeCodeOf(error) === 4999 ? 'unauthorized' : defaultClassifySubscriptionError(error, context),
```

`graphql-ws` is an optional peer dependency of `sigql` — if your app has no subscriptions, you never need to install it.

## `subscriptionResource()`

```ts
import { subscriptionResource, gql } from 'sigql';

const BOOK_ADDED_SUBSCRIPTION = gql`
  subscription BookAdded {
    bookAdded {
      id
      title
    }
  }
`;

protected bookAdded = subscriptionResource<{ bookAdded: { id: string; title: string } }>({
  subscription: BOOK_ADDED_SUBSCRIPTION,
});
```

`bookAdded.value()` holds the latest emitted message as a signal. Options mirror `queryResource()`: `variables` (a reactive `() => V` — a plain function, `Signal<V>`, or `computed(...)`; returning `undefined` suspends the subscription), `select` (transform each emission), plus optional `operationName`, `injector`, and `service` overrides.

As with `queryResource()`, `select` reshapes what `.value()` exposes instead of the raw emission:

```ts
protected bookAdded = subscriptionResource<{ bookAdded: Book }, never, Book>({
  subscription: BOOK_ADDED_SUBSCRIPTION,
  select: (data) => data.bookAdded,
});

// bookAdded.value() is now `Book | undefined`, not `{ bookAdded: Book } | undefined`
```

A common pattern is to react to a subscription resource's value and reload a query resource in response (see `demo/src/app/books/books-list.component.ts` for a full working example using an `effect()`).

## `SigqlService.subscribe()`

The lower-level `Observable<T>` API that `subscriptionResource()` is built on:

```ts
sigql
  .subscribe<{ bookAdded: Book }>({ subscription: BOOK_ADDED_SUBSCRIPTION })
  .subscribe((data) => {
    /* ... */
  });
```

## Writing your own transport

Implement the `SubscriptionTransport` interface and provide it under `SIGQL_SUBSCRIPTION_TRANSPORT`:

```ts
import { Provider } from '@angular/core';
import { Observable } from 'rxjs';
import { SubscriptionTransport, SubscriptionRequest, SIGQL_SUBSCRIPTION_TRANSPORT } from 'sigql';

class MyTransport implements SubscriptionTransport {
  subscribe<T>(request: SubscriptionRequest): Observable<T> {
    // request.query is already a printed string, request.variables/operationName as given.
    // ...
  }
}

export const provideMyTransport = (): Provider[] => [
  { provide: SIGQL_SUBSCRIPTION_TRANSPORT, useValue: new MyTransport() },
];
```
