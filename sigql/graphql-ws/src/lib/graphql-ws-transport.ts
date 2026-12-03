import { Observable } from 'rxjs';
import type { Client } from 'graphql-ws';
import { GraphQLError, SigqlError, SubscriptionRequest, SubscriptionTransport } from 'sigql';
import type { GraphqlWsConnection } from './connection';

/**
 * Adapts a graphql-ws `Client` to sigql's `SubscriptionTransport`. With a `GraphqlWsConnection`,
 * errors go through its policy (retry, wait for re-authentication, or error out); without one,
 * every error is passed straight to the subscriber.
 */
export class GraphqlWsTransport implements SubscriptionTransport {
  constructor(
    private readonly client: Client,
    private readonly connection?: GraphqlWsConnection,
  ) {}

  subscribe<T>(request: SubscriptionRequest): Observable<T> {
    const payload = {
      query: request.query,
      variables: request.variables,
      operationName: request.operationName,
    };
    const connection = this.connection;

    return new Observable<T>((subscriber) => {
      let dispose: (() => void) | undefined;
      let cancelParked: (() => void) | undefined;
      // Bumped whenever the current graphql-ws subscription is abandoned, so its late callbacks
      // (disposing one completes its sink) don't reach the subscriber.
      let attempt = 0;

      const fail = (error: SigqlError) => {
        attempt++;
        const d = dispose;
        dispose = undefined;
        d?.();
        if (!connection) {
          subscriber.error(error);
          return;
        }
        cancelParked = connection.handleError(error, parked);
      };

      const start = () => {
        cancelParked = undefined;
        const current = ++attempt;
        dispose = this.client.subscribe<T>(payload, {
          next: (msg) => {
            if (current !== attempt) return;
            if (msg.errors?.length) {
              fail(new SigqlError(msg.errors as unknown as GraphQLError[]));
              return;
            }
            connection?.reportData();
            subscriber.next(msg.data as T);
          },
          error: (err) => {
            if (current !== attempt) return;
            fail(
              Array.isArray(err)
                ? new SigqlError(err as unknown as GraphQLError[])
                : new SigqlError([], err as Error | undefined),
            );
          },
          complete: () => {
            if (current !== attempt) return;
            subscriber.complete();
          },
        });
      };

      const parked = { resume: start, fail: (error: SigqlError) => subscriber.error(error) };

      if (connection) cancelParked = connection.start(parked);
      else start();

      return () => {
        attempt++;
        cancelParked?.();
        dispose?.();
      };
    });
  }
}
