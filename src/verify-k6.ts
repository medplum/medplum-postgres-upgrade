import { program } from 'commander';
import { readFileSync } from 'node:fs';
import type { Client } from 'pg';
import { BlueConnection, connect, GreenConnection } from './db';
import { shutdown } from './utils';

// Verifies that every Communication a `make constant` run created (HTTP 201) exists exactly once on blue and/or green.
// The run's k6 CSV output is the ledger: k6/constant.js attaches each request's identifier system and value as metadata.

type Ledger = {
  file: string;
  system: string;
  acknowledged: Set<string>;
  failed: Map<string, string>;
  start: Date;
  end: Date;
};

type DatabaseResult = {
  database: string;
  found: number;
  missing: string[];
  duplicates: string[];
  unacknowledged: string[];
};

const WINDOW_MARGIN_MS = 5 * 60 * 1000;

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n') {
      row.push(field.endsWith('\r') ? field.slice(0, -1) : field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += c;
    }
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function readLedger(file: string): Ledger {
  const [header, ...rows] = parseCsv(readFileSync(file, 'utf8'));
  const col = (name: string): number => {
    const idx = header.indexOf(name);
    if (idx === -1) {
      throw new Error(`${file}: missing CSV column ${name}`);
    }
    return idx;
  };
  const [metricCol, timeCol, scenarioCol, statusCol, metadataCol] = [
    'metric_name',
    'timestamp',
    'scenario',
    'status',
    'metadata',
  ].map(col);

  const systems = new Set<string>();
  const acknowledged = new Set<string>();
  const failed = new Map<string, string>();
  let first = Infinity;
  let last = -Infinity;
  for (const row of rows) {
    if (row[metricCol] !== 'http_reqs' || row[scenarioCol] !== 'create_comms') {
      continue;
    }
    const metadata = Object.fromEntries(
      row[metadataCol].split('&').map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)])
    );
    if (!metadata.ident || !metadata.ident_system) {
      throw new Error(`${file}: create_comms request without ident metadata; was it written by an older constant.js?`);
    }
    systems.add(metadata.ident_system);
    const time = Number(row[timeCol]) * 1000;
    first = Math.min(first, time);
    last = Math.max(last, time);
    if (row[statusCol] === '201') {
      acknowledged.add(metadata.ident);
    } else {
      failed.set(metadata.ident, row[statusCol]);
    }
  }

  if (systems.size !== 1) {
    throw new Error(`${file}: expected one identifier system, found ${systems.size}: ${[...systems].join(', ')}`);
  }
  return {
    file,
    system: [...systems][0],
    acknowledged,
    failed,
    start: new Date(first - WINDOW_MARGIN_MS),
    end: new Date(last + WINDOW_MARGIN_MS),
  };
}

async function checkDatabase(database: string, client: Client, ledger: Ledger): Promise<DatabaseResult> {
  const results = await client.query<{ content: string }>(
    `SELECT content FROM "Communication"
     WHERE "lastUpdated" BETWEEN $1 AND $2
     AND deleted = false
     AND content::jsonb @> $3::jsonb`,
    [ledger.start.toISOString(), ledger.end.toISOString(), JSON.stringify({ identifier: [{ system: ledger.system }] })]
  );

  const counts = new Map<string, number>();
  for (const { content } of results.rows) {
    const resource = JSON.parse(content) as { identifier?: { system?: string; value?: string }[] };
    const value = resource.identifier?.find((i) => i.system === ledger.system)?.value;
    if (value !== undefined) {
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
  }

  const byNumber = (a: string, b: string): number => Number(a) - Number(b);
  return {
    database,
    found: results.rows.length,
    missing: [...ledger.acknowledged].filter((v) => !counts.has(v)).sort(byNumber),
    duplicates: [...counts].filter(([, n]) => n > 1).map(([v]) => v).sort(byNumber),
    unacknowledged: [...counts.keys()].filter((v) => !ledger.acknowledged.has(v)).sort(byNumber),
  };
}

function preview(values: string[]): string {
  return values.length > 50 ? `${values.slice(0, 50).join(', ')}, ... (${values.length} total)` : values.join(', ');
}

async function main(files: string[], databases: string[]): Promise<boolean> {
  const connections = { blue: BlueConnection, green: GreenConnection };
  const clients: [string, Client][] = [];
  for (const database of databases) {
    if (database !== 'blue' && database !== 'green') {
      throw new Error(`Unknown database: ${database}; expected blue and/or green`);
    }
    clients.push([database, await connect(connections[database])]);
  }

  let ok = true;
  for (const file of files) {
    const ledger = readLedger(file);
    console.log(`\n${file}`);
    console.log(`  identifier system: ${ledger.system}`);
    console.log(`  window: ${ledger.start.toISOString()} to ${ledger.end.toISOString()}`);
    console.log(`  acknowledged (201): ${ledger.acknowledged.size}, failed requests: ${ledger.failed.size}`);
    if (ledger.failed.size) {
      const statuses = new Map<string, number>();
      for (const status of ledger.failed.values()) {
        statuses.set(status, (statuses.get(status) ?? 0) + 1);
      }
      console.log(`  failed by status: ${[...statuses].map(([s, n]) => `${s}=${n}`).join(', ')} (status 0 = no response)`);
    }

    const results = await Promise.all(clients.map(([database, client]) => checkDatabase(database, client, ledger)));
    console.table(
      results.map((r) => ({
        database: r.database,
        found: r.found,
        missing: r.missing.length,
        duplicates: r.duplicates.length,
        unacknowledged: r.unacknowledged.length,
      }))
    );
    for (const r of results) {
      if (r.missing.length) {
        ok = false;
        console.log(`  ${r.database} MISSING acknowledged values: ${preview(r.missing)}`);
      }
      if (r.duplicates.length) {
        ok = false;
        console.log(`  ${r.database} DUPLICATE values: ${preview(r.duplicates)}`);
      }
      if (r.unacknowledged.length) {
        // A request can fail client-side (e.g. timeout) after the server committed it; not a loss
        console.log(`  ${r.database} present but not acknowledged to k6: ${preview(r.unacknowledged)}`);
      }
    }
  }
  return ok;
}

if (require.main === module) {
  program
    .argument('<csv...>', 'k6 CSV output of one or more `make constant` runs')
    .option('--databases <names>', 'comma-separated databases that must contain every acknowledged value', 'blue,green')
    .parse(process.argv);
  const { databases } = program.opts<{ databases: string }>();

  main(program.args, databases.split(','))
    .then((ok) => {
      console.log(ok ? '\nOK: every acknowledged Communication is present exactly once' : '\nFAILED');
      process.exitCode = ok ? 0 : 1;
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(shutdown);
}
