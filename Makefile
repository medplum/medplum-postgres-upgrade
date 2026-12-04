psql-blue:
	psql -p 5432 -U <username> -h <blue-database-host> medplum

psql-green:
	psql -p 5432 -U <username> -h <green-database-host> medplum

psql-proxy:
	PGSSLMODE=require psql -p 5432 -h <pgbouncer-host> -U <username> medplum

psql-proxy-blue:
	PGSSLMODE=require psql -p 5432 -h <pgbouncer-host> -U <username> blue

psql-proxy-green:
	PGSSLMODE=require psql -p 5432 -h <pgbouncer-host> -U <username> green

psql-pgbouncer:
	PGSSLMODE=require psql -p 5432 -h <pgbouncer-host> -U pgbouncer_admin pgbouncer
