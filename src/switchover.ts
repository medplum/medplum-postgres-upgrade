import { InvalidArgumentError, Option, program } from 'commander';
import { lookup } from 'node:dns/promises';
import { NodeSSH } from 'node-ssh';
import type { Client } from 'pg';
import format from 'pg-format';
import {
  BlueConnection,
  checkDataEquivalency,
  connect,
  getReplicationLagForSlot,
  getSequenceLast,
  GreenConnection,
  pauseDatabase,
  PgbouncerConnection,
  ProxyConnection,
  resumeDatabase,
  sleep,
} from './db';
import { DRY_RUN_PREFIX, equivalencyStartOption, prefix, shutdown, yesOrNo } from './utils';

type CutoverParams = {
  dbName: 'medplum';
  replicationSlotName: 'my_replication_slot';
  pgbouncerClient: Client;
  proxyClient: Client;
  blueClient: Client;
  greenClient: Client;
  dryRun: boolean;
  resourceMinimums: { Patient: number };
  equivalencyStart: string;
  allowedDirectClients: string[];
  maxPrecheckLagBytes: number;
  replicationWaitMs: number;
};

let ssh: NodeSSH | undefined;

export async function cutover({
  dbName,
  replicationSlotName,
  pgbouncerClient,
  proxyClient,
  blueClient,
  greenClient,
  dryRun,
  resourceMinimums,
  equivalencyStart,
  allowedDirectClients,
  maxPrecheckLagBytes,
  replicationWaitMs,
}: CutoverParams): Promise<boolean> {
  ssh = new NodeSSH();

  console.log('\nSSHing onto PgBouncer server...');
  await ssh.connect({
    host: PgbouncerConnection.host,
    username: 'ubuntu',
    privateKeyPath: '/home/ubuntu/.ssh/pgbouncer_key',
  });
  console.log('SSH connected');

  console.log('\nChecking preconditions...\n');
  let isPrecheck = true;

  const medplumDB = await getMedplumDatabase({ pgbouncerClient });
  console.log();
  if (medplumDB.host !== blueClient.host) {
    throw new Error('medplum database host is not blue: ' + medplumDB.host);
  } else {
    console.log(`PgBouncer medplum database is connected to blue: ${blueClient.host}`);
  }

  if (medplumDB.paused !== 0) {
    throw new Error('medplum database is already paused: ' + medplumDB.paused);
  } else {
    console.log('PgBouncer medplum database is not paused');
  }

  if (medplumDB.pool_mode !== 'transaction') {
    throw new Error('medplum database pool_mode is not "transaction": ' + medplumDB.pool_mode);
  } else {
    console.log('PgBouncer medplum database pool_mode is "transaction"');
  }

  await checkServerVersions({ blueClient, greenClient, proxyClient, proxying: 'blue' });
  await checkBlueClients({ blueClient, allowedDirectClients });

  console.log();
  for (const [label, client] of [
    ['blue', blueClient],
    ['green', greenClient],
  ] as [string, Client][]) {
    const patientCount = await client.query('SELECT COUNT(*) FROM "Patient"');
    if (patientCount.rows[0].count < resourceMinimums.Patient) {
      throw new Error(`${label} database does NOT have enough Patient resources: ${JSON.stringify(patientCount.rows)}`);
    } else {
      console.log(`${label} database has enough Patient resources: ${patientCount.rows[0].count}`);
    }
  }

  console.log();
  await checkDataEquivalency({
    tableName: 'AuditEvent',
    startTimestamp: equivalencyStart,
    blueClient,
    greenClient,
  });

  await waitForPrecheckLag({ client: blueClient, replicationSlotName, maxLagBytes: maxPrecheckLagBytes });

  const precheckSequnceInfo = await synchronizeSequences({ blueClient, greenClient, isPrecheck, dryRun });
  console.log('\ngreen column largest values are lower than or equal to their blue sequence last values');
  console.table(precheckSequnceInfo);

  console.log('\nChecking PgBouncer process status and accessibility...');
  await updatePgBouncerConfigAndReload({
    ssh,
    pgbouncerClient,
    newTarget: 'green',
    isPrecheck,
    dryRun,
  });
  console.log('PgBouncer server and process is running and accessible');

  if (!(await yesOrNo(`\ndryRun=${dryRun}\nPrecondition checks passed. Begin cutover?`))) {
    process.exit(0);
  }

  isPrecheck = false;
  console.log('\nBeginning cutover...\n');

  await checkServerVersions({ blueClient, greenClient, proxyClient, proxying: 'blue' });
  await checkBlueClients({ blueClient, allowedDirectClients });

  await pauseDatabase({ pgbouncerClient, dbName, dryRun });

  const promises: Promise<any>[] = [];
  try {
    promises.push(waitForReplication({ client: blueClient, replicationSlotName, waitMs: replicationWaitMs }));
  } catch (err) {
    console.error('Error initializing waitForReplication:', err);
    await resumeDatabase({ pgbouncerClient, dbName, dryRun });
    return false;
  }

  try {
    promises.push(synchronizeSequences({ blueClient, greenClient, isPrecheck, dryRun }));
  } catch (err) {
    console.error('Error initializing synchronizeSequences:', err);
    await resumeDatabase({ pgbouncerClient, dbName, dryRun });
    return false;
  }

  try {
    await Promise.all(promises);
  } catch (err) {
    console.error('Error waiting for replication and sequence synchronization:', err);
    await resumeDatabase({ pgbouncerClient, dbName, dryRun });
    return false;
  }

  try {
    await updatePgBouncerConfigAndReload({
      ssh,
      pgbouncerClient,
      newTarget: 'green',
      isPrecheck,
      dryRun,
    });
  } catch (err) {
    console.error('Error updating PgBouncer config:', err);
    await resumeDatabase({ pgbouncerClient, dbName, dryRun });
    return false;
  }

  await resumeDatabase({ pgbouncerClient, dbName, dryRun });

  await checkServerVersions({ blueClient, greenClient, proxyClient, proxying: dryRun ? 'blue' : 'green' });

  return true;
}

type SequenceInfo = {
  sequence: string;
  table: string | null;
  column: string | null;
  blueSequenceLastValue: number | null;
  largestBlue: number | null;
  largestGreen: number | null;
};
type SequenceOwner = { schemaname: string; tablename: string; columnname: string };
type SynchronizeSequencesParams = { blueClient: Client; greenClient: Client; isPrecheck: boolean; dryRun: boolean };
async function synchronizeSequences({
  blueClient,
  greenClient,
  isPrecheck,
  dryRun,
}: SynchronizeSequencesParams): Promise<SequenceInfo[]> {
  const blueLastValues = await getSequenceLast(blueClient);

  const sequenceInfo = await Promise.all(
    blueLastValues.rows.map(async (row): Promise<SequenceInfo> => {
      const sequence = format('%I.%I', row.schemaname, row.sequencename);
      if (!row.readable) {
        throw new Error(`Missing SELECT/USAGE privilege on sequence ${sequence}; cannot read its last value`);
      }

      // serial, identity, and OWNED BY sequences have exactly one owning column; unowned sequences have none
      const owners = await blueClient.query<SequenceOwner>(
        `SELECT n.nspname AS schemaname, c.relname AS tablename, a.attname AS columnname
         FROM   pg_depend d
         JOIN   pg_class c ON c.oid = d.refobjid
         JOIN   pg_namespace n ON n.oid = c.relnamespace
         JOIN   pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
         WHERE  d.classid = 'pg_class'::regclass
         AND    d.objid = $1::regclass
         AND    d.refclassid = 'pg_class'::regclass
         AND    d.refobjsubid > 0`,
        [sequence]
      );
      if (owners.rows.length > 1) {
        throw new Error(`Expected at most one column owning sequence ${sequence} but got ` + JSON.stringify(owners.rows));
      }

      const owner = owners.rows[0];
      if (!owner) {
        return {
          sequence,
          table: null,
          column: null,
          blueSequenceLastValue: row.last_value,
          largestBlue: null,
          largestGreen: null,
        };
      }

      // MAX() yields one row (NULL) for an empty table and ignores NULLs, unlike ORDER BY ... DESC LIMIT 1
      const maxQuery = format('SELECT MAX(%I) AS max FROM %I.%I', owner.columnname, owner.schemaname, owner.tablename);
      const [largestBlue, largestGreen] = await Promise.all(
        [blueClient, greenClient].map(async (client) => {
          const result = await client.query<{ max: string | number | null }>(maxQuery);
          const max = result.rows[0].max;
          return max === null ? null : parseInt(max.toString(), 10);
        })
      );

      return {
        sequence,
        table: owner.tablename,
        column: owner.columnname,
        blueSequenceLastValue: row.last_value,
        largestBlue,
        largestGreen,
      };
    })
  );

  const errors = sequenceInfo
    .filter(
      ({ blueSequenceLastValue, largestGreen }) =>
        blueSequenceLastValue !== null && largestGreen !== null && largestGreen > blueSequenceLastValue
    )
    .map(
      (info) =>
        `Green ${info.table}.${info.column} has larger value than blue sequence ${info.sequence}: ${info.largestGreen} > ${info.blueSequenceLastValue}`
    );

  if (errors.length) {
    throw new Error('Sequence synchronization errors: ' + errors.join('\n'));
  }

  if (isPrecheck) {
    return sequenceInfo;
  }

  console.log('Synchronizing sequences...');
  const updates = await Promise.all(
    sequenceInfo.map(async ({ sequence, blueSequenceLastValue }) => {
      if (blueSequenceLastValue === null) {
        // never used on blue; green only receives replicated writes, so its copy is equally untouched
        return `Skipped sequence never used on blue: ${sequence}`;
      }

      const query = 'SELECT setval($1, $2)';
      const values = [sequence, blueSequenceLastValue.toString()];
      if (dryRun) {
        console.log(DRY_RUN_PREFIX + `Would execute query on green: ${query} with values ${values}`);
        return `Updated sequence ${sequence}: ${values[1]}`;
      }

      const result = await greenClient.query<{ setval: string }>(query, values);
      return `Updated sequence ${sequence}: ${result.rows[0].setval}`;
    })
  );

  for (const update of updates) {
    console.log(prefix(dryRun) + update);
  }
  return sequenceInfo;
}

const PRECHECK_LAG_TIMEOUT_MS = 60_000;

type WaitForPrecheckLagParams = { client: Client; replicationSlotName: string; maxLagBytes: number };

/**
 * Waits for replication lag to drop to the precheck threshold. While traffic flows, lag never reaches 0: blue keeps
 * writing WAL and green only reports its progress periodically, so this only gates on replication being healthy and
 * close to caught up. The in-pause wait is what requires lag to reach 0.
 * @param params - The parameters.
 * @param params.client - Connection to blue.
 * @param params.replicationSlotName - The logical replication slot green's subscription uses.
 * @param params.maxLagBytes - Lag, in bytes, at or below which to proceed.
 */
async function waitForPrecheckLag({ client, replicationSlotName, maxLagBytes }: WaitForPrecheckLagParams): Promise<void> {
  const start = Date.now();
  for (;;) {
    const diffBytes = await getReplicationLagForSlot(client, replicationSlotName);
    if (diffBytes <= maxLagBytes) {
      console.log(`\nReplication lag is low enough to proceed: ${diffBytes} bytes (max ${maxLagBytes})`);
      return;
    }
    if (Date.now() - start >= PRECHECK_LAG_TIMEOUT_MS) {
      throw new Error(
        `Replication lag stayed above ${maxLagBytes} bytes for ${PRECHECK_LAG_TIMEOUT_MS / 1000} s; last: ${diffBytes} bytes`
      );
    }
    console.log(`Replication lag ${diffBytes} bytes is above ${maxLagBytes}; waiting...`);
    await sleep(1000);
  }
}

type WaitForReplicationParams = { client: Client; replicationSlotName: string; waitMs: number };
async function waitForReplication({ client, replicationSlotName, waitMs }: WaitForReplicationParams): Promise<void> {
  console.log(`Waiting up to ${waitMs} ms for replication lag to reach 0...`);
  const start = Date.now();
  for (;;) {
    const diffBytes = await getReplicationLagForSlot(client, replicationSlotName);
    const elapsed = Date.now() - start;
    if (diffBytes <= 0) {
      console.log(`Replication lag converged in ${elapsed} ms`);
      return;
    }

    console.log(`Replication lag: ${diffBytes} bytes after ${elapsed} ms`);
    if (elapsed >= waitMs) {
      throw new Error(`Replication lag did not reach 0 within ${waitMs} ms. Last diff_bytes: ${diffBytes}`);
    }

    await sleep(50);
  }
}

const configPath = '/etc/pgbouncer/pgbouncer.ini';
const PgBouncerConfigPaths = {
  green: '/etc/pgbouncer/green.pgbouncer.ini',
  blue: '/etc/pgbouncer/blue.pgbouncer.ini',
};
const TargetHosts = {
  green: GreenConnection.host,
  blue: BlueConnection.host,
};

type PgBouncerIni = { databases: Map<string, string>; settings: string[] };

/**
 * Splits a PgBouncer config into its [databases] entries and every other meaningful line: section headers, settings,
 * and %include lines. Comments, blank lines, and whitespace around `=` are ignored.
 * @param text - The config file contents.
 * @returns The database entries by name, and the remaining lines sorted for order-insensitive comparison.
 */
function parsePgBouncerIni(text: string): PgBouncerIni {
  const databases = new Map<string, string>();
  const settings: string[] = [];
  let section = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) {
      continue;
    }
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      section = header[1].trim().toLowerCase();
      if (section !== 'databases') {
        settings.push(`[${section}]`);
      }
    } else if (section === 'databases' && !line.startsWith('%include')) {
      const eq = line.indexOf('=');
      databases.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
    } else {
      settings.push(line.replace(/\s*=\s*/, ' = '));
    }
  }
  return { databases, settings: settings.sort() };
}

async function readRemoteFile(ssh: NodeSSH, path: string): Promise<string> {
  const { stdout, stderr, code } = await ssh.execCommand(`sudo cat ${path}`);
  if (code !== 0) {
    throw new Error(`Error reading ${path} on PgBouncer: ${stderr}`);
  }
  return stdout;
}

/**
 * Verifies the config the cutover will switch to can replace the current one. PgBouncer rejects a reload whose config
 * lacks the [pgbouncer] section, logging an error but keeping the old config, so the switch would silently not happen;
 * any other difference outside [databases] would change PgBouncer's behavior mid-cutover.
 * @param ssh - SSH connection to the PgBouncer server.
 * @param newTarget - The database the new config should route `medplum` to.
 */
async function checkNewPgBouncerConfig(ssh: NodeSSH, newTarget: 'green' | 'blue'): Promise<void> {
  const newConfigPath = PgBouncerConfigPaths[newTarget];
  const [currentText, newText] = await Promise.all([readRemoteFile(ssh, configPath), readRemoteFile(ssh, newConfigPath)]);
  console.log(`New PgBouncer config ${newConfigPath}:\n${newText}`);

  const current = parsePgBouncerIni(currentText);
  const next = parsePgBouncerIni(newText);
  const onlyCurrent = current.settings.filter((s) => !next.settings.includes(s));
  const onlyNext = next.settings.filter((s) => !current.settings.includes(s));
  if (onlyCurrent.length || onlyNext.length) {
    throw new Error(
      `${newConfigPath} must match ${configPath} outside [databases]` +
        (onlyCurrent.length ? `\n  only in ${configPath}:\n    ${onlyCurrent.join('\n    ')}` : '') +
        (onlyNext.length ? `\n  only in ${newConfigPath}:\n    ${onlyNext.join('\n    ')}` : '')
    );
  }

  const medplumHost = /(?:^|\s)host=(\S+)/.exec(next.databases.get('medplum') ?? '')?.[1];
  if (medplumHost !== TargetHosts[newTarget]) {
    throw new Error(
      `${newConfigPath} must route medplum to ${newTarget} (${TargetHosts[newTarget]}), but its host is ${medplumHost}`
    );
  }
  console.log(`${newConfigPath} matches ${configPath} outside [databases] and routes medplum to ${newTarget}`);
}

type CheckBlueClientsParams = { blueClient: Client; allowedDirectClients: string[] };

/**
 * Verifies every client connected to blue goes through PgBouncer, apart from the jumpbox, replication, and addresses
 * explicitly allowed. A client connected directly to blue would keep using blue after the cutover, and anything it
 * writes there would never reach green.
 * @param params - The parameters.
 * @param params.blueClient - Connection to blue.
 * @param params.allowedDirectClients - Addresses confirmed safe to leave connected directly to blue.
 */
async function checkBlueClients({ blueClient, allowedDirectClients }: CheckBlueClientsParams): Promise<void> {
  const pgbouncerAddresses = (await lookup(PgbouncerConnection.host, { all: true })).map((a) => a.address);
  const jumpbox = (await blueClient.query<{ addr: string }>('SELECT host(inet_client_addr()) AS addr')).rows[0].addr;
  const allowed = new Set([...pgbouncerAddresses, jumpbox, ...allowedDirectClients]);

  // walsenders (green's subscription) are not client backends; null addresses are local RDS processes
  const clients = await blueClient.query<{
    client_addr: string;
    usename: string;
    application_name: string;
    connections: number;
  }>(
    `SELECT host(client_addr) AS client_addr, usename, application_name, count(*)::int AS connections
     FROM pg_stat_activity
     WHERE backend_type = 'client backend' AND client_addr IS NOT NULL AND usename <> 'rdsadmin'
     GROUP BY 1, 2, 3
     ORDER BY 1, 2, 3`
  );
  const direct = clients.rows.filter((row) => !allowed.has(row.client_addr));
  if (direct.length) {
    console.table(direct);
    throw new Error(
      `Blue has client connections that bypass PgBouncer (${pgbouncerAddresses.join(', ')}) and the jumpbox (${jumpbox}). ` +
        'They would keep using blue after the cutover. Move them to PgBouncer, or pass --allow-direct-client <address> ' +
        'for each one confirmed safe to leave on blue.'
    );
  }
  console.log(`\nBlue's client connections all come from PgBouncer, the jumpbox, or allowed addresses`);
}

type UpdatePgbouncerParams = {
  ssh: NodeSSH;
  pgbouncerClient: Client;
  newTarget: 'green' | 'blue';
  isPrecheck: boolean;
  dryRun: boolean;
};
async function updatePgBouncerConfigAndReload({
  ssh,
  pgbouncerClient,
  newTarget,
  isPrecheck,
  dryRun,
}: UpdatePgbouncerParams): Promise<void> {
  const medplumDB = await getMedplumDatabase({ pgbouncerClient, disableLogging: true });

  if (!isPrecheck && !dryRun && medplumDB.paused !== 1) {
    throw new Error('medplum database must be paused: ' + JSON.stringify(medplumDB));
  }

  if (medplumDB.disabled !== 0) {
    throw new Error('medplum database must not be disabled: ' + JSON.stringify(medplumDB));
  }

  const newConfigPath = PgBouncerConfigPaths[newTarget];
  if (!newConfigPath) {
    throw new Error('Invalid new PgBouncer target: ' + newTarget);
  }

  if (isPrecheck) {
    await checkNewPgBouncerConfig(ssh, newTarget);
  }

  if (isPrecheck) {
    const { stdout, stderr, code } = await ssh.execCommand('sudo service pgbouncer status');
    if (stdout) {
      console.log('PgBouncer status stdout:\n', stdout);
    }
    if (code !== 0) {
      console.log('PgBouncer status stderr:\n', stderr);
      throw new Error('PgBouncer status returned non-zero exit code: ' + code);
    }
    return;
  }

  const updateConfigFileCmd = `sudo ln -sf ${newConfigPath} ${configPath}`;
  if (dryRun) {
    console.log(DRY_RUN_PREFIX + 'Would execute:', updateConfigFileCmd);
  } else {
    console.log(updateConfigFileCmd);
    await ssh.execCommand(updateConfigFileCmd);
  }

  // Reload PgBouncer
  const reloadCmd = 'sudo service pgbouncer reload'; // 'sudo pkill --echo --exact -HUP pgbouncer';
  if (dryRun) {
    console.log(DRY_RUN_PREFIX + 'Would execute:', reloadCmd);
  } else {
    console.log(reloadCmd);
    const { stdout, stderr, code } = await ssh.execCommand(reloadCmd);
    if (stdout) {
      console.log('\nPgBouncer reload stdout:\n', stdout);
    }
    if (code !== 0) {
      console.log('\nPgBouncer reload stderr:\n', stderr);
      throw new Error('PgBouncer reload returned non-zero exit code: ' + code);
    }

    // `service pgbouncer reload` succeeds even when PgBouncer rejects the new config, so confirm the switch happened
    let routed = await getMedplumDatabase({ pgbouncerClient, disableLogging: true });
    for (let attempt = 0; attempt < 20 && routed.host !== TargetHosts[newTarget]; attempt++) {
      await sleep(50);
      routed = await getMedplumDatabase({ pgbouncerClient, disableLogging: true });
    }
    if (routed.host !== TargetHosts[newTarget]) {
      // PgBouncer kept its old config in memory; point the symlink back so a restart doesn't load the rejected file
      const oldConfigPath = PgBouncerConfigPaths[newTarget === 'green' ? 'blue' : 'green'];
      await ssh.execCommand(`sudo ln -sf ${oldConfigPath} ${configPath}`);
      throw new Error(
        `PgBouncer still routes medplum to ${routed.host} after reloading; it likely rejected ${newConfigPath} ` +
          `(check /var/log/postgresql/pgbouncer.log). Pointed ${configPath} back to ${oldConfigPath}.`
      );
    }
    console.log(`PgBouncer now routes medplum to ${newTarget}: ${routed.host}`);
  }
}

type PgBouncerDatabase = {
  name: string;
  host: string | null;
  port: number;
  database: string;
  pool_mode: 'session' | 'transaction' | 'statement';
  paused: 0 | 1;
  disabled: 0 | 1;
};
async function getMedplumDatabase({
  pgbouncerClient,
  disableLogging,
}: {
  pgbouncerClient: Client;
  disableLogging?: boolean;
}): Promise<PgBouncerDatabase> {
  const dbResults = await pgbouncerClient.query('show databases');
  if (!disableLogging) {
    console.log('PgBouncer databases:');
    console.table(dbResults.rows);
  }
  const result = dbResults.rows.find((row: any) => row.name === 'medplum');

  if (!result) {
    throw new Error('medplum database not found in PgBouncer: ' + JSON.stringify(dbResults.rows));
  }

  return result;
}

type CheckServerVersionsProps = {
  blueClient: Client;
  greenClient: Client;
  proxyClient: Client;
  proxying: 'blue' | 'green';
};
async function checkServerVersions({
  blueClient,
  greenClient,
  proxyClient,
  proxying,
}: CheckServerVersionsProps): Promise<void> {
  const blue = (await blueClient.query('SELECT version()')).rows[0].version;
  const green = (await greenClient.query('SELECT version()')).rows[0].version;
  const proxy = (await proxyClient.query('SELECT version()')).rows[0].version;

  const results = { blue, green, proxy };

  if (proxying === 'blue') {
    if (blue !== proxy || proxy === green) {
      console.table(Object.entries(results));
      throw new Error(
        'Expected proxy to match blue server version and NOT match green server version' + JSON.stringify(results)
      );
    }
  } else if (proxying === 'green' || proxy === blue) {
    if (green !== proxy) {
      console.table(Object.entries(results));
      throw new Error(
        'Expected proxy to match green server version and NOT match blue server version' + JSON.stringify(results)
      );
    }
  } else {
    proxying satisfies never;
    throw new Error('Invalid proxying: ' + proxying);
  }

  console.log(`\nPgbouncer is proxying to ${proxying} server: ${results.proxy}`);
}

function exit(err: Error): void {
  console.error(err);
  process.exit(1);
}

let blueClient: Client;
let greenClient: Client;
let pgbouncerClient: Client;
let proxyClient: Client;
function logClientStatus(): void {
  function getStatus(client: Client | undefined): string {
    return client ? 'YES' : ' - ';
  }
  console.log(
    `blue=${getStatus(blueClient)} green=${getStatus(greenClient)} proxy=${getStatus(
      proxyClient
    )} pgbouncer=${getStatus(pgbouncerClient)}`
  );
}
function parsePositiveInteger(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new InvalidArgumentError('Not a positive integer.');
  }
  return parsed;
}

if (require.main === module) {
  program.option('--dry-run', 'Runs in Dry Run mode', true);
  program.option('--no-dry-run', 'Does NOT run in Dry Run mode');
  program.addOption(equivalencyStartOption);
  program.option(
    '--allow-direct-client <address...>',
    'blue client address confirmed safe to keep connecting directly to blue, e.g. a read-only integration',
    []
  );
  program.addOption(
    new Option(
      '--max-precheck-lag-bytes <bytes>',
      `replication lag at or below which the precheck proceeds; it waits up to ${PRECHECK_LAG_TIMEOUT_MS / 1000} s for lag to drop to it (see the runbook for choosing it)`
    )
      .argParser(parsePositiveInteger)
      .makeOptionMandatory()
  );
  program.addOption(
    new Option(
      '--replication-wait-ms <ms>',
      'how long to wait while traffic is paused for replication lag to reach 0 before resuming on blue (see the runbook)'
    )
      .argParser(parsePositiveInteger)
      .makeOptionMandatory()
  );
  program.parse(process.argv);

  const { dryRun, equivalencyStart, allowDirectClient, maxPrecheckLagBytes, replicationWaitMs } = program.opts<{
    dryRun: boolean;
    equivalencyStart: string;
    allowDirectClient: string[];
    maxPrecheckLagBytes: number;
    replicationWaitMs: number;
  }>();
  console.log(`dryRun=${dryRun}\n`);

  console.log('Connecting postgres clients...');
  Promise.all([
    connect(BlueConnection).then((client) => {
      blueClient = client;
      logClientStatus();
    }),
    connect(GreenConnection).then((client) => {
      greenClient = client;
      logClientStatus();
    }),
    connect(ProxyConnection).then((client) => {
      proxyClient = client;
      logClientStatus();
    }),
    connect(PgbouncerConnection).then((client) => {
      pgbouncerClient = client;
      logClientStatus();
    }),
  ])
    .then(() => {
      cutover({
        blueClient,
        greenClient,
        pgbouncerClient,
        proxyClient,
        dbName: 'medplum',
        replicationSlotName: 'my_replication_slot',
        dryRun: dryRun ?? true,
        resourceMinimums: { Patient: 100000 },
        equivalencyStart,
        allowedDirectClients: allowDirectClient,
        maxPrecheckLagBytes,
        replicationWaitMs,
      })
        .catch(exit)
        .finally(() => {
          if (ssh) {
            try {
              ssh.dispose();
            } catch (err) {
              console.error('Error disposing ssh:', err);
            }
          }
          shutdown();
        });
    })
    .catch((err) => {
      if (ssh) {
        try {
          ssh.dispose();
        } catch (err) {
          console.error('Error disposing ssh:', err);
        }
      }
      shutdown();
      exit(err);
    });
}
