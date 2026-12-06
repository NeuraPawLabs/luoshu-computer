# Luoshu Computer

Engine and Computer must use device protocol v12. Install the matching Computer release and reconnect the device before using native Agents.

MIT-licensed local execution client for [Luoshu](https://github.com/NeuraPawLabs/luoshu). This repository contains the device runtime, wire protocol, and local tests. The main Luoshu repository contains Engine and Console. Dependencies retain their own licenses.

The supported target is Linux x64 with systemd 254+ user services and cgroup v2. Codex/OpenCode are installed and authenticated separately by each user.

## Install from GitHub

```sh
curl -fsSL https://raw.githubusercontent.com/NeuraPawLabs/luoshu-computer/main/scripts/templates/install-github-computer.sh | sh
luoshu-computer setup --server https://console.example --code '<pairing-code>' --name 'My computer'
luoshu-computer status
luoshu-computer doctor
```

Get a registration code from **Devices → Add device**. Once the device is online, select it to open the development workspace. The installer needs curl, OpenSSL with Ed25519 support, Python 3, tar and flock; Node.js is bundled in the release. No GitHub login or user-managed signing key is needed.

The installer uses the repository's latest signed formal GitHub Release. It verifies the manifest against its embedded public key before downloading the archive, then checks the protocol, platform, digest, size and extraction paths. `LUOSHU_RELEASE_TAG=v0.1.0` selects a particular release. An absent or invalid signature stops installation and preserves existing state.

```sh
luoshu-computer update
```

Setup remembers the installer-verified GitHub repository and signing key locally. CLI and daemon updates verify signed GitHub Releases with this pinned key and accept only official GitHub asset redirects. Active work defers updates; activation and startup rollback are atomic. The device owner manages the release source and signing key settings locally.

For a trusted custom repository, set `LUOSHU_COMPUTER_REPOSITORY=owner/repository` and `LUOSHU_RELEASE_KEY=/trusted/public.pem` during installation. Static signed feeds are also supported with `setup --release-url https://downloads.example/computer --release-key /trusted/public.pem`. The manifest cannot replace the pinned trust key.

## Build and verify

Node.js 22+ and npm are required to build:

```sh
npm ci
npm run build
npm run lint
npm test
npm run package
npm run test:package
```

The self-contained Linux x64 output is `dist/computer/`. Packaging includes the current Node binary, native modules and licenses, and must run on Linux x64. Set `LUOSHU_NODE_LICENSE_FILE` if the Node distribution's LICENSE cannot be found automatically.

Tests in this repository cover the local runtime and protocol. Protocol changes must pass tests in both repositories before release. Initial source provenance is recorded in `docs/provenance/source-import.json`.

## Signed releases

GitHub Actions automatically builds and signs a version tag using the **LUOSHU_RELEASE_SIGNING_KEY** repository Secret, then publishes a formal Release. The Secret must match the public key in `release-public-key.pem` and the installer. Missing/mismatched keys stop publication; private keys are never committed or uploaded as release assets. See [Release procedure](docs/releasing.md) for one-time configuration, backup and tag commands.

Explicit local unsigned development bundles can still be prepared with `npm run release:prepare`; they are prereleases and cannot be installed through the signed GitHub installer.

See [Contributing](CONTRIBUTING.md), [Device protocol](docs/device-protocol.md) and [Security](SECURITY.md).

## Repository layout

```text
src/
  main.ts       Computer CLI entry
  cli/          Setup, service lifecycle, diagnostics, updates
  runtime/      Transport, task execution, delivery, local state and Git
  engines/      Native Agent sessions and supervised processes
  development/  Directory access and interactive development sessions
  maintenance/  Authorized repository maintenance
  protocol/     Engine/device wire schemas, protocol v12
  shared/       Security, execution budgets and release validation
tests/         Behavioral suites grouped by module
scripts/       Runtime packaging, signing, publishing and installers
docs/          Compatibility, release procedure and import provenance
```

The root package owns all dependencies and the application version; there are no workspaces. `npm run build` emits `dist/lib`, and `npm run package` produces an archive containing `app/dist/main.js`, production dependencies and a bundled Node runtime. A generated entry forwarder supports launchers written by pre-migration updaters; no workspace implementation is included. `npm run dev -- status` runs the public CLI from source. The low-level Worker CLI remains available through `npm run worker -- agents`.

The protocol directory is an explicit boundary: it may import Zod and Node utilities but not device runtime modules. Compare protocol changes with `packages/protocol/src` in the main Luoshu repository before release. Historical import hashes describe the original split, not the current file layout. Source release archives are made directly from the verified tagged Git tree; no secondary source-export tree is generated.

## Connect task execution to the same device

Open the registered device's **Device settings → Worker configuration** in Console and generate a task connection code. Run the command from Console under your current Linux account:

```sh
luoshu-computer connect-tasks --server https://console.example --code '<task-connection-code>'
```

The task service and development service use the same device ID and their own credentials, connections and state. Tasks run with the service account’s filesystem permissions. A shared machine uses the same enrollment flow. The device owner grants task execution to the team in Console. Configure Agent permissions and capacity from the registered device's settings. See [device development](docs/owner-native-development.md) for directory browsing, terminal resume and service commands.

`luoshu-computer uninstall` removes the installed user services and launcher for the current Linux account. Add `--purge true` to remove its local Computer state.
