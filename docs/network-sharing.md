# LAN and WAN sharing

Helix stores encrypted file chunks on the group members' PCs. Group membership, file metadata, quota, and online contribution totals are part of the core state. LAN discovery is built in. The peer client also supports direct TCP connections and an optional rendezvous/relay client.

## WAN requirements

- Direct peer connections require a reachable TCP listener. Helix does not create router port forwards or Windows firewall rules.
- When direct connections fail, each member needs the same compatible rendezvous server address in `host:port` form. It is a raw TCP endpoint, not a `ws://` or `wss://` URL.
- The relay server in `packages/rendezvous` is a separate Node.js process. Build it with `npm run build:rendezvous`, then run it with `npm run rendezvous`. It listens on TCP port `49495` by default; set `HELIX_RENDEZVOUS_HOST` or `HELIX_RENDEZVOUS_PORT` to change the bind address or port. The hosting provider and its firewall must allow inbound TCP on that port.
- After the server has a public `host:port`, the group admin configures that address in the group's connection settings. New invites then carry the rendezvous address, and members connect to that same address. Existing invites do not gain it retroactively; create a fresh invite after configuring the relay.
- Building the service does not publish or host it. Until it is deployed to a reachable host and both peers show a relay connection, the group remains LAN-only or direct-connect only. The relay keeps only in-memory online registrations and pending sessions; it relays encrypted peer traffic and does not persist files.
- A public production deployment should add connection limits, abuse controls, uptime monitoring, and TLS or a trusted network boundary before inviting the public. This minimal relay is suitable for controlled deployment/testing, not a managed public service.

The WebDAV drive is a separate loopback-only Windows convenience and does not relay peer storage across the internet.
