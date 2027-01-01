<p align="center"><img src="assets/hero-en.png" alt="Agent Share — lend your idle agents to friends" width="100%"></p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-agent-share"><img src="https://img.shields.io/npm/v/dsh-agent-share?color=CB3837&amp;logo=npm" alt="npm"></a>
  <a href="https://github.com/AkaraChen/agent-share/releases/latest"><img src="https://img.shields.io/github/v/release/AkaraChen/agent-share?logo=github" alt="Release"></a>
  <a href="https://github.com/AkaraChen/agent-share/blob/main/package.json"><img src="https://img.shields.io/badge/License-MIT-blue" alt="License: MIT"></a>
</p>

<p align="center"><b>English</b> · <a href="README.zh-CN.md">简体中文</a> · <a href="docs/whitepaper/README.md">Whitepaper</a></p>

**Agent Share** is a DeepSeek Harness (DSH) plugin that lets you safely lend your Claude Code, Codex, and other agents to friends, without handing over your account or fiddling with networking.

- **Your account stays yours**: The agent keeps running on your computer. Friends never see your tokens, cookies, or API keys, and you won't trip any unusual-login alerts.
- **Your friend's code stays on their machine**: The agent reads and writes files in your friend's own project and runs commands on their computer, following the permissions of their current session.
- **No public IP needed**: Connect directly over a LAN or Tailscale, or use DS Harness Remote across networks without opening any ports.

Works with Claude Code, Codex, Antigravity, Grok Build, Kimi Code, Qwen Code, Pi, OpenCode, and more.

> **Read the [Technical Whitepaper](docs/whitepaper/README.md)** — *Where the model reasons, where the agent runs, and where the task executes can be three different machines.* See how Agent Share decouples the agent runtime from your project workspace (so Codex on a Linux server can run `xcodebuild` on your Mac) and defines clear data and permission boundaries.

## Install

Search for `dsh-agent-share` in the DSH **Plugin Manager**, or install it from the command line:

```sh
dsh plugin --profile desktop add dsh-agent-share   # Desktop
dsh plugin --profile web add dsh-agent-share       # Web
```

Reload DSH, then open **Settings → Plugins → Agent Share**.

<p><img src="assets/guide/en-01-install.png" alt="Open Plugins, add dsh-agent-share, and open Agent Share settings" width="100%"></p>

> Requires DSH ≥ 0.3.0-rc.1 on Linux (x64 or ARM64), Windows (x64), or macOS (Apple silicon with ARM64 DSH).
>
> If you'd rather not deal with versions and dependencies yourself, just tell your DSH:
>
> `Install and configure the dsh-agent-share plugin. Instructions: https://github.com/AkaraChen/agent-share/tree/main/dsh`

## Upgrading from v0.2.4 to v0.3.0

Upgrade the sharing machine first. Stop the gateway and back up its data directory and the plugin settings before upgrading. Keep the backup for rollback. Do not open a migrated database with the old gateway.

- **Runtime.** Use Node `^24.22.3 || >=26.13.1` and an ACP adapter compatible with your DSH version. The plugin upgrades managed v0.2.4 and `0.3.0-dev.0` pins to 0.3.0. If you set `binaryPath` or `AGENT_REMOTE_BIN`, replace that executable with 0.3.0 or later and retry. The official npm package verifies all four platforms against embedded SHA-256 values. On transfer errors it tries the same version on GitHub after the CDN. A checksum or version mismatch stops installation.
- **Sessions.** The first switch to the managed `current` command can change the ACP launch fingerprint and require a reconnect. This is separate from SSH host verification. New local sessions save history and native IDs under `<DSH_HOME>/agent-remote/data/local-acp/`. Protect that directory. The upgrade cannot recover in-memory mappings lost when v0.2.4 exited. Remote history stays on the gateway.
- **Access.** Settings migrate on load. The gateway adds per-agent model restrictions and device grants (migrations 0006 and 0007). Existing members keep their IDs and disabled agents. Old gateways cannot enforce the new restrictions or accept new Remote device logins. Upgrade both ends for new codes. Paired devices without a grant need authorization again. Direct SSH still uses the gateway's advertised capabilities.
- **Workspace.** DSH's own permissions now govern built-in model sessions, including older chats. The old session sandbox switches no longer apply. For shared agents, a failed isolation request stops the session without retrying on the host.

Maintainers can [repair the R2 mirror](docs/runtime-release.md) from the matching stable tag with `sync_r2_only` after the account, permissions and final checksums are verified. The branch rehearsal uses local storage only.

## Lend your agents to a friend

First, agree with your friend on how to connect:

| Your situation | Choose |
| --- | --- |
| Same LAN, or both on the same Tailscale network | **Direct IP** |
| Different networks, and both have [`ds-harness-remote`](https://github.com/liguobao/ds-harness-remote) installed | **DS Harness Remote** |

**Direct IP**

1. Under **Share Local Agents**, turn on **Direct IP** and pick a network interface your friend can reach (prefer Tailscale if you have it).

   <p><img src="assets/guide/en-02-direct-enable.png" alt="Turn on Direct IP, pick a reachable interface such as Tailscale, and click Enable" width="500"></p>

2. Expand **Shared Members → Add Member**, then enable the agents your friend may use. To limit an agent’s models, click the agent row to expand its model list, select the models, and save.

   <p><img src="assets/guide/en-03-direct-member.png" alt="Add a shared member, select allowed agents, and save" width="600"></p>

3. Click **Copy Share Link** and send it to your friend privately. The link may contain a password, so don't post it publicly.

   <p><img src="assets/guide/en-04-direct-copy.png" alt="Click Copy Share Link on the shared member row" width="500"></p>

**DS Harness Remote**

1. Both of you sign in to the same Remote Server.
2. Under **Share Local Agents**, turn on **DS Harness Remote**, click **Plugin settings** on that row, and in the third-party plugin authorization section allow the `sshDevice` stream for `dsh-agent-share`.

   <p><img src="assets/guide/en-05-remote-enable.png" alt="Turn on DS Harness Remote, open Plugin settings, and allow the sshDevice stream" width="500"></p>

3. Go to **Shared Members → Add Member**. If Direct IP is also on, select **DS Harness Remote**. Select the allowed Agents, expand each row to limit models, then click **Generate invitation code**. Send the full code privately. The first paired device to claim it gets these permissions. Possession does not identify a particular account.

   <p><img src="assets/guide/en-06-remote-invite.png" alt="Choose DS Harness Remote and generate a one-time invitation code" width="680"></p>

Disable or delete a member to revoke Agent access. Delete a pending member to cancel an unclaimed code. Remote pairing is separate. Revoke it on the Remote Server’s account security page.

## Use an agent a friend lent you

1. Under **Remote Agents**, click **Add Connection**.
2. Fill it in based on what your friend sent you:
   - An `agent-remote://` link: choose **Direct IP** and paste it in.

      <p><img src="assets/guide/en-07-borrow-direct.png" alt="Click Add Connection, choose Direct IP, paste the agent-remote:// link, and save" width="500"></p>

   - Paste the full Agent Share code in the address field or under **DS Harness Remote → Use invitation code**. The code appears in a masked field. Click **Accept invite** to redeem it. Wait for member access to be confirmed, check the selected device and save.

      <p><img src="assets/guide/en-08-borrow-remote.png" alt="Paste and accept the invitation code, then select your friend's device under Shared with me and save" width="570"></p>

3. Save and enable the connection, and check that the host fingerprint matches what your friend sees.

   <p><img src="assets/guide/en-09-connected-acp.png" alt="Verify the enabled connection and copy the ACP adapter package name from Components" width="570"></p>

Once connected, you can use your friend's agent in your sessions. To switch to it directly from the model selector in the **main session** (including picking a model and adjusting thinking effort), you also need an ACP adapter: copy the adapter's package name from **Components**, install it, and reload DSH.

<p><img src="assets/guide/en-10-main-session.png" alt="Pick a shared agent from the DSH main session model selector and choose model, thinking effort, and local workspace" width="720"></p>

> Reconnect using the saved device. Existing members retain their permissions, including disabled status. A new device needs an Agent Share grant even on the same account. Pairing alone or an old Remote code gives no Agent access. Upgrade Agent Share and agent-remote on both ends for new codes. If Remote does not allow an invitation to your own account, use Direct IP.

## FAQ

<details>
<summary><b>1. Can my friend see my account or the files on my computer?</b></summary>

No. Your credentials always stay on your computer, and your friend can only talk to the agents you've allowed.

</details>

<details>
<summary><b>2. Does my friend's code get uploaded to my computer?</b></summary>

The files don't, because the agent reads, writes, and runs commands inside your friend's own project. However, to get the job done, code snippets and command output from the conversation pass through your computer and are sent to the corresponding model provider. Only share with people you trust.

</details>

<details>
<summary><b>3. Do I need a public IP or router port forwarding?</b></summary>

No. Use Direct IP on the same LAN or Tailscale network, and DS Harness Remote across networks.

</details>

<details>
<summary><b>4. Does my friend need to install or sign in to the agent?</b></summary>

No. Your friend only needs DSH and the Agent Share plugin. The agent is the copy already installed and signed in on your computer.

</details>

<details>
<summary><b>5. Whose quota does my friend use?</b></summary>

Yours. Every conversation your friend has consumes your subscription quota or API usage, so keep that in mind before lending.

</details>

<details>
<summary><b>6. Does my computer need to stay on?</b></summary>

Yes. While your friend is using it, your computer must stay on and online, with DSH running and local sharing enabled. If your computer goes to sleep, your friend gets disconnected.

</details>

<details>
<summary><b>7. Can I lend only some agents? Can I lend to several people at once?</b></summary>

Yes. Add one member per person and choose which agents and models each can use. Saving with every model selected restores **All models**, including future additions. Agents without a model list use their default model.

</details>

<details>
<summary><b>8. How do I revoke a friend's access?</b></summary>

Delete the corresponding member under **Shared Members**. To stop all sharing immediately, turn off local sharing. To remove network access too, revoke pairing on the Remote Server’s account security page.

</details>

<details>
<summary><b>9. My friend can't connect. What should I check?</b></summary>

- **Direct IP**: Make sure your friend can reach the network interface address you picked (for example, you're both on the same Tailscale network), and check that your firewall isn't blocking the port.
- **DS Harness Remote**: Make sure you're both signed in to the same Server, and that you've allowed the `sshDevice` stream for `dsh-agent-share` in the third-party plugin authorization settings.

</details>

<details>
<summary><b>10. I got a host fingerprint mismatch warning. What now?</b></summary>

Stop and check the fingerprint shown in your friend's settings over a private channel. If it doesn't match, you may not be connecting to your friend's computer, so don't continue. If your friend cleared the plugin data or switched computers, the fingerprint is expected to change; accept it once you've confirmed.

</details>

<details>
<summary><b>11. I can't find my friend's agent in the model selector.</b></summary>

Using a remote agent in the main session requires the ACP adapter: copy its package name from **Components**, install it, and reload DSH.

</details>

## Related projects

- [`ds-harness-remote`](https://github.com/liguobao/ds-harness-remote): Remote access to DSH across devices. Agent Share uses it to share without a public IP.
- [`@zaimokuza/dsh-acp-adapter`](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter): Makes shared agents show up in the DSH main session's model selector.

To learn how it works or to contribute, see the [whitepaper](docs/whitepaper/README.md) and [architecture notes](docs/architecture.md).

## Star History

<a href="https://www.star-history.com/?repos=AkaraChen%2Fagent-share&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=AkaraChen/agent-share&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=AkaraChen/agent-share&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=AkaraChen/agent-share&type=date&legend=top-left" />
 </picture>
</a>

## License

MIT
