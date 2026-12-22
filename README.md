## About

**Current runbook: Aurora PostgreSQL 16 → 18**

| Upgrade | Versions | When |
| --- | --- | --- |
| 16 → 18 | staging 16.9 → 18.6; prod 16.8 → 18.7 | staging December 2026; prod in progress |
| 12 → 16 | | October 2024 |

This repository contains a detailed [step-by-step runbook](https://github.com/medplum/medplum-postgres-upgrade/blob/main/docs/runbook.md) and
the supporting resources Medplum uses to upgrade the AWS RDS Aurora PostgreSQL database behind its hosted
service to a new major version without downtime.

For more context and discussion, read [the accompanying blog post](https://www.medplum.com/blog/zero-downtime-postgres-major-version-upgrade) on Medplum's blog,
which covers the 12 → 16 upgrade.
