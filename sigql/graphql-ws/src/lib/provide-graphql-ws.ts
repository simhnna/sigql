import {
  DestroyRef,
  effect,
  inject,
  Injector,
  Provider,
  runInInjectionContext,
  Signal,
  untracked,
} from '@angular/core';
import { createClient, ClientOptions } from 'graphql-ws';
import { SIGQL_SUBSCRIPTION_TRANSPORT } from 'sigql';
import { AuthProbe, GraphqlWsConnection, SubscriptionErrorPolicy } from './connection';
import { GraphqlWsTransport } from './graphql-ws-transport';

export interface GraphqlWsOptions
  extends
    Omit<ClientOptions, 'url' | 'retryAttempts' | 'retryWait' | 'shouldRetry'>,
    SubscriptionErrorPolicy {
  url: ClientOptions['url'];
  /**
   * Called once in an injection context; whenever the returned signal changes, every parked
   * subscription is retried right away (see `GraphqlWsConnection.retry()`). Typically the current
   * auth token, so subscriptions waiting under `onUnauthorized: 'wait'` resume after a refresh:
   * `retryOn: () => inject(AuthService).token`.
   */
  retryOn?: () => Signal<unknown>;
}

/**
 * Provides a graphql-ws based `SIGQL_SUBSCRIPTION_TRANSPORT`, plus the `GraphqlWsConnection` that
 * exposes its state and applies the error policy (`retry`, `classifyError`, `authProbe`,
 * `onUnauthorized`). Reconnecting is done by sigql rather than graphql-ws, so graphql-ws's own
 * `retryAttempts`/`retryWait`/`shouldRetry` options aren't accepted.
 */
export function provideGraphqlWs(options: GraphqlWsOptions): Provider[] {
  return [
    {
      provide: GraphqlWsConnection,
      useFactory: () => {
        const { retry, classifyError, authProbe, onUnauthorized, retryOn, ...clientOptions } =
          options;
        const injector = inject(Injector);
        const client = createClient({ ...clientOptions, retryAttempts: 0 });
        const probe: AuthProbe | undefined =
          authProbe && ((context) => runInInjectionContext(injector, () => authProbe(context)));
        const connection = new GraphqlWsConnection(client, options.url, {
          retry,
          classifyError,
          authProbe: probe,
          onUnauthorized,
        });

        if (retryOn) {
          const trigger = retryOn();
          let initial = true;
          effect(() => {
            trigger();
            if (initial) {
              initial = false;
              return;
            }
            untracked(() => connection.retry());
          });
        }

        inject(DestroyRef).onDestroy(() => {
          connection.dispose();
          client.dispose();
        });
        return connection;
      },
    },
    {
      provide: SIGQL_SUBSCRIPTION_TRANSPORT,
      useFactory: () => {
        const connection = inject(GraphqlWsConnection);
        return new GraphqlWsTransport(connection.client, connection);
      },
    },
  ];
}
