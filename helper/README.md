# Boolean3d printer helper

A small program that runs at home, next to your 3D printers, so a slicer in a browser tab (Bambu Studio, OrcaSlicer,
PrusaSlicer at slicers.boolean3d.com) and your Boolean3d account can find them, send them prints, show progress and
the camera, and stop a print. It only calls out: no port to open on your router, no VPN.

One program for every printer it knows, through one driver per kind of printer (`drivers/`, see `DRIVERS.md`):
Bambu Lab, Klipper (Moonraker) and PrusaLink today; anyone can add a brand by writing one file.

## Install

On any Linux computer on the printers' network that stays on (a Raspberry Pi, a home server, a Klipper printer's own
Pi), with Node 18 or newer:

    curl -fsSL https://boolean3d.com/farm-helper/bambu-home/install.sh | sh

It installs to `~/boolean3d-bambu`, starts with the computer and again whenever it stops (systemd service
`boolean3d-bambu`). Its page, `http://<that computer>/`, shows a code to link it to your Boolean3d account.

- One Bambu Lab printer straight into your account: the line the Print panel shows (`... | sh -s -- <CODE> ...`).
- On a Klipper printer: the line **Add a printer > Klipper** shows (`klipper/install.sh`, same helper).
- A Raspberry Pi with nothing to type: the printer box image (`scripts/pi-box/` in the Boolean3d repository).
- Windows: the downloadable app (`bambu-home/app.mjs`, the same helper core with a window).

## Commands

    node ~/boolean3d-bambu/bambu-home/helper.mjs printers                 the printers found on this network
    node ~/boolean3d-bambu/bambu-home/helper.mjs add <address> [--password ..]   a printer by its address
    node ~/boolean3d-bambu/bambu-home/helper.mjs status                   what each printer says now
    node ~/boolean3d-bambu/bambu-home/helper.mjs code                     the code a browser types to pair
    sudo systemctl stop boolean3d-bambu                                   stop it

## What stays home

Printer addresses, serial numbers, access codes, passwords and API keys stay in the helper's file on that computer
(`~/.boolean3d-bambu.json`, readable by its owner only). Your account gets each printer's state, progress,
temperatures, and a camera picture only while you look.

## Self-hosting hardening options

All options below are optional (defaults keep standard behaviour) and go into the helper JSON file (`--file <path>`):

- `"allow": ["192.0.2.10"]` — strict target allow-list (IPs or hostnames). When present, `detect`, `probe`, MQTT links, FTPS/print uploads, camera streams, and `?to=` tunnels refuse any host not in the list (an empty array `[]` blocks all targets).
- `"tunnel": false` — disables the `?to=<host>:<port>` LAN TCP proxy (`403 Forbidden` on upgrade). Bambu Lab printers do not need it.
- `"search": false` — disables UDP 2021 SSDP listening, SSDP broadcasts, `:8883` subnet knocks, and cross-brand TCP sweeps.
- `"origins": ["https://slicer.example.com"]` with `"originsOnly": true` — restricts WebSocket origins to your self-hosted origin(s) and localhost, rejecting default third-party origins.
- `"autoPair": true` — skips the per-browser pairing code and grants full watch/print/control permissions automatically while still enforcing `origins`/`originsOnly`, `allow`, and `tunnel` (intended only when the helper is bound to loopback behind an authenticated reverse proxy / SSO).
- `"cloud": false` — disables outbound account syncing even if `server`/`key` fields exist in config.
- `"tabHost": "127.0.0.1"` — binds the tab link and the ephemeral file shelf to loopback only (for reverse-proxy deployments; proxied HTTP requests carrying `X-Forwarded-For`/`X-Real-IP` cannot access the local pairing page).
- `"homeSync": { "dir": "/path/to/store", "key": "<secret>", "publicUrl": "https://slicer.example.com/home-sync" }` — optional self-hosted backend for `home-folder-sync.js` (syncs `/home/web_user` settings, presets, and printer config across browsers with AES-256-GCM sealing and 3-way merge; served under `/home-sync/`).

## Files

`FILES.txt` lists every file the helper runs from; the install copies exactly those. `bambu-home/` is the core (tab
link, account link, pairing, the printer box), `drivers/` one file per printer kind, `bambu.mjs` and `prusalink.mjs`
the Bambu LAN and PrusaLink protocols. Node's own modules only, no packages.

## Licence

MIT (`bambu-home/LICENSE`), Expresslane Equity LLC. Facts about Bambu Lab's LAN protocol come from MIT tools credited
in `bambu.mjs` (ha-bambulab, bambulabs_api); no Bambu code.
