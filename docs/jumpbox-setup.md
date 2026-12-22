# Provisioning a jumpbox on an EC2 instance

## Launch an EC2 Instance

The choices we used when launching an instance:

```
AMI - latest Ubuntu LTS:
  Ubuntu Server 26.04 LTS (HVM), SSD Volume Type

Architecture - thd default 64-bit (x86)
  x86_64

Instance type - current generation general purpose with 16 GiB memory; don't go smaller, the data equivalency check holds its whole comparison window in memory
  m8a.xlarge

Key pair - up to you

Network settings
  VPC - Your Medplum cluster's VPC; the launch form defaults to the default VPC, so change it before selecting security groups
    "Medplum<Name>/BackEnd/VPC

  Subnet - The public subnet collocated with your RDS writer node's AZ, e.g. us-west2a

  Auto-assign public IP - Enable since this is a jumpbox

  Firewall (security groups)
    Create a new "jumpbox" security group
    Inbound Security Group Rules: Add SSH w/ "My IP" as source type
    Then allow TCP 5432 from it on blue's and green's database security groups, and on the PgBouncer security group;
      see "Security groups" in docs/runbook.md. If infrastructure as code manages the database security groups, add the
      rules there instead of by hand.
```

The jumpbox must be in your RDS writer's AZ, and newer instance families are not offered in every AZ. Confirm
the instance type is offered there before launching:

```bash
aws ec2 describe-instance-type-offerings --region <region> --location-type availability-zone \
  --filters Name=instance-type,Values=m8a.xlarge --query 'InstanceTypeOfferings[].Location'
```

If it isn't, use `m8i.xlarge` or `m8i-flex.xlarge`; any current generation x86_64 instance with 4 vCPUs and 16 GiB works.

## Server setup

Update packages and install psql 18, make, [nvm](https://github.com/nvm-sh/nvm?tab=readme-ov-file#install--update-script), and [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/#debianubuntu).

```bash
sudo apt update
sudo apt upgrade -y
sudo apt install -y postgresql-client-18 make rsync

curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh | bash

curl -fsSL https://dl.k6.io/key.gpg | sudo gpg --dearmor -o /usr/share/keyrings/k6-archive-keyring.gpg
echo "deb [signed-by=/usr/share/keyrings/k6-archive-keyring.gpg] https://dl.k6.io/deb stable main" | sudo tee /etc/apt/sources.list.d/k6.list
sudo apt update
sudo apt install -y k6

touch ~/.pgpass
chmod 600 ~/.pgpass

sudo reboot
```

Reconnect after the server reboots; usually takes just a few seconds. If `apt update` rejected the k6 repository's
signature, install the standalone k6 binary from [GitHub releases](https://github.com/grafana/k6/releases) instead.

The runbook's `aws` commands and `scripts/get-initial-lsn.sh` don't need to run on the jumpbox; run them from wherever
you have AWS credentials, such as your laptop or AWS CloudShell.

Specify database usernames and passwords in `~/.pgpass`; a well-known file
used by `psql` and other postgres clients for sourcing database credentials:

```
*:5432:medplum:<username>:<password>
*:5432:green:<username>:<password>
*:5432:blue:<username>:<password>
*:5432:pgbouncer:pgbouncer_admin:<pgbouncer_admin-password>
```

The switchover script SSHes onto the PgBouncer server as `ubuntu` using the private key at
`~/.ssh/pgbouncer_key` (hardcoded in `src/switchover.ts`). Copy the private key of the PgBouncer
instance's key pair onto the jumpbox, lock down its permissions, and verify `sudo` works over SSH;
this also records the PgBouncer host key in `~/.ssh/known_hosts`:

```bash
# from your machine
scp <pgbouncer-key-pair>.pem jumpbox:~/.ssh/pgbouncer_key

# on the jumpbox
chmod 600 ~/.ssh/pgbouncer_key
ssh -i ~/.ssh/pgbouncer_key ubuntu@<pgbouncer-host> sudo service pgbouncer status
```

On your machine, add an SSH alias named `jumpbox`; `npm run sync-to-jumpbox` and the `scp` above use it:

```
# ~/.ssh/config
Host jumpbox
  HostName <jumpbox-public-ip-or-dns>
  User ubuntu
  IdentityFile ~/.ssh/<jumpbox-key-pair>.pem
```

On the jumpbox, install NodeJS 26 and make it nvm's default; `npm run sync-to-jumpbox` runs `npm ci` with the default
version. The OpenTUI dashboard needs at least 26.9.0, the first release with `node:ffi` enabled by default; `engines`
stops at 27 because `node:ffi` is still experimental and may change in a new major:

```bash
nvm install v26
nvm alias default 26
```

From your machine, sync this repository to the jumpbox. The first sync also installs dependencies with `npm ci`:

```bash
npm run sync-to-jumpbox
```

Re-run it whenever you change code locally; it only copies changed files, runs `npm ci` only when
`package.json` or `package-lock.json` changed, and never touches `db.config.json`, `node_modules`, or k6
output on the jumpbox. Preview with `npm run sync-to-jumpbox -- --dry-run`.

On the jumpbox, set database connection details; the `make psql-*` targets read them from `db.config.json` too:

```bash
cd medplum-postgres-upgrade
cp db.config.template.json db.config.json
```

Verify postgres connectivity by attempting to connect to your blue, green, and
PgBouncer databases. You can also safely run the switchover script (it runs in dry run
mode by default) to further verify connectivity and start verifying switchover preconditions
if appropriate:

```bash
make psql-blue
make psql-green
make psql-proxy
make psql-pgbouncer

# --max-precheck-lag-bytes and --replication-wait-ms are required; see the runbook for choosing production values
npm run switchover -- --equivalency-start "$(node -e 'console.log(new Date(Date.now() - 3600e3).toISOString())')" \
  --max-precheck-lag-bytes 1048576 --replication-wait-ms 2000
```
