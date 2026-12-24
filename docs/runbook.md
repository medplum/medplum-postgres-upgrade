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
| replication wait ms | e.g. 5000; see "Choose the switchover's replication lag thresholds" |
| extensions upgraded | e.g. btree_gist 1.7 --> 1.8, pg_stat_statements 1.10 --> 1.12 |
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
- [ ]  Choose the target version: the newest minor release of the target major (e.g. 18.7, which fixed several CVEs over 18.6). Upgrade staging to it first, so the version prod gets has run somewhere.
- [ ]  Verify blue's engine version can be upgraded directly to the target version (e.g. 16.8 → 18.7)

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
    - [ ]  Compare each parameter's type and allowed values in a PG18 group before copying it; some changed. PG18's `log_connections` takes a list of connection stages instead of a boolean: `receipt,authentication,authorization` is what `1` meant, and `1` is rejected.
    - [ ]  Leave out a fixed `effective_cache_size` if green's instance class differs from blue's. A fixed value sized for blue is wrong for green; AWS's default is a formula on the instance's memory (set on the instance parameter group), so it follows the class.
    - [ ]  Decide `rds.force_ssl`: Aurora PostgreSQL 17+ defaults it to 1 (16 defaults to 0), and `--source user` above does not list defaults. Aurora doesn't expose it to SQL (`SHOW rds.force_ssl;` fails with "unrecognized configuration parameter"), so read blue's cluster parameter group instead; source `user` means it's set explicitly, `system` or `engine-default` that it's the default. If blue is 0, either set 0 explicitly in the PG18 cluster group, or make sure the Medplum servers' database config uses SSL, since they connect directly to green after cutover. This repo's scripts already connect with SSL (see `db.config.template.json`)

    ```bash
    aws rds describe-db-cluster-parameters --db-cluster-parameter-group-name <blue-cluster-param-group> \
      --query "Parameters[?ParameterName=='rds.force_ssl'].[ParameterValue,Source]" --output text
    ```

    ```sql
    -- whether this session is encrypted; expect t
    SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid();
    ```

- [ ]  Set up the jumpbox and PgBouncer security groups before provisioning PgBouncer and the jumpbox; see [Security groups](#security-groups) below
    - [ ]  Create the jumpbox and PgBouncer security groups in the Medplum VPC, with the rules marked "add (new SG)" for them
    - [ ]  Add the rules marked "add" to blue's database security group; green's gets its rules in the next step. If the database security groups are managed by infrastructure as code (Terraform, CDK), add the rules there; rules added by hand drift from it.
    - [ ]  Copy PgBouncer SG ID above
    - [ ]  Copy Jumpbox SG ID above
    - [ ]  Copy rules added to the database security groups above
- [ ]  Create green's subnet group and database security group. Name them without a version, e.g. `medplum-<env>-db-<region>` for both, so later upgrades reuse them instead of creating new ones; see [Security groups](#security-groups) below
    - [ ]  Subnet group: supply a description, use the Medplum VPC, and match the AZs and subnets of blue's subnet group
    - [ ]  Security group: inbound TCP 5432 from every source blue's database security group allows (`MedplumSecurityGroup` and other existing clients such as EKS), from the jumpbox and PgBouncer security groups, from itself, and from blue's database security group (blue subscribes back to green for a rollback after cutover)
    - [ ]  Outbound: keep the default allow-all rule, or restrict it to TCP 5432 to itself and to blue's database security group; green's subscription connects out to blue. Terraform's `aws_security_group` removes the default allow-all rule, so add the outbound rules explicitly there.
    - [ ]  On blue's database security group, add inbound TCP 5432 from green's security group
    - [ ]  Copy the subnet group name and security group ID in the table above
- [ ]  Rehearse the major version upgrade on a throwaway clone of blue. It times the outage and runs AWS's upgrade prechecks on a cluster nobody uses.
    - [ ]  Create a clone of blue (Actions -> Create clone, or `aws rds restore-db-cluster-to-point-in-time --restore-type copy-on-write --use-latest-restorable-time`) with one instance of green's class, in the subnet group and security group green will use; turn Enhanced Monitoring off (a clone can't be created with it)
    - [ ]  Upgrade it to the target version with the PG18 parameter groups, applied immediately, and record the timings from the cluster's **Logs & events**. Medplum's prod rehearsal (4.7 TB, `db.r8gd.4xlarge`, 16.8 → 18.7): prechecks 2 s, then 502 s offline (pre-upgrade snapshot 2.5 min, volume clone 1.5 min, writer upgrade 4 min), plus one more restart of about 16 s about 1.5 minutes after "The primary instance is ready for connections", when the parameter groups were applied; about 10.5 minutes in total. Staging (16.9 → 18.6) was offline 470 s.
    - [ ]  Ignore "The parameter max_wal_senders was set to a value incompatible with replication. It has been adjusted from 10 to 20." events on the clone; `SHOW max_wal_senders` still returns the parameter group's value
    - [ ]  Connect and run the post-upgrade steps below: the extension updates and the missing-statistics `ANALYZE` (about 3 minutes for 81 tables in the rehearsal). `ANALYZE` errors here are cutover blockers on green too.
    - [ ]  Delete the clone, then the **manual** snapshot the upgrade created (`preupgrade-<cluster>-<from>-to-<to>-<timestamp>`); a manual snapshot is kept until deleted
- [ ]  List every database client that doesn't go through the Medplum servers' config switch. After cutover, anything still connected to blue writes where green never sees it, or reads stale data.
    - [ ]  On blue's writer and on each reader's instance endpoint (not `cluster-ro`; `pg_stat_activity` is per instance), group connections by client. Expect the Medplum servers' tasks, the jumpbox, and `rdsadmin` (RDS itself, no `client_addr`)

        ```sql
        SELECT client_addr, usename, application_name, count(*)
        FROM pg_stat_activity WHERE backend_type = 'client backend'
        GROUP BY 1, 2, 3 ORDER BY 4 DESC;
        ```

    - [ ]  That query only sees what is connected right now, and misses scheduled jobs. Also list the network interfaces in every security group blue's database security group admits (`aws ec2 describe-network-interfaces --filters Name=group-id,Values=<sg>`): ECS tasks, Lambda functions, EC2 instances
    - [ ]  For each client other than the Medplum servers, decide how it moves: through PgBouncer, paused for the cutover, or repointed to green right after it with `--allow-direct-client`. A scheduled Lambda that loads the servers' config (e.g. `MEDPLUM_CONFIG=aws:<region>:/medplum/<env>/`) may only follow the secret changes in new execution environments; warm ones can keep the connection details they loaded at startup. Pausing its schedule over the cutover avoids depending on either.
- [ ]  Provision PgBouncer server based on`docs/pgbouncer-setup.md`
    - [ ]  On PgBouncer, verify `sudo apt update` and `nc -zv <blue-host> 5432` succeed; see "Verify network access" in `docs/pgbouncer-setup.md`
- [ ]  Provision jumpbox server
    - [ ]  Install psql, nvm, .pgpass, etc.
    - [ ]  Sync this repo with `npm run sync-to-jumpbox` and fill in `db.config.json`
    - [ ]  Test cutover script with expected failures since green does not exist
        - [ ]  Ensure SSH connectivity to PgBouncer
        - [ ]  Ensure Postgres connectivity to PgBouncer

## 24 hours ahead of maintenance window

- [ ]  Freeze schema changes until cutover is complete; logical replication copies rows, not DDL
    - [ ]  Deploys are fine if the release adds no schema migrations; the server runs them at startup
    - [ ]  Confirm no post-deploy migrations are pending or running, and none will start before cutover; some issue DDL (e.g. `CREATE INDEX CONCURRENTLY`), and large backfills add replication lag
    - [ ]  No DDL by hand either, e.g. an index added while chasing a slow query
    - If DDL does reach blue: a new column or table stops green's apply worker with an error (nothing is lost); run the same DDL on green, plus `ALTER SUBSCRIPTION my_subscription REFRESH PUBLICATION` for a new table. A new index doesn't stop replication, but green won't have it.
    - [ ]  No deploys at all from removing reader usage until green's readers are back in the server config; the runbook's own redeploys run then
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
- [ ]  Create green cluster via Actions -> Create clone
    - [ ]  DB Instance Identifier `medplum<stackname>-backenddatabase-pg18`
    - [ ]  Choose green's subnet group and security group created above. Choose only green's security group, not blue's other groups (e.g. console-created `rds-ec2-*` pairs)
    - [ ]  Choose the instance class green will run with in production; changing it later means restarts. Create only the writer, as rehearsed; adding readers later doesn't restart it. Pick availability zones that offer the class (`aws rds describe-orderable-db-instance-options`); not every AZ in the subnet group does.
    - [ ]  Storage: choose the same as blue explicitly (e.g. Aurora I/O-Optimized) rather than relying on the default
    - [ ]  Turn Enhanced Monitoring off; AWS rejects a clone created with it ("You can enable Performance Insights or set the Enhanced Monitoring interval only when restoring from a source Aurora Limitless DB cluster"). Turn it on after the clone exists.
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
    
- [ ]  On green, upgrade to desired Major version, e.g. 18.7
    - [ ]  Choose the PG18 cluster and instance parameter groups created above, and apply immediately
    - [ ]  Turn on Enhanced Monitoring and Performance Insights / Database Insights in the same modification, or in one of their own before it; staging's upgrade carried them. Database Insights' Advanced mode needs a Performance Insights retention of at least 465 days.
    - [ ]  Expect the timings measured in the rehearsal (about 8.5 minutes offline, 10.5 in total for 4.7 TB), including the extra restart when the parameter groups are applied
- [ ]  On green, upgrade extensions to newest versions. The rehearsal needed `btree_gist` 1.7 → 1.8 (203 indexes use it; the update took 1 s) and `pg_stat_statements` 1.10 → 1.12
    
    ```sql
    -- default_version is what UPDATE installs; max(version) from pg_available_extension_versions compares
    -- versions as text, so it reports 1.9 over 1.12
    SELECT name, installed_version, default_version
    FROM pg_available_extensions
    WHERE installed_version IS NOT NULL AND installed_version <> default_version
    ORDER BY name;
    
    ALTER EXTENSION extension_name UPDATE;
    ```

- [ ]  On green, analyze the tables `pg_upgrade` left without statistics. Its log says "Some statistics are not transferred by pg_upgrade": PG18 keeps column statistics but not extended statistics, and tables that were never analyzed on blue (e.g. rarely used resource types below autovacuum's analyze threshold, or columns added by migrations since their last analyze) have none either. In the rehearsal this was 81 tables and took about 3 minutes.
    - The PG18 cluster parameter group's `statement_timeout` (60 s) applies to maintenance sessions too, and `idle_in_transaction_session_timeout` (30 s) ends sessions left in `BEGIN`; lift the statement timeout for the session.
    - Not `vacuumdb --missing-stats-only`: it reads `pg_statistic`, which only a true superuser can read, and fails on RDS with "permission denied for table pg_statistic". The query below finds the same tables through `pg_stats` and `pg_stats_ext`, which show a table's statistics to its owner. It skips empty tables, which never get statistics, and doesn't check index expressions; the full `ANALYZE` before cutover covers those.
    - [ ]  Save the query as `missing-stats.sql`, then list the tables (add `\g`), analyze them (add `\gexec`), and list again; the second list must be empty. Any `ERROR` blocks cutover: since PG17, `ANALYZE` runs index-expression functions with a restricted `search_path`.

    ```sql
    \timing on
    SELECT format('ANALYZE %I.%I;', n.nspname, c.relname)
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p', 'm')
      AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'
      AND c.reltuples <> 0
      AND (
        EXISTS (
          SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
            AND a.attstattarget IS DISTINCT FROM 0
            AND NOT EXISTS (SELECT 1 FROM pg_stats s
                            WHERE s.schemaname = n.nspname AND s.tablename = c.relname AND s.attname = a.attname))
        OR EXISTS (
          SELECT 1 FROM pg_statistic_ext e
          WHERE e.stxrelid = c.oid
            AND NOT EXISTS (SELECT 1 FROM pg_stats_ext se
                            WHERE se.statistics_schemaname = n.nspname AND se.statistics_name = e.stxname))
      )
    ORDER BY 1
    ```

    ```bash
    (cat missing-stats.sql; echo '\g') | psql -h <green-host> -U <admin-user> -d medplum
    (cat missing-stats.sql; echo '\gexec') | PGOPTIONS='-c statement_timeout=0' \
      psql -h <green-host> -U <admin-user> -d medplum -v ON_ERROR_STOP=1 2>&1 | tee analyze-green.log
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
    - [ ]  `--replication-wait-ms`: how long the paused switchover waits for lag to reach 0 before resuming on blue. It's a ceiling: the wait ends as soon as lag reaches 0, so a higher value costs nothing when replication drains. It only matters when lag doesn't reach 0: client requests queue at PgBouncer for the whole wait, then the switchover resumes on blue and you can rerun it. Use the longest pause you accept, at most about 5000. The dry run can't measure it: it doesn't pause traffic, so its wait usually times out, which it reports and ignores
- [ ]  Optional: on green, analyze the whole database after replication has caught up (staging took 20 minutes; prod took over 2 hours in 2024). Upgrading to PG18 or later keeps blue's statistics, and the missing-statistics step above filled the gaps, so this mostly refreshes statistics autovacuum maintains anyway; it can also run after cutover, online. Before 18, `pg_upgrade` kept no statistics, so it's required.
    - Errors are a cutover blocker: since PG17, ANALYZE runs index-expression functions with `search_path = pg_catalog, pg_temp`, so functions referencing unqualified `public` objects fail. If you skip it, check for such indexes instead; autovacuum's analyze would fail on them the same way after cutover.

    ```sql
    -- expression and partial indexes calling functions outside pg_catalog; expect no rows,
    -- or check each function's search_path setting (proconfig) or body
    SELECT DISTINCT i.indexrelid::regclass AS index, p.oid::regprocedure AS function, p.proconfig
    FROM pg_index i
    JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = i.indexrelid AND d.refclassid = 'pg_proc'::regclass
    JOIN pg_proc p ON p.oid = d.refobjid
    WHERE (i.indexprs IS NOT NULL OR i.indpred IS NOT NULL)
      AND p.pronamespace <> 'pg_catalog'::regnamespace;
    ```

    - To run it:
    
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
    

- [ ]  Add green's readers, if it was created with the writer only
- [ ]  If blue is an Aurora global database (cross-region DR), give green its own before cutover, as soon as replication is verified: create a global database from green and add a secondary in the DR region, with PG18 parameter groups there that match green's tuning. Creating the secondary copies the whole volume to the other region, which can take hours; done after cutover, production runs without cross-region DR for that long. A secondary can have no instances (headless) to save cost; add an instance before failing over to it.

## 1 hour before maintenance window

Do each server config change as its own deploy, and check its effect before the next one. If something degrades, you know which change caused it.

- [ ]  Stop the servers from running migrations at startup: create `/medplum/prod/database.runMigrations` with value `false`. The startup migration lock (`pg_try_advisory_lock`, then `pg_advisory_unlock`) is a session lock, and PgBouncer's transaction mode runs each statement on whichever server connection is free. The unlock then lands on another connection, the lock leaks on a pooled one, and new tasks fail with `Failed to acquire migration lock` (Postgres logs `you don't own a lock of type ExclusiveLock`). The setting also skips post-deploy migrations; the schema freeze rules out both until cutover
- [ ]  Check PgBouncer's `max_client_conn` covers every server's pool during a rolling deploy; see `docs/pgbouncer-setup.md`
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
- [ ]  Disable data-warehouse lambda schedule
- [ ]  Run `npm run dashboard` (or `npm run dashboard:opentui`) in a separate tmux pane
- [ ]  Run `npx tsx src/switchover.ts --dry-run --equivalency-start '<equivalency start>' --max-precheck-lag-bytes <max precheck lag bytes> --replication-wait-ms <replication wait ms>`
    - [ ]  Review output. A `DRY RUN: Replication lag did not reach 0` line is expected: traffic isn't paused
    - [ ]  The precheck fails if PgBouncer uses more than half of `max_client_conn`, or turned clients away for it in the last 10 minutes (`--max-client-conn-lookback-minutes`); raise the limit before continuing
    - [ ]  If the precheck lists blue client connections that bypass PgBouncer, move writers to PgBouncer before continuing; anything they write to blue after cutover never reaches green. A read-only client you will repoint to green after cutover (e.g. ClickHouse's `postgresql()` from EKS) can be allowed with `--allow-direct-client <address>` on both switchover runs
- [ ]  Start k6 run 3 (`cutover`): `cd k6 && make constant RUN=cutover`
- [ ]  Wait for no elevated load, batch jobs, etc. before continuing
- [ ]  Run `npx tsx src/switchover.ts --no-dry-run --equivalency-start '<equivalency start>' --max-precheck-lag-bytes <max precheck lag bytes> --replication-wait-ms <replication wait ms>`
    - [ ]  Review output
    - `PAUSE` doesn't return until every transaction through PgBouncer ends, and client requests queue at PgBouncer meanwhile. So after you confirm, the script waits until no transaction has been open on blue for 5 seconds (`--long-transaction-seconds`), logging the ones it waits for, and gives up after 60 seconds (`--quiet-wait-ms`) with nothing paused. While `PAUSE` waits, it logs the transactions every second; after 5 seconds (`--pause-cancel-after-ms`), it cancels their queries, or terminates the ones idle in a transaction, and those requests fail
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
    - [ ]  Delete `/medplum/prod/database.runMigrations`; with direct connections to green, the migration lock works again
    - [ ]  Redeploy
- [ ]  Add usage of GREEN readers to server config
    - [ ]  Update ReaderDatabaseSecrets with value from `reader DB secret w/ green` in table above
    - [ ]  Create `/medplum/prod/ReaderDatabaseSecrets` with value of `ReaderDatabaseSecret value` in table above
    - [ ]  Recreate each parameter in `readonlyDatabase.* parameters` in table above
    - [ ]  Redeploy
- [ ]  Enable data-warehouse lambda schedule

## Next day

- [ ]  Rectify CDK config with new RDS cluster (w/o any shutdowns/replacements)
- [ ]  Delete the k6 test Communications if unwanted; their identifier systems start with `pg-upgrade-`
- [ ]  Optional, once PgBouncer is out of the path: on green, re-store the master user's password as SCRAM. A cluster created on older Aurora versions may store it as MD5; PG18 still accepts MD5, but MD5 passwords are deprecated in PostgreSQL 18, and the RDS Data API (and the console's query editor) only accept SCRAM-stored passwords on PostgreSQL 14+. Setting the **same** password again stores it with PG18's default `password_encryption` (`scram-sha-256`); clients that have the plaintext password (the Medplum servers, psql) don't notice. Not before cutover: PgBouncer's `userlist.txt` holds only the password's MD5 hash, which can't answer a SCRAM challenge, so PgBouncer could no longer log in to green. Pass the password through a private file, not the command line:

    ```bash
    umask 077; f=$(mktemp)
    aws secretsmanager get-secret-value --secret-id <database secret> --query SecretString --output text \
      | jq '{DBClusterIdentifier: "<green cluster id>", MasterUserPassword: .password, ApplyImmediately: true}' > "$f"
    aws rds modify-db-cluster --cli-input-json "file://$f"; rm -f "$f"
    ```

- [ ]  Shutdown/terminate blue database
    - [ ]  If blue was a global database, remove its secondary and global database too
    - [ ]  Remove the rules between blue's and green's database security groups, then blue's database security group itself, if nothing else uses it; green's version-free security group is the one the next upgrade reuses
- [ ]  Delete the manual snapshot the major version upgrade created on green (`preupgrade-<green cluster>-<from>-to-<to>-<timestamp>`) once you no longer need it as a fallback; manual snapshots are kept until deleted
- [ ]  Shutdown/terminate PgBouncer server
- [ ]  Shutdown/terminate jumpbox
- [ ]  Clean up security groups
    - [ ]  Remove the jumpbox and PgBouncer rules from the database security groups first; a security group referenced by another group's rule cannot be deleted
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
| PgBouncer | PgBouncer | inbound | TCP 5432 | `MedplumSecurityGroup` | Medplum servers to PgBouncer | add (new SG) |
| PgBouncer | PgBouncer | inbound | TCP 5432 | jumpbox SG | psql, switchover script, and dashboard to PgBouncer | add (new SG) |
| PgBouncer | PgBouncer | outbound | all | `0.0.0.0/0` | PgBouncer to blue and green; apt through the NAT gateway | default; required |
| Blue's database SG, the SG on blue | blue | inbound | TCP 5432 | `MedplumSecurityGroup` | Medplum servers to blue before cutover | existing |
| Blue's database SG | blue | inbound | TCP 5432 | jumpbox SG | psql, switchover script, and dashboard to blue | add if missing |
| Blue's database SG | blue | inbound | TCP 5432 | PgBouncer SG | PgBouncer to blue | add |
| Blue's database SG | blue | inbound | TCP 5432 | green's database SG | green's subscription connects to blue | add |
| Blue's database SG | blue | inbound | TCP 5432 | other existing database clients, e.g. EKS | keep whatever else already connects to blue | existing |
| Green's database SG, version-free, e.g. `medplum-<env>-db-<region>` | green | inbound | TCP 5432 | `MedplumSecurityGroup` | Medplum servers to green after cutover | add (new SG) |
| Green's database SG | green | inbound | TCP 5432 | jumpbox SG | psql, switchover script, and dashboard to green | add (new SG) |
| Green's database SG | green | inbound | TCP 5432 | PgBouncer SG | PgBouncer to green | add (new SG) |
| Green's database SG | green | inbound | TCP 5432 | other existing database clients, e.g. EKS | clients repointed to green after cutover | add (new SG) |
| Green's database SG | green | inbound | TCP 5432 | itself | replication between database clusters in this group, i.e. the next upgrade's blue and green | add (new SG) |
| Green's database SG | green | inbound | TCP 5432 | blue's database SG | blue subscribes back to green, for a rollback after cutover | add (new SG) |
| Green's database SG | green | outbound | all, or TCP 5432 to itself and to blue's database SG | `0.0.0.0/0` or those groups | green's subscription connects to blue; the next upgrade's clusters connect to each other | default, or restrict |

- Don't attach a database security group to PgBouncer or the jumpbox. A member of a group gets every inbound rule that
  group grants, so PgBouncer would be reachable by every database client, and through the group's self rule it could reach
  every database cluster in it. Give PgBouncer and the jumpbox only their own groups, and let the database groups name them as sources.
- A security group does not let its members reach each other unless one of its rules names the group itself as the source;
  only a VPC's default security group has that rule built in. Green's group has that self rule so the next upgrade, whose
  blue and green both use it, can replicate between them. With restricted outbound rules, the matching outbound self rule
  is needed too. Without them, `CREATE SUBSCRIPTION` cannot reach blue and fails after its `connect_timeout`.
- Green's database security group and subnet group have no version in their names, and the next upgrade reuses them.
  Keep only database clusters in that group.
- An instance's allowed traffic is the union of its security groups' rules. The PgBouncer security group must keep its
  default allow-all outbound rule.
- If the database security groups are managed by infrastructure as code (Terraform, CDK), add these rules there; rules
  added by hand drift from it. Terraform's `aws_security_group` removes AWS's default allow-all outbound rule, so outbound
  rules must be declared.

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
