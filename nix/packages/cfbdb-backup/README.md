# cfbdb automatic backups

Owned by sysdef: runtime and deterministic tests in this directory; Home Manager
units in `nix/home/minibox-services.nix` for `firesquid@minibox-one`.

- Daily at **03:00 America/Chicago**, with `Persistent=true` for missed runs.
- Local PostgreSQL socket `/archive/postgresql/socket`, user `firesquid`, database `cfbdb`.
- Destination `/archive/postgresql/backups`, directory mode **700**, new dump mode **600**.
- Write a private temporary custom-format dump, validate with `pg_restore --list`,
  then atomically rename it. Failed dump/validation leaves previous backups intact.
- Keep the latest **30** timestamped `cfbdb-auto-*.dump` archives only. Manual repair
  snapshots and other files are never rotated. No database settings are changed.

Deploy with `./nix-update.sh --no-refresh`. The service uses an immutable Nix store
runtime with Bun and PostgreSQL 18 clients, not a checkout or a mutable runtime link.

```sh
nix build --no-link .#checks.x86_64-linux.cfbdb-backup
systemctl --user start cfbdb-backup.service
systemctl --user status cfbdb-backup.service cfbdb-backup.timer
journalctl --user -u cfbdb-backup.service
systemctl --user list-timers cfbdb-backup.timer
```

When taking over existing manually installed units, preserve them outside the
systemd unit directory before Home Manager activation; do not remove the old
runtime GC root until the new units have successfully backed up the database.

`pg_restore --list` checks archive structure, not a full restore. Recovery should
restore into a **new empty database** with compatible PostgreSQL clients and
validate it before replacing any live data. These local backups do not protect
against loss of the archive disk; no off-machine replication is configured here.
