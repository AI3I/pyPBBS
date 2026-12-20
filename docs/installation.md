# Installation

How to install pyPBBS on a Linux host with systemd: a Debian or Raspberry Pi
OS machine (the suite's own nodes run Debian 13 on Raspberry Pi 3B+ and on
VMs), or Fedora/RHEL-family. pyCluster, pyPBBS and pyAPRS install the same
way and pull in the same baseline packages.

## Requirements

- systemd, root access (`sudo`)
- Python 3.10 or newer (installed if the distribution offers it)
- Internet access during install, for packages and the GitHub checkout
- For radio use: a sound-card TNC (for example a Kits4Hams SHARI/SA818 board's C-Media
  USB audio) driven by Dire Wolf, or another KISS TNC

## Quick install

```bash
sudo git clone https://github.com/AI3I/pyPBBS.git /usr/src/pyPBBS
cd /usr/src/pyPBBS
sudo ./deploy/install.sh
```

Installing from `/usr/src/pyPBBS` also sets up console upgrades (see
`upgrades.md`). At a terminal, the installer offers to put pyPBBS behind
nginx at the end (optional; see `web-and-nginx.md`).

The installer prints where it saved the first SysOp sign-in:
`/root/pypbbs-initial-sysop.txt` (readable by root only).

## What install.sh does

1. Installs missing packages (next section), and sets up time
   synchronization if none is running.
2. Creates the `pypbbs` system user and group (added to `dialout` and `audio` for serial TNCs and USB sound cards).
3. Copies the application to `/home/pypbbs/pyPBBS` and installs a starter
   `config/pypbbs.toml` only if there is none (your config is never
   overwritten).
4. Installs and enables the systemd units: `pypbbs.service` (Telnet, RF, forwarding), `pypbbsweb.service` (both web listeners), `pypbbs-retention.timer`, plus
   `pypbbs-upgrade.path`/`.service` for console upgrades.
5. Installs logrotate rules, fail2ban jails for Telnet and web sign-in, and the SysOp control sudoers rule.
6. Starts pyPBBS and checks that its listeners answer (`/api/health` on the
   console and public listeners, and the Telnet ports).
7. Records what was installed in `/home/pypbbs/pyPBBS/data/deployment-state.toml`.

## Packages

All three apps install the same baseline, and only what is missing, on both
install and upgrade:

| Debian / Raspberry Pi OS | Fedora / RHEL | Why |
|---|---|---|
| `python3` | `python3` | Runs pyPBBS |
| `rsync` | `rsync` | Copies the application tree |
| `git` | `git` | Source checkout and console upgrades |
| `ca-certificates`, `curl`, `openssl` | same | HTTPS to GitHub and APIs, certificates |
| `sudo` | `sudo` | Service control helpers |
| `tar`, `gzip` | same | Pre-upgrade backups |
| `iproute2`, `procps` | `iproute`, `procps-ng` | Health and port checks |
| `sqlite3` | `sqlite` | Inspecting the database |
| | `policycoreutils` | SELinux file contexts |
| `chrony` (only if no time sync runs) | same | Accurate UTC timestamps |

**Radio hosts** also get Dire Wolf and its helpers:

| Debian | Fedora | Why |
|---|---|---|
| `direwolf` | `direwolf` | Software TNC (KISS TCP on port 8001) |
| `alsa-utils` | `alsa-utils` | Setting and saving audio levels |
| `libhamlib-utils` | `hamlib` | `rigctl` PTT, used by SHARI boards |
| `python3-serial` | `python3-pyserial` | Programming SA818 radios |

pyPBBS also installs, when available, `libportaudio2`, `python3-pyaudio` and
`python3-libgpiod` for its built-in modem and GPIO PTT.

A host counts as a radio host when it has a sound card. Override with
`PYPBBS_WITH_RF=1` (always) or `PYPBBS_WITH_RF=0` (never), for example
`sudo PYPBBS_WITH_RF=0 ./deploy/install.sh` on a VM. Radio packages are
optional: if one cannot be installed, the install continues and says so.

Set `PYPBBS_PKG_AUTO_INSTALL=0` to manage all packages yourself.

Radio hosts also get the `sa818` tool and `sa818.service` for SA818 modules
(Kits4Hams SHARI micro nodes); see [sa818.md](sa818.md).

Dire Wolf's own configuration (`direwolf.conf`, PTT method, audio device,
`MYCALL`) is per-station and is not written by the installer. The console's
Dire Wolf panel reads it and warns about common conflicts.

## Ports

| Port | What |
|---|---|
| 6300 | Telnet (`[telnet]`) |

| 8080 | SysOp console (`[web]`) |
| 8081 | Public pages (`[public_web]`) |
| 8001 | Dire Wolf KISS TCP (radio hosts) |

Both web listeners default to `127.0.0.1`. See `web-and-nginx.md` to open
them on the LAN or publish them through nginx.

## Other scripts

| Script | Purpose |
|---|---|
| `deploy/upgrade.sh` | Upgrade in place (see `upgrades.md`) |
| `deploy/repair.sh` | Re-apply files, units and permissions without changing versions |
| `deploy/doctor.sh` | Report service, listener and nginx health |
| `deploy/setup-nginx.sh` | nginx on 80/443 with optional TLS (see `web-and-nginx.md`) |
| `deploy/uninstall.sh` | Remove pyPBBS (`KEEP_DATA=1 KEEP_CONFIG=1` keep your data and config) |

## Useful environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PYPBBS_APP_DIR` | `/home/pypbbs/pyPBBS` | Where pyPBBS is installed |
| `PYPBBS_SOURCE_ROOT` | `/usr/src/pyPBBS` | Git checkout console upgrades use |
| `PYPBBS_WITH_RF` | `auto` | Radio packages: `auto`, `1`, `0` |
| `PYPBBS_PKG_AUTO_INSTALL` | `1` | `0` skips all package installs |
| `PYPBBS_BACKUP_DIR` | `/root/pypbbs-backups` | Pre-upgrade backups |
| `PYPBBS_BACKUP_KEEP` | `5` | Backups kept per kind (`0` = all) |
