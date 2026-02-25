# Injest Server & Client

Simple Express + SQLite service to register and track clients via periodic pings, plus a client helper that registers and pings every 60s by default. Install scripts and systemd units are provided for both server and client.

## Server

- Entry: `inhjest-server.js`
- DB: SQLite at `DB_PATH` (default `injest.db` in the working directory)
- Auth: master token header `X-Master-Token` for register/list, client `X-Api-Key` for ping
- Rate limits: global + tighter per-endpoint limits

### Env (.env example)
```
MASTER_TOKEN=changeme-master-token   # required
PORT=4000
DB_PATH=injest.db
GLOBAL_WINDOW_MS=900000
GLOBAL_MAX=500
```

### API
- `POST /api/injest/register` (master header) -> `{ api_key, ip, serverName }`
- `POST /api/injest/ping` (client api key) -> `{ status, ip, last_seen }`
- `GET /api/injest/servers` (master header) -> `{ servers: [...] }`
- `GET /api/injest/servers/:apiKey` (master header) -> `{ server }`
- `GET /api/injest/health` -> health check

### Install as service
```
cd /path/to/inhjest
sudo INSTALL_DIR=/opt/inhjest ./install_inhjest_server.sh
```
Service: `inhjest-server.service`

## Client

- Entry: `client/inhjest-client.js`
- Behavior: registers once (needs master token), stores api key, then pings every 60s (configurable)
- Default server URL is `https://nohj.dev` (override with env)
- Sends host stats with each ping: uptime, loadavg, cores, memory, network interfaces, privilege flags, and top processes (best-effort)

### Env (.env example)
```
INJEST_SERVER_URL=https://nohj.dev           # default; override if self-hosted
INJEST_MASTER_TOKEN=changeme-master-token    # needed for initial register
INJEST_CLIENT_NAME=                          # defaults to hostname
INJEST_PING_INTERVAL_MS=60000
# INJEST_API_KEY_PATH=                       # optional override for api key storage
```

### Install as service
```
cd /path/to/inhjest/client
sudo INSTALL_DIR=/opt/inhjest-client ./install_inhjest_client.sh
```
Service: `inhjest-client.service`

### Run manually
```
node client/inhjest-client.js
```

## Stats API
- `GET /api/injest/stats` (master header) -> `{ servers: [...] }` includes latest stats blob per client.
- `/api/injest/ping` accepts `stats` object in the body; payloads over `STATS_MAX_BYTES` (default 60KB) are rejected.

## Notes
- Ensure Node.js/npm are installed on the target host.
- The install scripts copy the project into `INSTALL_DIR`, install production deps, create a default `.env` if missing, install systemd units, reload daemon, and start the services.
- Adjust the service `User`/`Group` in the unit files if you prefer a non-root user.
- For dashboard integration, set `INJEST_SERVER_URL` and `INJEST_MASTER_TOKEN` in the main app so it can proxy to `/api/injest/stats` for the new Inhjest tab.

