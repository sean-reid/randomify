import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';

/** A one-row, one-column result: `value` in text format under `column`. */
export interface Row {
  column: string;
  value: string;
  /** Type OID of the column (default 25, text). */
  oid?: number;
}

/** How the fake answers a statement. */
export type Reply = 'ok' | 'drop' | 'reset' | 'hang' | 'error' | Row | { delayMs: number };

/** Type OID of a Postgres boolean. */
export const BOOL_OID = 16;

export interface FakeServer {
  url: string;
  connections: number;
  /** Connections still open. */
  readonly open: number;
  /** Simple-protocol statements received, tagged with the connection index. */
  queries: { conn: number; sql: string }[];
  /** Startup parameters (user, database, options, ...) sent by each connection, in order. */
  startups: Record<string, string>[];
  /** Send a TCP reset on every open connection. */
  resetAll(): void;
  /** Send a TCP reset on one connection, by its index. */
  reset(conn: number): void;
  close(): Promise<void>;
}

function message(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, 'ascii');
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

const authOk = message('R', Buffer.from([0, 0, 0, 0]));
const readyForQuery = message('Z', Buffer.from('I'));
const commandComplete = message('C', Buffer.from('SELECT 0\0'));
const parseComplete = message('1', Buffer.alloc(0));
const bindComplete = message('2', Buffer.alloc(0));
const noData = message('n', Buffer.alloc(0));
const syntaxError = message(
  'E',
  Buffer.from('SERROR\0C42601\0Msyntax error at or near "SELEC"\0\0', 'ascii'),
);

/** RowDescription, DataRow and CommandComplete for a one-row, one-column result. */
function singleRow({ column, value, oid = 25 }: Row): Buffer[] {
  const field = Buffer.alloc(18);
  field.writeInt32BE(0, 0);
  field.writeInt16BE(0, 4);
  field.writeInt32BE(oid, 6);
  field.writeInt16BE(-1, 10);
  field.writeInt32BE(-1, 12);
  field.writeInt16BE(0, 16);
  const count = Buffer.alloc(2);
  count.writeInt16BE(1, 0);
  const description = message('T', Buffer.concat([count, Buffer.from(`${column}\0`), field]));
  const data = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeInt32BE(data.length, 0);
  const row = message('D', Buffer.concat([count, length, data]));
  return [description, row, message('C', Buffer.from('SELECT 1\0'))];
}

/**
 * A Postgres wire-protocol server just complete enough for node-postgres to
 * connect and run simple-protocol statements, answering each one as `reply`
 * says (over the simple or the extended protocol): succeed, succeed after a delay, answer with a one-row value, close the
 * socket, reset it, never answer, or return a syntax error.
 */
export async function startFakeServer(
  reply: (conn: number, sql: string) => Reply,
  onConnect: (conn: number) => 'ok' | 'silent' = () => 'ok',
): Promise<FakeServer> {
  const sockets = new Set<Socket>();
  const byConn = new Map<number, Socket>();
  const state: FakeServer = {
    url: '',
    connections: 0,
    get open() {
      return sockets.size;
    },
    queries: [],
    startups: [],
    resetAll: () => {
      for (const s of sockets) s.resetAndDestroy();
    },
    reset: (conn) => {
      byConn.get(conn)?.resetAndDestroy();
    },
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
  const server: Server = createServer((socket) => {
    const conn = state.connections++;
    sockets.add(socket);
    byConn.set(conn, socket);
    socket.on('close', () => {
      sockets.delete(socket);
      byConn.delete(conn);
    });
    socket.on('error', () => {});
    const silent = onConnect(conn) === 'silent';
    let buffer = Buffer.alloc(0);
    let started = false;
    let pending:
      { sql: string; action: Reply | undefined; executed: Promise<void> | undefined } | undefined;
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (!started) {
          if (buffer.length < 4) return;
          const len = buffer.readInt32BE(0);
          if (buffer.length < len) return;
          const fields = buffer
            .subarray(8, len - 1)
            .toString()
            .split('\0');
          const params: Record<string, string> = {};
          for (let i = 0; i + 1 < fields.length; i += 2) params[fields[i]!] = fields[i + 1]!;
          state.startups.push(params);
          buffer = buffer.subarray(len);
          started = true;
          if (!silent) socket.write(Buffer.concat([authOk, readyForQuery]));
          continue;
        }
        if (buffer.length < 5) return;
        const type = String.fromCharCode(buffer[0]!);
        const len = buffer.readInt32BE(1);
        if (buffer.length < len + 1) return;
        const body = buffer.subarray(5, len + 1);
        buffer = buffer.subarray(len + 1);
        if (type === 'X') {
          socket.end();
          return;
        }
        if (type === 'P' || type === 'B' || type === 'D' || type === 'E' || type === 'S') {
          if (type === 'P') {
            const sql = body.subarray(body.indexOf(0) + 1, body.indexOf(0, body.indexOf(0) + 1));
            pending = { sql: sql.toString(), action: undefined, executed: undefined };
            state.queries.push({ conn, sql: pending.sql });
            pending.action = reply(conn, pending.sql);
            if (pending.action === 'drop') return void socket.destroy();
            if (pending.action === 'reset') return void socket.resetAndDestroy();
          }
          if (pending === undefined || pending.action === 'hang') continue;
          const action = pending.action;
          const isRow = typeof action === 'object' && 'column' in action;
          if (type === 'P') socket.write(action === 'error' ? syntaxError : parseComplete);
          else if (action === 'error') {
            if (type === 'S') socket.write(readyForQuery);
          } else if (type === 'B') socket.write(bindComplete);
          else if (type === 'D') socket.write(isRow ? singleRow(action)[0]! : noData);
          else if (type === 'E' && typeof action === 'object' && 'delayMs' in action) {
            pending.executed = new Promise((resolve) =>
              setTimeout(() => {
                socket.write(commandComplete);
                resolve();
              }, action.delayMs),
            );
          } else if (type === 'E')
            socket.write(isRow ? Buffer.concat(singleRow(action).slice(1)) : commandComplete);
          else void (pending.executed ?? Promise.resolve()).then(() => socket.write(readyForQuery));
          continue;
        }
        if (type !== 'Q') continue;
        const sql = body.subarray(0, body.length - 1).toString();
        state.queries.push({ conn, sql });
        const action = reply(conn, sql);
        if (action === 'drop') {
          socket.destroy();
          return;
        }
        if (action === 'reset') {
          socket.resetAndDestroy();
          return;
        }
        if (action === 'hang') continue;
        if (typeof action === 'object' && 'delayMs' in action) {
          setTimeout(
            () => socket.write(Buffer.concat([commandComplete, readyForQuery])),
            action.delayMs,
          );
          continue;
        }
        if (typeof action === 'object') {
          socket.write(Buffer.concat([...singleRow(action), readyForQuery]));
          continue;
        }
        socket.write(
          Buffer.concat([action === 'error' ? syntaxError : commandComplete, readyForQuery]),
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  state.url = `postgres://user:pass@127.0.0.1:${port}/db`;
  return state;
}
