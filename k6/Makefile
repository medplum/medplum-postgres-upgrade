DATE := $(shell date +"%Y-%m-%d-%H%M%S")
export K6_WEB_DASHBOARD := true

# Required label for a constant run, e.g. `make constant RUN=slot`; the run ID adds a timestamp so every run is distinct
RUN_ID := $(RUN)-$(DATE)

.PHONY: test constant stress
test:
	k6 run -u 1 -d 3s create.js

constant: export K6_WEB_DASHBOARD_EXPORT := constant-$(RUN_ID).html
constant:
	$(if $(RUN),,$(error RUN is required: make constant RUN=<label>))
	k6 run -e RUN_ID=$(RUN_ID) --out csv=constant-$(RUN_ID).csv constant.js

stress: export K6_WEB_DASHBOARD_EXPORT := stress-${DATE}.html
stress:
	k6 run --out csv=stress-${DATE}.csv stress.js
