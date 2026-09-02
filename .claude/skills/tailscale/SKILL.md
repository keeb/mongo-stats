---
name: tailscale
description: Install Tailscale on remote VMs over SSH and sync tailnet machine inventory via swamp. Use when the user wants to install and authenticate Tailscale on an Alpine VM with an auth key, fetch a Tailscale IPv4 address, or parse `tailscale status --json` output into per-machine resources. Triggers on "install tailscale", "tailscale up", "tailscale auth key", "tailscale ip", "tailnet inventory", "sync tailnet", "tailscale status json", "@user/tailscale/node", "@user/tailscale/net", "@keeb/tailscale", or "setup-tailscale".
---

# tailscale

Swamp extension for installing Tailscale on remote VMs over SSH and syncing
tailnet machine inventory. Two models, no shared `globalArguments` (only the
node model takes SSH config).

## Dependencies

- `@keeb/ssh` — required. Provides shared SSH helpers; the node model imports
  `sshExec` from `lib/ssh.ts`.

## Models

### `@user/tailscale/node`

Install Tailscale on a remote Alpine VM, authenticate it with an auth key, and
record the resulting Tailscale IPv4.

- **globalArguments**:
  - `sshHost` (string, required) — IP/hostname of the running VM
  - `sshUser` (string, default `root`)
- **methods**:
  - `install(authKey)` — runs
    `apk add tailscale && rc-update add tailscale default && service tailscale start`,
    then `tailscale up --authkey=<authKey>`, then captures `tailscale ip -4`.
- **resources**: `result` (lifetime `infinite`, gc 10) — fields `success`,
  `tailscaleIp`, `output`, `timestamp`.

### `@user/tailscale/net`

Parse a `tailscale status --json` blob and write one named resource per machine
in the tailnet.

- **globalArguments**: none.
- **methods**:
  - `sync(statusJson)` — `statusJson` is the raw stdout of
    `tailscale status --json`. Walks `Self` plus every entry under `Peer`.
    Resource name is the first DNS label (e.g. `db01` from
    `db01.tailnet.ts.net`), falling back to lowercased `HostName`. Picks the
    first IPv4 from `TailscaleIPs`.
- **resources**: `machine` (lifetime `infinite`, gc 10) — fields `hostname`,
  `dnsName`, `tailscaleIp`, `online`, `os`, `lastSeen`, `timestamp`.

## Configuring model instances

The node model needs `sshHost` wired from another model's output (typically a
Proxmox/cloud provider that exposes a VM IP). Use a CEL expression in
`globalArguments`. Pull the auth key from a vault — never hard-code it.

```yaml
models:
  - name: tailscaleInstaller
    type: "@user/tailscale/node"
    globalArguments:
      sshHost: ${{ models.fleet.vms[inputs.vmName].ip }}
      sshUser: root

  - name: tailnet
    type: "@user/tailscale/net"
```

## Workflow examples

Install Tailscale on a freshly created VM, then refresh inventory:

```yaml
jobs:
  install:
    steps:
      - id: auth
        model: keebDev02
        method: authenticate
      - id: start
        model: fleet
        method: start
        with:
          vmName: ${{ inputs.vmName }}
        needs: [auth]
      - id: tailscale
        model: tailscaleInstaller
        method: install
        with:
          authKey: ${{ vault.tailscale.authKey }}
        needs: [start]
      - id: sync
        model: tailnet
        method: sync
        with:
          statusJson: ${{ shell("tailscale status --json") }}
        needs: [tailscale]
```

The `fleet.start` step (or whatever provider exposes the VM IP) must run before
the `install` step so the CEL expression for `sshHost` has a value.

## Running

```bash
# Install tailscale on a single VM (one-shot)
swamp model run tailscaleInstaller install \
  --arg authKey=tskey-auth-xxxxxxxxxxxx

# Sync tailnet inventory from a captured status blob
swamp model run tailnet sync \
  --arg statusJson="$(tailscale status --json)"
```

## Gotchas

- **SSH host key checking is disabled** in `lib/ssh.ts`
  (`StrictHostKeyChecking=no`, `UserKnownHostsFile=/dev/null`). Acceptable for
  ephemeral VMs; treat long-lived targets as untrusted.
- **Auth key is interpolated into the shell command unquoted**
  (`tailscale up --authkey=${authKey}`). Pull from a vault and stick to the
  standard `tskey-auth-...` format — no quotes, spaces, or shell metacharacters.
- **`sshHost` must resolve to a real IP** before `install` runs. The model
  throws `sshHost is required — VM must be running with an IP` if the CEL
  expression evaluates to empty.
- **`install` is Alpine-specific**: it uses `apk` and OpenRC (`rc-update`,
  `service`). It will not work on Debian/Ubuntu/RHEL hosts without porting.
- **`sync` does not call `tailscale status` itself** — the caller must capture
  the JSON output (typically via a shell step or a separate model) and pass it
  in as the `statusJson` argument. The model is a pure parser.
- **First IPv4 only**: `sync` records only the first IPv4 from `TailscaleIPs`;
  IPv6-only nodes get an empty `tailscaleIp`. Hosts with no `HostName` are
  skipped entirely.
- **Resource key collisions**: `sync` uses the first DNS label as the resource
  name. Two tailnets sharing short names will collide and overwrite each other
  on each run.
- **Re-running `install` is safe** — `apk add` and `rc-update add` are
  idempotent — but `tailscale up --authkey=...` will re-authenticate the node
  every time. Use a reusable or ephemeral key as appropriate.
