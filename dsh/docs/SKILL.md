---
name: agent-remote
description: Diagnose and manage local/remote agent-remote gateways, Tailscale/NIC addresses, passwordless agent-remote:// share links, and Remote PluginStream connections.
---

# Agent Share (`/agent-remote`)

Use the `agent_remote_manage` tool to inspect and manage `dsh-agent-share` safely without ever handling or exposing plaintext passwords.

## Available Actions (`agent_remote_manage`)

- **`status`**: Inspect binary status, local shared gateway state, detected local agents, remote server cards (redacted, zero passwords), ACP adapter sync status, ds-harness-remote P2P status, and network interfaces.
- **`list_interfaces`**: List local IPv4 network interfaces, including Tailscale (`100.64.0.0/10`) IPs & MagicDNS hostnames, LAN IPs, loopback (`127.0.0.1`), and wildcard (`0.0.0.0`).
- **`share_uri`**: Generate a passwordless `agent-remote://` share link for the running local gateway:
  - Direct: `agent-remote://admin@<host>:<sshPort>?fp=SHA256:...`
  - P2P (`transport: "dsh-remote-p2p"`): `agent-remote://p2p/<localHostDeviceId>`
- **`probe_local`**: Probe locally installed coding agents.
- **`probe_remote`**: Probe a configured remote server card by `serverId` (optionally `trustNewFingerprint: true` only after explicit user confirmation).
- **`toggle_gateway`**: Start or stop the local shared gateway (optionally updating `baseIp`, `sshPort`, `webPort`).
- The provider must authorize `dsh-agent-share · stream dsh-agent-share/sshDevice` in the local Remote third-party plugin settings. Remote uses the paired device identity. Never request a username, password, private key or port grant for this mode. Use the local Host ID for sharing. Ask users to upgrade both ends for PluginStream and explicitly re-save legacy cards.
- **`import_uri`**: Import a passwordless `agent-remote://...` share URI (direct or P2P) as a remote server card. Never pass plaintext passwords through this tool; users enter passwords directly in the DSH Settings modal or credentials vault.
