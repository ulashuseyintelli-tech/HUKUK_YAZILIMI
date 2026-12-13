# F03 authenticated read-only profile

An independent, default-off entry for task inspection. It is not registered with the
normal runtime, Prisma, the legacy passive profile or existing restart tasks.
Nothing here authorizes activation or changes the primary. No schema migration.

## Process contract

The trusted host calls `supervise(spawnRole, config, onClosed, guard)` in supervise.cjs.
For non-lab use, guard must synchronously attest the current OS protection before
each spawn, on heartbeat and on either side of every HTTP exchange. There is no
live CLI switch. Never substitute a constant for the guard.

The host must verify the sealed release including native modules, current DB target,
backup, maintenance and firewall state. It must supply already isolated child handles
with private stdin/stdout, piped stderr and tracked process identity. Bind worker.cjs
with exactly one role argument, F03_PROFILE=F03_AUTHENTICATED_READONLY and a clean
environment. Require separate low-privilege identities with no Docker control,
inherited credentials, administrator rights or direct fallback paths. Pin and enforce
the following image mapping before resume in a kill-on-close Job.

| Role | Guard-02 image slot | Permitted access |
|---|---|---|
| front | web | localhost listeners on 3002 and 8080, no outbound connections |
| broker | api | only the pinned IPv4 loopback PostgreSQL port |
| watch | observer | only the same port, independent connection and secret |

Only the broker and watch receive private connection records (database, port,
database OID, role OID, postmaster birth and separate login secrets). Broker accepts
typed requests only. Every data request checks the active account, active tenant,
role and token version in a read-only snapshot. Explicit GLOBAL grants are checked
separately for tasks and case numbers, with DENY precedence. The memory-only session
expires after one hour or replacement. The UI liveness check only validates the
session lease. Login, list, filters, history and logout are the entire business surface.
No dashboard, mutations, file picker, roster, notifications or scheduler.

The observer verifies the reader's PID, backend birth, state, database and identity.
Lost observation invalidates the process group. The host must independently confirm
process closure, Job termination, DB disconnection and closed maintenance before
releasing its dynamic network policy. The installed closed-maintenance host alone
does not implement this adapter. No restart or automatic return to the normal stack.

## Local verification

Use Node 24.18 and `npm ci --ignore-scripts` in this directory. Run `npm test`.
With the exact local Node and PostgreSQL images in test/isolated.cjs, run
`npm run test:isolated`. No pulls or published ports. The frontend has its own
network namespace. The driver uses private pipes and tmpfs, a reduced synthetic
schema and fixed credentials generated for each test. It checks permission changes,
denied operations, session invalidation and independent loss of each DB worker.
The wrapper PIDs belong to Docker exec, not a Windows Job attestation.

policy.sql is an **isolated fixture** and an immutable reference for column scope
and the observer function. Do not execute it in production. Its new NOLOGIN
metadata owner inherits pg_read_all_stats with no SET membership. Neither login
receives that membership. Only the watch can invoke the narrow function. There is
no change to shared PUBLIC grants. An authorized live installation would require
separate catalog provisioning, reviewed ownership, role and host isolation and
independent startup checks. Preserve maintenance until those controls are proved.
