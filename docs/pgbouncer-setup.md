# Provisioning PgBouncer on an EC2 instance

## Launch an EC2 Instance

The choices we used when launching an instance:

```
AMI - Ubuntu 24.04 LTS, not 26.04; its PgBouncer 1.22 is the version proven with the switchover script:
  Ubuntu Server 24.04 LTS (HVM), SSD Volume Type

Architecture - thd default 64-bit (x86)
  x86_64

Instance type - current generation general purpose. PgBouncer is single-threaded, so per-core speed and network bandwidth matter most. Err on the side of over-provisioning.
  m8a.2xlarge

Key pair - up to you

Network settings
  VPC - Your Medplum cluster's VPC; the launch form defaults to the default VPC, so change it before selecting security groups
    "Medplum<Name>/BackEnd/VPC

  Subnet - Collocated with your RDS writer node's AZ, e.g. us-west2a

  Auto-assign public IP - Should NOT have a Public IP since it's in private subnet
    Disable

  Firewall (security groups) - select an existing security group; its rules are in "Security groups" in docs/runbook.md
    Medplum<Name>-PgBouncer - create it first: SSH from the jumpbox security group, and TCP 5432 from
      MedplumSecurityGroup (the Medplum servers) and the jumpbox security group
    Don't also select the database security group; the database security groups name this group as a source instead
```

`m8a.2xlarge` has 8 physical cores at 4.5 GHz and 3.75 Gbps baseline / 15 Gbps burst network bandwidth; the `m5.2xlarge`
we used previously has 2.5 / 10 Gbps. PgBouncer must be in your RDS writer's AZ, and newer instance families are not offered
in every AZ. Confirm the instance type is offered there before launching:

```bash
aws ec2 describe-instance-type-offerings --region <region> --location-type availability-zone \
  --filters Name=instance-type,Values=m8a.2xlarge --query 'InstanceTypeOfferings[].Location'
```

If it isn't, use `m8i.2xlarge`, which has the same network bandwidth. Avoid `-flex` variants here; their baseline network
bandwidth is half that of the non-flex equivalent.

## Server setup

### Verify network access

Before installing anything, confirm the two network paths PgBouncer needs that SSHing in does not exercise:

```
# outbound internet through the NAT gateway, needed for apt; hangs if the private subnet has no NAT route
sudo apt update

# PgBouncer to blue on 5432; should print "succeeded", times out if the database security group
# lacks the rule allowing the PgBouncer security group
nc -zv <BLUE-rds-cluster-endpoint-goes-here> 5432
```

Once green exists, repeat the `nc` check against the green cluster endpoint.

### Install PgBouncer

Update packages and install pgbouncer. Note that a somewhat outdated version of PgBouncer is available
in the default Ubuntu apt repositories.

```
sudo apt update
sudo apt upgrade -y
sudo apt install -y pgbouncer
```

### Create self-signed certificate

This step is only necessary if you want to allow and or require clients to connect to PgBouncer
using SSL. If you do opt to use a self-signed certificate, you must ensure Postgres clients set
`rejectUnauthorized` to `false` or otherwise disable CA verification.

```
cd /etc/pgbouncer

# generate an unencrypted Ed25519 private key for accepting client connections
sudo openssl genpkey -algorithm ED25519 -out server.key

# generate a certificate for the private key
sudo openssl req -new -key server.key -days 3650 -out server.crt -x509 -subj '/C=US/ST=California/L=San Francisco/O=Medplum/CN=pgbouncer'

# lock down permissions
sudo chown postgres:postgres server.*
sudo chmod 600 server.key
sudo chmod 644 server.crt
```

### Configure PgBouncer

The cutover switches PgBouncer between two config files, `blue.pgbouncer.ini` and `green.pgbouncer.ini`, by repointing
the `/etc/pgbouncer/pgbouncer.ini` symlink and reloading. After the switch, the new file is PgBouncer's entire
configuration, so each file must contain the `[pgbouncer]` section, not only `[databases]`. PgBouncer rejects a reload
whose config lacks it, logging `main section missing from config file` while keeping the old config. To keep the two
files from drifting apart, put the shared settings in one file that both include.

Create the file `/etc/pgbouncer/common.pgbouncer.ini` with the following contents:

```
[pgbouncer]
# Client connections from all servers combined. Size it to the sum of every server task's pool maximum
# (`database.maxConnections`, default 50), background workers included, doubled for a rolling deploy, when old and
# new tasks connect at once. While the cutover's PAUSE holds requests, the servers' pools grow to their maximum, so a
# limit sized for normal traffic turns away thousands of requests. For example, 24 server tasks and 5 workers with
# 40 connections each need (24 + 5) x 40 x 2 = 2320. Each client uses a file descriptor; raise PgBouncer's
# LimitNOFILE to match (see "Raise PgBouncer's file descriptor limit" below).
max_client_conn = 3000

logfile = /var/log/postgresql/pgbouncer.log
pidfile = /var/run/postgresql/pgbouncer.pid
unix_socket_dir = /var/run/postgresql

listen_addr = *
listen_port = 5432

client_tls_sslmode = require
client_tls_key_file = /etc/pgbouncer/server.key
client_tls_cert_file = /etc/pgbouncer/server.crt

auth_type = md5
auth_file = /etc/pgbouncer/userlist.txt
admin_users = pgbouncer_admin
```

Create the file `/etc/pgbouncer/blue.pgbouncer.ini` with the following contents. Keep the `%include` line last: the
included file switches to the `[pgbouncer]` section, so anything after it would be read as `[pgbouncer]` settings.

```
[databases]
medplum = pool_mode=transaction pool_size=1000 dbname=medplum host=<BLUE-rds-cluster-endpoint-goes-here>
green   = pool_mode=transaction pool_size=1000 dbname=medplum host=<GREEN-rds-cluster-endpoint-goes-here>

%include /etc/pgbouncer/common.pgbouncer.ini
```

Create the file `/etc/pgbouncer/green.pgbouncer.ini` with the following contents, again with the `%include` line last:

```
[databases]
blue    = pool_mode=transaction pool_size=1000 dbname=medplum host=<BLUE-rds-cluster-endpoint-goes-here>
medplum = pool_mode=transaction pool_size=1000 dbname=medplum host=<GREEN-rds-cluster-endpoint-goes-here>

%include /etc/pgbouncer/common.pgbouncer.ini
```

The `%include` path must be absolute; PgBouncer resolves relative paths from its working directory. Use the same RDS
cluster endpoints as the `host` values in `db.config.json`: the switchover script compares them exactly.

Create/update the file `/etc/pgbouncer/userlist.txt` with contents similar to that shown below. In addition
to the user that connects to the Medplum database, specify another user `pgbouncer_admin` that will have
admin access to PgBouncer. You should use a strong password for the `pgbouncer_admin` user.

```
"medplum" "md5<md5(password + username)>"
"pgbouncer_admin" "md5<md5(password + username)>"
```

### Avoiding storing passwords in plaintext

To avoid storing passwords in plaintext, use the md5 postgres password format: the characters `md5`
followed by the md5 sum of the password and username concatenated. One way to securely generate these hashes without
entering your password as a command-line argument is to first create a file, e.g. `mypassword.txt`, that contains your
password and username with no spaces or other delimiters between them. For example, for the username `medplum`
and the password is `12345`, the contents of `mypassword.txt` should be `12345medplum`. Then run the following
command:

```
echo -n "md5"; printf %s "$(cat mypassword.txt)" | md5sum | awk '{print $1}'; rm mypassword.txt
```

The output for the `medplum` and `12345` combination should be `md5f740f98ed462f2f7af7a677b685be54c`. Note the
above command deletes the file containing the plaintext password to cleanup after itself. Repeat as necessary
for each username/password combination.

### Raise PgBouncer's file descriptor limit

PgBouncer uses a file descriptor for each client and each server connection: up to `max_client_conn` plus every
database's `pool_size`. Check the limit systemd gives it:

```
cat /proc/$(pgrep -x pgbouncer)/limits | grep 'open files'
```

If the soft limit is below about 16384, raise it. The restart in the next step applies it.

```
sudo mkdir -p /etc/systemd/system/pgbouncer.service.d
printf '[Service]\nLimitNOFILE=16384\n' | sudo tee /etc/systemd/system/pgbouncer.service.d/limits.conf
sudo systemctl daemon-reload
```

### Create symlinks and update permissions

Create a symlink from our blue config to `/etc/pgbouncer/pgbouncer.ini`, set some permissions, and restart PgBouncer:

```
cd /etc/pgbouncer
sudo mv pgbouncer.ini default.pgbouncer.ini
sudo chown postgres:postgres common.pgbouncer.ini blue.pgbouncer.ini green.pgbouncer.ini userlist.txt
sudo chmod 640 common.pgbouncer.ini blue.pgbouncer.ini green.pgbouncer.ini userlist.txt
sudo ln -s blue.pgbouncer.ini pgbouncer.ini

# the only time we want to `restart` instead of `reload` since the port pgbouncer listens on changed from 6432 to 5432
sudo service pgbouncer restart
```

Verify PgBouncer loaded the blue config: `sudo service pgbouncer status` should show it running, with no
`main section missing` or `cannot load config file` errors in `/var/log/postgresql/pgbouncer.log`, and
`SHOW DATABASES;` on the admin console (`make psql-pgbouncer` from the jumpbox) should show `medplum` pointing at blue.
The switchover script's precheck then verifies `green.pgbouncer.ini` matches the running config outside `[databases]`
and routes `medplum` to green.
