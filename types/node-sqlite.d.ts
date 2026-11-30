// Minimal typings for the Node 22+ built-in SQLite module.
// @types/node 20 predates `node:sqlite`; the runtime support is present in Node 24.
declare module 'node:sqlite' {
  type SQLOutputValue = string | number | bigint | null | Uint8Array;

  interface StatementSync {
    run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
    get(...params: unknown[]): Record<string, SQLOutputValue> | undefined;
    all(...params: unknown[]): Array<Record<string, SQLOutputValue>>;
  }

  class DatabaseSync {
    constructor(path: string, options?: { open?: boolean; readOnly?: boolean });
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }
}
