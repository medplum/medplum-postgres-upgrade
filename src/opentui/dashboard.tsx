import { bold, createCliRenderer, TextTableRenderable } from '@opentui/core';
import type { CliRenderer, TextChunk, TextTableContent } from '@opentui/core';
import { createRoot, extend, useKeyboard, useRenderer } from '@opentui/react';
import type { BoxProps } from '@opentui/react';
import type { Client, QueryResultRow } from 'pg';
import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { createRequire } from 'node:module';
import type * as DbModule from '../db';

// This dashboard is an ES module (src/opentui/package.json) because @opentui/core uses top-level await. ../db is
// CommonJS, and Node exposes a CommonJS module's exports to ES module imports only as a default export, so load it with
// require instead.
const db = createRequire(import.meta.url)('../db') as typeof DbModule;
const {
  BlueConnection,
  connect,
  ConnectionSummaryColumns,
  disconnectAll,
  getConnectionSummary,
  getPgBouncerDatabases,
  getPgBouncerPools,
  getReplicationLag,
  GreenConnection,
  PgbouncerConnection,
  PgBouncerDatabasesColumns,
  PgBouncerPoolsColumns,
  ReplicationLagColumns,
} = db;

// TextTable is a core renderable without a built-in React element; register it as <text-table>.
declare module '@opentui/react' {
  interface OpenTUIComponents {
    'text-table': typeof TextTableRenderable;
  }
}
extend({ 'text-table': TextTableRenderable });

const MAX_ERRORS = 6;

type Query = (client: Client) => Promise<QueryResultRow[]>;
type ErrorHandler = (source: string, err: unknown) => void;

/**
 * Formats an age compactly: 42s, 4m05s, 2h07m, 3d04h.
 * @param seconds - Age in seconds; null renders as blank.
 * @returns The formatted age.
 */
function formatAge(seconds: number | null): string {
  if (seconds === null) {
    return '';
  }
  // now() is this statement's start, so activity that began after it yields a small negative age
  const s = Math.max(0, seconds);
  const pad = (n: number): string => String(n).padStart(2, '0');
  if (s < 60) {
    return `${s}s`;
  }
  if (s < 3600) {
    return `${Math.floor(s / 60)}m${pad(s % 60)}s`;
  }
  if (s < 86400) {
    return `${Math.floor(s / 3600)}h${pad(Math.floor(s / 60) % 60)}m`;
  }
  return `${Math.floor(s / 86400)}d${pad(Math.floor(s / 3600) % 24)}h`;
}

// Module-level so their identities are stable across renders (usePolledTable depends on them).
const queryConnections: Query = async (client) =>
  (await getConnectionSummary(client)).rows.map((row: DbModule.ConnectionSummaryRow) => ({
    pid: row.pid,
    usename: row.usename,
    app: row.app,
    state: row.state,
    conn: formatAge(row.conn_secs),
    xact: formatAge(row.xact_secs),
    query_age: formatAge(row.query_secs),
    state_age: formatAge(row.state_secs),
    wait: row.wait,
    query: row.query,
  }));
const queryReplicationLag: Query = async (client) => (await getReplicationLag(client)).rows;
const queryPgBouncerDatabases: Query = async (client) => (await getPgBouncerDatabases(client)).rows;
const queryPgBouncerPools: Query = async (client) => (await getPgBouncerPools(client)).rows;

function toTableContent(columns: readonly string[], rows: QueryResultRow[]): TextTableContent {
  return [
    columns.map((column) => [bold(column)]),
    ...rows.map((row) =>
      Object.values(row).map((value): TextChunk[] => [
        { __isChunk: true, text: value === undefined || value === null ? 'null' : String(value) },
      ])
    ),
  ];
}

/**
 * Runs `query` every `intervalMs` after the previous run settles, so slow queries never overlap.
 * @param title - Panel title, used as the error source.
 * @param client - Client to query.
 * @param columns - Header row.
 * @param query - Query to poll; must be stable across renders.
 * @param intervalMs - Delay between the end of one run and the start of the next.
 * @param onError - Receives query failures; must be stable across renders.
 * @returns The latest table content, header first.
 */
function usePolledTable(
  title: string,
  client: Client,
  columns: readonly string[],
  query: Query,
  intervalMs: number,
  onError: ErrorHandler
): TextTableContent {
  const [content, setContent] = useState<TextTableContent>(() => toTableContent(columns, []));

  useEffect(() => {
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    const poll = async (): Promise<void> => {
      try {
        const rows = await query(client);
        if (!stopped) {
          setContent(toTableContent(columns, rows));
        }
      } catch (err) {
        if (!stopped) {
          onError(title, err);
        }
      }
      if (!stopped) {
        timer = setTimeout(poll, intervalMs);
      }
    };
    poll().catch((err: unknown) => onError(title, err));
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [title, client, columns, query, intervalMs, onError]);

  return content;
}

type TablePanelProps = {
  title: string;
  client: Client;
  columns: readonly string[];
  query: Query;
  intervalMs: number;
  onError: ErrorHandler;
  style?: BoxProps['style'];
};

function TablePanel({ title, client, columns, query, intervalMs, onError, style }: TablePanelProps): ReactNode {
  const content = usePolledTable(title, client, columns, query, intervalMs, onError);
  return (
    <box title={title} border overflow="hidden" style={style}>
      <text-table
        content={content}
        border={false}
        outerBorder={false}
        columnGap={2}
        wrapMode="none"
        columnWidthMode="content"
        selectable={false}
      />
    </box>
  );
}

// Equal-width side-by-side panels that fill the remaining height.
const connectionPanelStyle: BoxProps['style'] = { flexGrow: 1, flexBasis: 0 };
// Panels sized to their content.
const fixedPanelStyle: BoxProps['style'] = { flexShrink: 0 };

function shutdown(renderer: CliRenderer): void {
  renderer.destroy();
  disconnectAll()
    .catch(() => undefined)
    .finally(() => process.exit(0));
}

type AppProps = { blue: Client; green: Client; pgbouncer: Client };

function App({ blue, green, pgbouncer }: AppProps): ReactNode {
  const renderer = useRenderer();
  const [errors, setErrors] = useState<string[]>([]);

  const onError = useCallback<ErrorHandler>((source, err) => {
    const time = new Date().toISOString().slice(11, 19);
    const message = err instanceof Error ? err.message : String(err);
    setErrors((prev) => [`${time} ${source}: ${message}`, ...prev].slice(0, MAX_ERRORS));
  }, []);

  useKeyboard((key) => {
    if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
      shutdown(renderer);
    }
  });

  return (
    <box flexDirection="column" width="100%" height="100%">
      <box flexDirection="row" flexGrow={1}>
        <TablePanel
          title="Blue connections"
          client={blue}
          columns={ConnectionSummaryColumns}
          query={queryConnections}
          intervalMs={1500}
          onError={onError}
          style={connectionPanelStyle}
        />
        <TablePanel
          title="Green connections"
          client={green}
          columns={ConnectionSummaryColumns}
          query={queryConnections}
          intervalMs={1500}
          onError={onError}
          style={connectionPanelStyle}
        />
      </box>
      <TablePanel
        title="Replication lag"
        client={blue}
        columns={ReplicationLagColumns}
        query={queryReplicationLag}
        intervalMs={1300}
        onError={onError}
        style={fixedPanelStyle}
      />
      <TablePanel
        title="PgBouncer databases"
        client={pgbouncer}
        columns={PgBouncerDatabasesColumns}
        query={queryPgBouncerDatabases}
        intervalMs={1100}
        onError={onError}
        style={fixedPanelStyle}
      />
      <TablePanel
        title="PgBouncer pools"
        client={pgbouncer}
        columns={PgBouncerPoolsColumns}
        query={queryPgBouncerPools}
        intervalMs={1100}
        onError={onError}
        style={fixedPanelStyle}
      />
      <box title="Errors (Esc to quit)" border height={MAX_ERRORS + 2} flexShrink={0}>
        <text>{errors.join('\n')}</text>
      </box>
    </box>
  );
}

async function main(): Promise<void> {
  const [blue, green, pgbouncer] = await Promise.all([
    connect(BlueConnection),
    connect(GreenConnection),
    connect(PgbouncerConnection),
  ]);
  const renderer = await createCliRenderer({ exitOnCtrlC: false });
  createRoot(renderer).render(<App blue={blue} green={green} pgbouncer={pgbouncer} />);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
