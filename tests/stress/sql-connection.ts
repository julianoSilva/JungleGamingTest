import { Client, type QueryResult, type QueryResultRow } from 'pg';

// Keep the harness's explicit BEGIN/ROLLBACK checkpoints on one connection.
// Concurrent scenario observers queue here instead of relying on pg's deprecated
// implicit queuing of overlapping Client.query calls.
export class SqlConnection {
  private readonly client: Client;
  private tail: Promise<void> = Promise.resolve();
  constructor(connectionString: string, private readonly signal?: AbortSignal) {
    this.client = new Client({ connectionString, connectionTimeoutMillis: 3000, query_timeout: 15_000 });
    this.client.on('error', () => {});
  }
  connect() { return this.client.connect(); }
  query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>> {
    const result = this.tail.then(() => { this.signal?.throwIfAborted(); return this.client.query<R>(text, values); });
    this.tail = result.then(() => {}, () => {}); return result;
  }
  async end() { await this.tail; await this.client.end(); }
}
