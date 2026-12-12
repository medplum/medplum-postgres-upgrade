# Connection details come from db.config.json (copy db.config.template.json and fill it in); passwords from ~/.pgpass.
cfg = $(or $(shell node -p "require('./db.config.json').$(1) ?? ''"),$(error $(1) is not set in db.config.json))

.PHONY: psql-blue psql-green psql-proxy psql-proxy-blue psql-proxy-green psql-pgbouncer

psql-blue:
	psql -h $(call cfg,blue.host) -p $(call cfg,blue.port) -U $(call cfg,blue.user) $(call cfg,blue.database)

psql-green:
	psql -h $(call cfg,green.host) -p $(call cfg,green.port) -U $(call cfg,green.user) $(call cfg,green.database)

psql-proxy:
	PGSSLMODE=require psql -h $(call cfg,proxy.host) -p $(call cfg,proxy.port) -U $(call cfg,proxy.user) $(call cfg,proxy.database)

psql-proxy-blue:
	PGSSLMODE=require psql -h $(call cfg,proxy.host) -p $(call cfg,proxy.port) -U $(call cfg,proxy.user) blue

psql-proxy-green:
	PGSSLMODE=require psql -h $(call cfg,proxy.host) -p $(call cfg,proxy.port) -U $(call cfg,proxy.user) green

psql-pgbouncer:
	PGSSLMODE=require psql -h $(call cfg,pgbouncer.host) -p $(call cfg,pgbouncer.port) -U $(call cfg,pgbouncer.user) $(call cfg,pgbouncer.database)
