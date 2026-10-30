# Helix Drive

Helix is a Windows desktop app for a private, group-owned shared drive. Each member chooses a local folder and the amount of storage their PC contributes. File content is encrypted before it is shared between member devices.

## Install

Download the latest `Helix-Setup-*.exe` from [GitHub Releases](https://github.com/dxpdeagle/helix-drive/releases/latest), run it, and create a group or join using an invite from a trusted member. Helix invite links can open the installed app; an admin still needs to approve each join request.

## In-app updates

Use **Check for updates** in the top bar. Helix checks public GitHub Releases, downloads only after you choose an available update, and asks to restart to install it.

## LAN and internet sharing

LAN discovery is built in. Internet sharing needs a reachable peer or a public TCP rendezvous relay. The relay service source and setup notes are in [`docs/network-sharing.md`](docs/network-sharing.md); adding a relay address in the app alone does not host one.

## Build from source

Requires Node.js 20 or later and npm.

```powershell
npm ci
npm run typecheck
npm run build
npm run dist
```

The Windows installer is written to `release/`. See [`docs/windows-drive.md`](docs/windows-drive.md) for the Explorer drive details.
