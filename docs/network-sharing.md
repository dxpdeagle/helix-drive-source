# LAN and WAN sharing

Helix stores encrypted file chunks on the group members' PCs. Group membership, file metadata, quota, and online contribution totals are part of the core state. LAN discovery is built in. The peer client also supports direct TCP connections and an optional rendezvous/relay client.

## WAN requirements

- Direct peer connections require a reachable TCP listener. Helix does not create router port forwards or Windows firewall rules.
- When direct connections fail, each member needs the same public relay address. Helix accepts either a raw TCP `host:port` address or a secure WebSocket URL such as `wss://helix-relay.onrender.com/relay`.
- The included `render.yaml` deploys the rendezvous service as a Render Web Service on its free plan. Click the **Deploy to Render** button in the README, sign in to your own Render account, and approve the `helix-rendezvous` service. Render assigns a public `*.onrender.com` hostname; use `wss://<that-hostname>/relay` in Helix. The HTTP health route is `/healthz`.
- Alternatively, build the relay with `npm run build:core && npm run build:rendezvous` and run it with `HELIX_RENDEZVOUS_MODE=websocket npm run rendezvous`. In WebSocket mode the service listens on the hosting platform's `PORT` environment variable.
- After deployment, the group admin enters the relay URL in **Settings → Connection settings → Rendezvous/relay server**, saves, and restarts Helix. Create a fresh invite after configuring it; earlier invites do not gain the address retroactively. The friend installs Helix, joins with the new code/QR, and the admin approves the request.
- Render's free service can sleep when idle, so the first connection may take time to wake it. The relay keeps only in-memory online registrations and pending sessions; a service restart drops current relay connections. It relays encrypted peer traffic and does not persist files.
- A public production deployment should add connection limits, abuse controls, uptime monitoring, and TLS or a trusted network boundary before inviting the public. This minimal relay is suitable for controlled deployment/testing, not a managed public service.

The WebDAV drive is a separate loopback-only Windows convenience and does not relay peer storage across the internet.
