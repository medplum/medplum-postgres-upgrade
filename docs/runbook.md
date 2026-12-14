## Medplum Postgres Upgrade Runbook

This is intended to be a living document/checklist to aid you through your database upgrade
process. Copy it to somewhere that allows you to easily check-off the checklist items, write
values, edit as necessary, and share with your team to follow along in realtime. We used Notion.

For more information on this runbook, see our [blog post](https://www.medplum.com/blog/zero-downtime-postgres-major-version-upgrade).

_Use this table as a centralized place to write down various values that will be needed throughout the upgrade process.
Secret and SSM parameter names in this runbook are from the previous upgrade; confirm the current names before relying on them._

| Item | Value |
| --- | --- |
| Jumpbox host |  |
| PgBouncer host |  |
| Added SG rules |  |
| green cluster writer host | e.g. medplumstack-backenddatabase-pg18-cluster.cluster-xxxxxxxxxxxx.us-east-1.rds.amazonaws.com |
| green subnet group name |  |
| green security group ID |  |
| blue create replication slot output | e.g. (my_replication_slot,0/F0407060)  |
| green initial LSN | e.g. 0/F09A41E0 |
| equivalency start (UTC) | e.g. 2026-12-10 15:00:00 (~30 minutes before green clone created) |
| max precheck lag bytes | e.g. 1048576; see "Choose the switchover's replication lag thresholds" |
| replication wait ms | e.g. 2000; see "Choose the switchover's replication lag thresholds" |
| extensions upgraded | e.g. pg_trgm 1.4 --> 1.6 |
| ReaderDatabaseSecret value | e.g. arn:aws:secretsmanager:us-east-1:123412341234:secret:MedplumProdDatabaseReaderInstance-xxxxxx |
| readonlyDatabase.* parameters | e.g. disableConnectionConfiguration = true, ssl.require = true |
| DB secret w/ blue |  |
| DB secret w/ pgbouncer |  |
| DB secret w/ green |  |
| reader DB secret w/ blue |  |
| reader DB secret w/ green |  |


### 48+ hours ahead of maintenance window

- [ ]  On blue, verify logical replication is enabled (it was left enabled after the previous upgrade, so no restart should be needed)

    ```sql
    SELECT name, setting FROM pg_settings WHERE name IN ('rds.logical_replication', 'max_replication_slots', 'max_wal_senders', 'max_logical_replication_workers', 'max_worker_processes');
    ```

    Expected values:

    ```json
    "rds.logical_replication": "1",
    "max_replication_slots": "25",
    "max_wal_senders": "25",
    "max_logical_replication_workers": "25",
    "max_worker_processes": "50",
    ```

    - [ ]  If any differ, update the cluster parameter group and restart the database to apply (`rds.logical_replication` is static; the restart drops connections)
- [ ]  Verify blue's engine version can be upgraded directly to the target version (e.g. 16.8 → 18.6)

    ```bash
    aws rds describe-db-engine-versions --engine aurora-postgresql --engine-version 16.8 \
      --query 'DBEngineVersions[].ValidUpgradeTarget[?IsMajorVersionUpgrade].EngineVersion'
    ```

- [ ]  Create PG18 cluster and instance parameter groups (family `aurora-postgresql18`); green needs them for the major version upgrade and keeps them in production
    - [ ]  Port every customized parameter from blue's PG16 groups; parameters removed in PG17 (`old_snapshot_threshold`, `db_user_namespace`, `trace_recovery_messages`) no longer exist

    ```bash
    aws rds describe-db-cluster-parameters --db-cluster-parameter-group-name <blue-cluster-param-group> --source user
    aws rds describe-db-parameters --db-parameter-group-name <blue-instance-param-group> --source user
    ```

    - [ ]  Include the logical replication settings above so the next upgrade needs no restart
    - [ ]  Decide `rds.force_ssl`: Aurora PostgreSQL 17+ defaults it to 1 (16 defaults to 0), and `--source user` above does not list defaults. Check blue with `SHOW rds.force_ssl;`. If blue is 0, either set 0 explicitly in the PG18 cluster group, or make sure the Medplum servers' database config uses SSL, since they connect directly to green after cutover. This repo's scripts already connect with SSL (see `db.config.template.json`)
- [ ]  Set up security groups before provisioning PgBouncer and the jumpbox; see [Security groups](#security-groups) below
    - [ ]  Create the jumpbox and PgBouncer security groups in the Medplum VPC
    - [ ]  Add the rules marked "add" to the database security group
    - [ ]  Copy PgBouncer SG ID above
    - [ ]  Copy Jumpbox SG ID above
    - [ ]  Copy rules added to the database security group above
- [ ]  Provision PgBouncer server based on`docs/pgbouncer-setup.md`
    - [ ]  On PgBouncer, verify `sudo apt update` and `nc -zv <blue-host> 5432` succeed; see "Verify network access" in `docs/pgbouncer-setup.md`
- [ ]  Provision jumpbox server
    - [ ]  Install psql, nvm, .pgpass, etc.
    - [ ]  Sync this repo with `npm run sync-to-jumpbox` and fill in `db.config.json`
    - [ ]  Test cutover script with expected failures since green does not exist
        - [ ]  Ensure SSH connectivity to PgBouncer
        - [ ]  Ensure Postgres connectivity to PgBouncer

## 24 hours ahead of maintenance window

- [ ]  Freeze deploys until cutover is complete; DDL is not replicated
    - [ ]  Confirm no post-deploy migrations are pending or running, and none will start before cutover
- [ ]  On blue, ensure all tables have PKEY or REPLICA IDENTITY FULL
    - [ ]  Run all `ALTER TABLE` statements output by the query below
    - [ ]  Verify no rows are returned by the query below
    
    ```sql
    SELECT
      'ALTER TABLE "' || tablename || '" REPLICA IDENTITY FULL;'
    FROM pg_tables t
    WHERE t.schemaname IN ('public')
      AND NOT EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_constraint c ON i.indexrelid = c.conindid
        WHERE i.indrelid = (quote_ident(t.schemaname) || '.' || quote_ident(t.tablename))::regclass
        AND c.contype = 'p'  -- 'p' for primary key
      )
      AND EXISTS (
        SELECT 1
        FROM pg_class c
        WHERE c.oid = (quote_ident(t.schemaname) || '.' || quote_ident(t.tablename))::regclass
        AND c.relreplident = 'd'  -- 'd' stands for default replica identity
      )
    ORDER BY schemaname, tablename;
    ```
    
- [ ]  On blue, verify nothing in the `public` schema needs data that logical replication does not carry
    - [ ]  Verify no rows are returned by the first query; unlogged tables and materialized views are not replicated
    - [ ]  Verify the second query returns 0; large objects are not replicated

    ```sql
    SELECT relname, relkind, relpersistence
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND (c.relpersistence = 'u' OR c.relkind = 'm');

    SELECT count(*) FROM pg_largeobject_metadata;
    ```

- [ ]  On the jumpbox, start k6 run 1 (`slot`) a few minutes before creating the publication and replication slot; keep it running until the green clone has been created, since it checks the slot, clone, and replication origin LSN steps

    ```bash
    cd k6
    export BASE_URL=https://<medplum-api-host> CLIENT_ID=<client-application-id>
    read -rsp 'Client secret: ' CLIENT_SECRET; echo; export CLIENT_SECRET   # keeps the secret out of shell history
    DURATION=1h make constant RUN=slot   # Ctrl-C stops it early; the CSV is still written
    ```

    - Each run writes Communications with its own identifier system (`pg-upgrade-<run>-<timestamp>`) and sequential values, and records which values got a 201 in `k6/constant-<run>-<timestamp>.csv`
    - k6 authenticates with HTTP Basic auth using a ClientApplication's ID and secret; the ClientApplication must be able to create Communications in the target project

- [ ]  On blue, create publication and replication slot:
    
    ```sql
    SELECT * FROM pg_publication;
    CREATE PUBLICATION my_publication FOR ALL TABLES;
    
    SELECT * FROM pg_replication_slots;
    SELECT pg_create_logical_replication_slot('my_replication_slot', 'pgoutput');
    ```
    
- [ ]  Write output from `pg_create_logical_replication_slot` query into `blue create replication slot output` in table above
- [ ]  Create Subnets Group named like `medplum<name>-backenddatabaseclusterpg18subnets`
    - [ ]  Supply a description
    - [ ]  Use correct VPC
    - [ ]  Match AZs and Subnets from previous subnets group
    - [ ]  Copy subnet group name in table above
- [ ]  Create Security Group named like `Medplum<Name>-BackEndDatabaseCluterPG18SecurityGroup` for green; see [Security groups](#security-groups) below
    - [ ]  Inbound TCP 5432 from every source the database security group allows (`MedplumSecurityGroup`, jumpbox, PgBouncer, and other existing clients such as EKS)
    - [ ]  Keep the default allow-all outbound rule; green connects out to blue for the subscription
    - [ ]  On the database security group (blue's), add inbound TCP 5432 from this security group
    - [ ]  Use correct VPC
    - [ ]  Copy security group ID in table above
- [ ]  Create green cluster via Actions -> Create clone
    - [ ]  DB Instance Identifier `medplum<stackname>-backenddatabase-pg18`
    - [ ]  Choose subnet group created above
    - [ ]  Choose security group created above
    - [ ]  Specify Initial database name as `medplum`
    - [ ]  Log exports > check PostgreSQL log
    - [ ]  Enable deletion protection
    - [ ]  Write green cluster host into `green cluster writer host` in table above
    - [ ]  Write ~30 minutes before the clone creation time (UTC) into `equivalency start` in table above
    - [ ]  On PgBouncer, verify `nc -zv <green-host> 5432` succeeds
- [ ]  On green, obtain initial LSN of green writer BEFORE starting version upgrade
    - [ ]  Sanity check it is larger than value in `blue create replication slot output` from table above

    
    ```sql
    -- Aurora PostgreSQL >= 12.10 (blue is 16.8)
    SELECT aurora_volume_logical_start_lsn();
    ```

    ```bash
    # Fallback for Aurora PostgreSQL <= 12.9, or as a cross-check: use the "redo done at" LSN logged during the clone writer's first startup
    ./scripts/get-initial-lsn.sh <writer-db-instance-id>
    ```
    
    - [ ]  Write LSN into `green initial LSN` in table above
- [ ]  On green, delete replication slot and publication
    
    ```sql
    SELECT * FROM pg_replication_slots;
    SELECT pg_drop_replication_slot('my_replication_slot');
    
    SELECT * FROM pg_publication;
    DROP PUBLICATION my_publication;
    ```
    
- [ ]  On green, upgrade to desired Major version, e.g. 18.6
    - [ ]  Choose the PG18 cluster and instance parameter groups created above
- [ ]  On green, upgrade extensions to newest versions
    
    ```sql
    SELECT extname, extversion FROM pg_extension ORDER BY extname;
    SELECT name, max(version) FROM pg_available_extension_versions WHERE name IN (SELECT extname FROM pg_extension) GROUP BY name ORDER BY name;
    
    ALTER EXTENSION extension_name UPDATE TO 'new_version';
    ```
    
- [ ]  On green, create subscription. transaction and SET LOCALs to prevent password being logged.
  `streaming = off` pins the behavior proven in the previous upgrade; PG18 changed the default to `parallel`.
  `sslmode=require` refuses an unencrypted connection to blue, and `connect_timeout=5` makes an unreachable blue fail within
  5 seconds instead of hanging (e.g. when security groups block green → blue). Both also apply to the apply worker's later
  reconnects. URL-encode special characters in the password.
    
    ```sql
    BEGIN;
    SET LOCAL log_statement='none';
    SET LOCAL log_min_duration_statement=-1;
    CREATE SUBSCRIPTION my_subscription 
    CONNECTION 'postgres://admin_user_name:admin_user_password@blue-host/database?sslmode=require&connect_timeout=5' PUBLICATION my_publication 
    WITH (copy_data = false, create_slot = false, enabled = false, connect = true, slot_name = 'my_replication_slot', streaming = off);
    COMMIT;
    ```
    
- [ ]  On green, advance replication origin
    
    ```sql
    SELECT * FROM pg_replication_origin;
    
    -- replace <roname> with roname from pg_replication_origin query
    -- replace <initial LSN> with initial LSN value obtained above
    SELECT pg_replication_origin_advance('<roname>', '<initial LSN>');
    ```
    
- [ ]  On green, enable logical replication
    
    ```sql
    ALTER SUBSCRIPTION my_subscription ENABLE;
    ```
    
- [ ]  Verify replication is running

    ```sql
    -- on green: a non-null pid means the apply worker is running
    SELECT subname, pid, received_lsn, last_msg_receipt_time FROM pg_stat_subscription;

    -- on blue: active should be true
    SELECT slot_name, active, active_pid FROM pg_replication_slots WHERE slot_name = 'my_replication_slot';
    ```

    - Duplicate key errors in green's PostgreSQL log mean the replication origin was advanced to too early an LSN; stop and investigate before continuing

- [ ]  On the jumpbox, start k6 run 2 (`replication`) and let it finish

    ```bash
    cd k6 && make constant RUN=replication
    ```

- [ ]  On blue, monitor replication lag
    
    ```sql
    SELECT now() AS CURRENT_TIME, slot_name, active, active_pid, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(),
    confirmed_flush_lsn)) AS diff_size, pg_wal_lsn_diff(pg_current_wal_lsn(),
    confirmed_flush_lsn) AS diff_bytes FROM pg_replication_slots WHERE slot_type = 'logical';
    ```
    
    - [ ]  Wait for `diff_bytes` to drop to a steady low value; replication has caught up. While traffic flows it rarely reads exactly 0: blue keeps writing WAL, and green only reports its progress every few seconds.
- [ ]  After k6 run 2 finishes and replication has caught up, verify no Communication from runs 1 and 2 is missing or duplicated on blue or green

    ```bash
    npm run verify-k6 -- k6/constant-slot-*.csv k6/constant-replication-*.csv
    ```

    - Any value MISSING on green means data was lost between blue and green; do not cut over until it is explained
- [ ]  Choose the switchover's replication lag thresholds, ideally at the same time of day as the planned cutover, and write them in the table above
    - [ ]  Measure blue's WAL rate

        ```sql
        SELECT pg_current_wal_lsn();   -- note the value, wait 60 seconds
        SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), '<noted lsn>') / 60 AS wal_bytes_per_sec;
        ```

    - [ ]  Watch replication lag (the dashboard, or the monitoring query above) for a few minutes and note the largest steady value
    - [ ]  `--max-precheck-lag-bytes`: 2× the largest steady lag, or `wal_bytes_per_sec` × 20, whichever is larger, and at least 1048576 (1 MB). The precheck waits up to 60 seconds for lag to drop to it; it only gates on replication being healthy and close to caught up
    - [ ]  `--replication-wait-ms`: how long the paused switchover waits for lag to reach 0 before resuming on blue. Start at 2000; the dry run and staging cutover print `Replication lag converged in N ms`, so use at least 3× the largest N seen. Client requests queue at PgBouncer for the whole pause, so stay at or below about 5000
- [ ]  On green, analyze the database after replication has caught up. (staging took 20 minutes)
    - PG18 upgrades retain most optimizer statistics, but not extended statistics (`CREATE STATISTICS`), and the retained statistics predate everything replicated since the clone; run it anyway.
    - Treat errors as a cutover blocker: since PG17, ANALYZE runs index-expression functions with `search_path = pg_catalog, pg_temp`, so functions referencing unqualified `public` objects fail here.
    
    ```sql
    -- ANALYZE can take a while depending on the size of your database and server, so set a high timeout
    SET statement_timeout = '999min';
    SELECT now();
    ANALYZE VERBOSE;
    SELECT now();
    
    -- 2024-10-22 01:56:00.307045+00
    -- 2024-10-22 04:11:06.133202+00
    
    SELECT now(), count(1), min(relname), max(relname) FROM pg_stat_all_tables WHERE schemaname = 'public' AND greatest(coalesce(last_autoanalyze, '2024-01-01'), coalesce(last_analyze, '2024-01-01')) < '2024-10-22 01:56:00.307045+00';
    SELECT schemaname, relname, last_autoanalyze, last_analyze FROM pg_stat_all_tables WHERE schemaname = 'public' ORDER BY relname;
    SELECT count(1), min(relname), max(relname), string_agg(relname, '", "') FROM pg_stat_all_tables WHERE schemaname = 'public' AND COALESCE(last_autoanalyze, last_analyze) IS NULL;
    ```
    

## 1 hour before maintenance window

- [ ]  Add readers to green cluster
- [ ]  Remove usage of readers from server config
    - [ ]  Copy arn stored in value of `/medplum/prod/ReaderDatabaseSecrets` to table above
    - [ ]  Record every `/medplum/prod/readonlyDatabase.*` parameter and its value in `readonlyDatabase.* parameters` in table above

        ```bash
        aws ssm get-parameters-by-path --path /medplum/prod/ --with-decryption \
          --query "Parameters[?starts_with(Name, '/medplum/prod/readonlyDatabase.')].[Name,Value]" --output table
        ```

    - [ ]  delete `/medplum/prod/ReaderDatabaseSecrets`
    - [ ]  delete every `/medplum/prod/readonlyDatabase.*` parameter (e.g. `disableConnectionConfiguration`, `ssl.require`); otherwise, `@medplum/server` still attempts to create a reader pool, with no connection details
    - [ ]  Redeploy
- [ ]  Add PgBouncer to server config secret, NOT using `/medplum/${name}/databaseProxyEndpoint` since we need `ssl.rejectUnauthorized = false`
    - [ ]  Update `DatabaseSecrets` secret with value from `DB secret w/ pgbouncer` in table above
    - [ ]  Redeploy

## Cutover during maintenance window

- [ ]  Query CloudWatch logs for 500s
- [ ]  Run `npm run dashboard` (or `npm run dashboard:opentui`, which runs under Bun) in a separate tmux pane
- [ ]  Run `npx tsx src/switchover.ts --dry-run --equivalency-start '<equivalency start>' --max-precheck-lag-bytes <max precheck lag bytes> --replication-wait-ms <replication wait ms>`
    - [ ]  Review output
    - [ ]  If the precheck lists blue client connections that bypass PgBouncer, move writers to PgBouncer before continuing; anything they write to blue after cutover never reaches green. A read-only client you will repoint to green after cutover (e.g. ClickHouse's `postgresql()` from EKS) can be allowed with `--allow-direct-client <address>` on both switchover runs
- [ ]  Start k6 run 3 (`cutover`): `cd k6 && make constant RUN=cutover`
- [ ]  Wait for no elevated load, batch jobs, etc. before continuing
- [ ]  Run `npx tsx src/switchover.ts --no-dry-run --equivalency-start '<equivalency start>' --max-precheck-lag-bytes <max precheck lag bytes> --replication-wait-ms <replication wait ms>`
    - [ ]  Review output
- [ ]  Ensure server working as expected
- [ ]  Repoint every client allowed with `--allow-direct-client` (e.g. ClickHouse's `postgresql()` from EKS) to green; until then it reads blue's data as of cutover
- [ ]  Review Cloudwatch logs for 500s
- [ ]  After k6 run 3 finishes, verify every Communication from all three runs is on green; blue lacks the ones written after cutover, so check green only

    ```bash
    npm run verify-k6 -- --databases green k6/constant-slot-*.csv k6/constant-replication-*.csv k6/constant-cutover-*.csv
    ```

- [ ]  On green, disable and drop subscription (w/o the ALTER statement, the replication slot on blue is also dropped)
    
    ```sql
    -- ALTER SUBSCRIPTION my_subscription SET (slot_name = NONE);
    DROP SUBSCRIPTION my_subscription;
    ```
    
- [ ]  On blue, drop publication and verify replication slot is dropped
    
    ```sql
    DROP PUBLICATION my_publication;
    SELECT * FROM pg_publication;
    
    SELECT * FROM pg_replication_slots;
    ```
    
- [ ]  On green, drop all REPLICA IDENTITY FULL
    - [ ]  Run all `ALTER TABLE` statements output by the query below
    - [ ]  Verify no rows are returned by the query below
    
    ```sql
    SELECT
      'ALTER TABLE "' || tablename || '" REPLICA IDENTITY DEFAULT;'
    FROM pg_tables t
    WHERE t.schemaname IN ('public')
      AND EXISTS (
        SELECT 1
        FROM pg_class c
        WHERE c.oid = (quote_ident(t.schemaname) || '.' || quote_ident(t.tablename))::regclass
        AND c.relreplident = 'f'  -- 'f' means REPLICA IDENTITY FULL
      )
    ORDER BY schemaname, tablename;
    ```
    
- [ ]  Remove PgBouncer from server config
    - [ ]  Update Secret pointed to by `/medplum/prod/DatabaseSecrets` with value from `DB secret w/ green` in table above
    - [ ]  Redeploy
- [ ]  Add usage of GREEN readers to server config
    - [ ]  Update ReaderDatabaseSecrets with value from `reader DB secret w/ green` in table above
    - [ ]  Create `/medplum/prod/ReaderDatabaseSecrets` with value of `ReaderDatabaseSecret value` in table above
    - [ ]  Recreate each parameter in `readonlyDatabase.* parameters` in table above
    - [ ]  Redeploy

## Next day

- [ ]  Rectify CDK config with new RDS cluster (w/o any shutdowns/replacements)
- [ ]  Delete the k6 test Communications if unwanted; their identifier systems start with `pg-upgrade-`
- [ ]  Shutdown/terminate blue database
- [ ]  Shutdown/terminate PgBouncer server
- [ ]  Shutdown/terminate jumpbox
- [ ]  Clean up security groups
    - [ ]  Remove rules added to the database security group first; a security group referenced by another group's rule cannot be deleted
    - [ ]  Delete PgBouncer security group
    - [ ]  Delete Jumpbox security group
- [ ]  Update dashboards
- [ ]  Keep logical replication enabled on the new cluster (set in the PG18 parameter group) so the next upgrade skips the restart

### Security groups

Every security group must be in the Medplum VPC. The EC2 launch form defaults to the region's default VPC; change it before
selecting security groups, or the form rejects them.

| Security group | Attach to | Direction | Port | Peer | Purpose | Status |
| --- | --- | --- | --- | --- | --- | --- |
| Jumpbox, e.g. `Medplum<Name>-Jumpbox` | jumpbox | inbound | TCP 22 | your IP (/32) | SSH to the jumpbox | add (new SG) |
| Jumpbox | jumpbox | outbound | all | `0.0.0.0/0` | psql, SSH, and apt from the jumpbox | default |
| PgBouncer, e.g. `Medplum<Name>-PgBouncer` | PgBouncer | inbound | TCP 22 | jumpbox SG | switchover script SSHes in to swap the config and reload | add (new SG) |
| PgBouncer | PgBouncer | outbound | all | `0.0.0.0/0` | PgBouncer to blue and green; apt through the NAT gateway | default; required |
| Database, the SG on blue | blue and PgBouncer | inbound | TCP 5432 | `MedplumSecurityGroup` | Medplum servers to PgBouncer | existing |
| Database | blue and PgBouncer | inbound | TCP 5432 | jumpbox SG | psql, switchover script, and dashboard to blue and PgBouncer | add if missing |
| Database | blue and PgBouncer | inbound | TCP 5432 | PgBouncer SG | PgBouncer to blue | add |
| Database | blue and PgBouncer | inbound | TCP 5432 | green SG | green's subscription connects to blue | add |
| Database | blue and PgBouncer | inbound | TCP 5432 | other existing database clients, e.g. EKS | keep whatever else already connects to blue | existing |
| Green, e.g. `Medplum<Name>-BackEndDatabaseClusterPG18SecurityGroup` | green | inbound | TCP 5432 | `MedplumSecurityGroup` | Medplum servers to green after cutover | add (new SG) |
| Green | green | inbound | TCP 5432 | jumpbox SG | psql, switchover script, and dashboard to green | add (new SG) |
| Green | green | inbound | TCP 5432 | PgBouncer SG | PgBouncer to green | add (new SG) |
| Green | green | inbound | TCP 5432 | other existing database clients, e.g. EKS | clients repointed to green after cutover | add (new SG) |
| Green | green | outbound | all | `0.0.0.0/0` | green's subscription connects to blue | default; required |

- A security group does not let its members reach each other unless one of its rules names the group itself as the source;
  only a VPC's default security group has that rule built in. Attaching the database security group to PgBouncer gives
  PgBouncer that group's inbound rules, but PgBouncer can only reach blue because of the rule allowing the PgBouncer security group.
- An instance's allowed traffic is the union of its security groups' rules. The database security group may have no outbound
  rules, so the PgBouncer security group must keep its default allow-all outbound rule.
- Use a new security group for green rather than reusing the database security group. A new security group starts with an
  allow-all outbound rule, which green's subscription needs to connect to blue; the database security group may have none.
  Reusing it on green requires adding an outbound rule to it and an inbound rule naming itself as the source. Without
  either, `CREATE SUBSCRIPTION` cannot reach blue and fails after its `connect_timeout`.

### Helpful debugging queries

```sql
WITH inactive_connections AS (
SELECT
  pid,
  datname,
  usename,
  application_name,
  (current_timestamp - state_change) as idle_time,
  rank() over (order by current_timestamp - state_change ASC) as rank
FROM pg_stat_activity
WHERE pid <> pg_backend_pid()    
-- AND application_name ~ '(medplum-server)|(^$)'
AND datname = 'medplum'
AND usename = 'clusteradmin'
AND state in ('idle', 'idle in transaction', 'idle in transaction (aborted)', 'disabled') 
AND current_timestamp - state_change >= interval '1 seconds'
ORDER BY idle_time
) SELECT pg_terminate_backend(pid) FROM inactive_connections WHERE rank >= 1;
```

```sql
SELECT pid,datname,usename,query FROM pg_stat_activity where state <> 'idle' AND pid<>pg_backend_pid();
```

### References

- [Prevent logging password](https://postgrespro.com/list/thread-id/2367767)
- [Import resources into CDK stack](https://aws.amazon.com/blogs/devops/how-to-import-existing-resources-into-aws-cdk-stacks/)
- [PgBouncer config](https://www.pgbouncer.org/config.html)
- PgBouncer SSL setup [percona](https://www.percona.com/blog/enabling-ssl-tls-sessions-in-pgbouncer/) [crunchydata](https://www.crunchydata.com/blog/improving-pgbouncer-security-with-tlsssl)
