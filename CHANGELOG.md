# Changelog

All notable changes to pyPBBS should be recorded here.

## Unreleased

## 1.0.1 - 2026-12-20

First tagged release.

- Split the web interface onto two listeners, as in pyCluster and pyAPRS: the SysOp console on `[web]` (port 8080) and the public BBS page on `[public_web]` (port 8081; previously both shared 8080). Behind nginx the console is at `/sysop/`; the SysOp API never answers on the public listener. The public page still switches on and off live (`docs/web-and-nginx.md`).
- Replace `deploy/setup-nginx.sh` with the script shared by the suite: `/sysop/` and the public page on every hostname, optional `--sysop-host`, TLS modes `none`, `self-signed` and `letsencrypt`, rollback on failure, and reuse of an existing Let's Encrypt account. `--domain`, `--no-tls`, `--admin-allow` and `--admin-basic-auth` still work. Interactive installs offer to run it.
- Add console upgrades (Services, Software Upgrade; needs the SysOp password): a root-only systemd worker installs the newest tagged release from GitHub from a root-owned checkout in `/usr/src/pyPBBS`. `deploy/upgrade.sh` now takes a backup first, restores running services on failure, and checks the Telnet ports and both web listeners answer (`docs/upgrades.md`).
- Add an SA818 view for the radio module on Kits4Hams SHARI micro nodes: read the radio and program frequency, tones, squelch, bandwidth, volume and filters, saved to `/etc/sa818.conf` only when the module accepts every setting. Installs the shared `sa818` tool and `sa818.service` on radio hosts (`docs/sa818.md`).
- Install the package baseline shared with pyCluster and pyAPRS on install and upgrade, plus Dire Wolf, ALSA tools, Hamlib and pyserial on radio hosts, and a time-sync service when none runs (`docs/installation.md`).

Upgrading an older install: if nginx proxied everything to port 8080, re-run `deploy/setup-nginx.sh` (or proxy `/` to 8081 and `/sysop/` to 8080).
