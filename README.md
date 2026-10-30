# Helix Drive

Helix is a Windows desktop app for a private, group-owned shared drive. Each member chooses a local folder and the amount of storage their PC contributes. File content is encrypted before it is shared between member devices.

## Install

Download the latest `Helix-Setup-*.exe` from [GitHub Releases](https://github.com/dxpdeagle/helix-drive/releases/latest), run it, and create a group or join using an invite from a trusted member. Invite QR images and pasteable codes both carry the same signed invite. A group admin reviews each request before the new device joins.

### Invite a friend

1. On the admin PC, open **Invite friends** and create an invite. Share the QR image or copy the invite code privately.
2. On the friend's PC, install Helix, choose **Join with an invite**, paste the code, choose their own storage folder and contribution, then submit the request.
3. Keep the admin PC and its relay connection online. On its Dashboard, open **Members** and choose **Approve** or **Decline** for the request.

Invites are access credentials, so do not post their QR or code publicly. Across different networks, the group also needs a reachable peer or the same public relay address configured on both PCs.

## In-app updates

Use **Check for updates** in the top bar. Helix checks public GitHub Releases, downloads only after you choose an available update, and asks to restart to install it.

## LAN and internet sharing

LAN discovery is built in. Internet sharing needs a reachable peer or the public WebSocket relay described in [`docs/network-sharing.md`](docs/network-sharing.md). The relay must be deployed and configured before creating an invite for a friend outside your network.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/dxpdeagle/helix-drive)

## Build from source

Requires Node.js 20 or later and npm.

```powershell
npm ci
npm run typecheck
npm run build
npm run dist
```

The Windows installer is written to `release/`. See [`docs/windows-drive.md`](docs/windows-drive.md) for the Explorer drive details.
