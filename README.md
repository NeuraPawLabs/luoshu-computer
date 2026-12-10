# Luoshu Computer

Computer 0.7.0 uses device protocol v15. Install it with the matching Engine and enroll the device before using native Agents.

MIT-licensed local execution client for [Luoshu](https://github.com/NeuraPawLabs/luoshu). This repository contains the device runtime, wire protocol, and local tests. The main Luoshu repository contains Engine and Console. Dependencies retain their own licenses.

The supported target is Linux x64 with systemd 254+ user services and cgroup v2. Codex/OpenCode are installed and authenticated separately by each user.

## Install from GitHub

```sh
curl -fsSL https://raw.githubusercontent.com/NeuraPawLabs/luoshu-computer/main/scripts/templates/install-github-computer.sh | sh
luoshu-computer setup --server https://console.example --code '<pairing-code>' --name 'My computer'
luoshu-computer setup --server https://console.example --code '<new-pairing-code>' --name 'My computer' --replace
luoshu-computer status
luoshu-computer doctor
```

Get a registration code from **Devices → Add device**. Once the device is online, select it to open the development workspace. The installer needs curl, OpenSSL with Ed25519 support, Python 3, tar and flock; Node.js is bundled in the release. No GitHub login or user-managed signing key is needed.

`uninstall` removes the local Worker registration and credentials together with the service and program files. Use `setup --replace` when a new pairing code must replace an existing local registration.

## Local model catalog

The Worker discovers local model deployments from the account environment and reports the model catalog to Engine after connecting. Configure an OpenAI-compatible endpoint with `OPENAI_BASE_URL` and optionally `OPENAI_API_KEY`, or an Anthropic-compatible endpoint with `ANTHROPIC_BASE_URL` and optionally `ANTHROPIC_API_KEY`. `OPENAI_BASE_URL` defaults to the `/v1` path when no path is provided. Set `LUOSHU_OPENAI_PROTOCOLS` to a comma-separated subset of `openai_chat_completions,openai_responses` when the endpoint supports only one protocol.

The catalog contains model metadata returned by the endpoint's `/models` response. The Worker does not issue a model completion request while discovering the catalog. API keys remain in the Worker process and are never included in the catalog or `config.json`. Engine controls whether a reported deployment can be selected by other Workers.

The installer uses the repository's latest signed formal GitHub Release. It verifies the manifest against its embedded public key before downloading the archive, then checks the protocol, platform, digest, size and extraction paths. `LUOSHU_RELEASE_TAG=v0.7.0` selects a particular release. An absent or invalid signature stops installation and preserves existing state.

```sh
luoshu-computer stop
luoshu-computer update
luoshu-computer start
```

Setup remembers the installer-verified GitHub repository and signing key locally. Updates verify signed GitHub Releases with this pinned key and accept only official GitHub asset redirects. Updates require the service to be stopped. Activation and startup rollback are atomic. The device owner manages the release source and signing key settings locally.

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
  runtime/      Authenticated Worker connection
  engines/      Native Agent sessions and supervised processes
  development/  Directory access and interactive development sessions
  protocol/     Engine/device wire schemas, protocol v15
  shared/       Security, execution budgets and release validation
tests/         Behavioral suites grouped by module
scripts/       Runtime packaging, signing, publishing and installers
docs/          Device protocol, releases and import provenance
```

The root package owns all dependencies and the application version; there are no workspaces. `npm run build` emits `dist/lib`, and `npm run package` produces an archive containing `app/dist/main.js`, production dependencies and a bundled Node runtime. `npm run dev -- status` runs the public CLI from source.

The protocol directory is an explicit boundary: it may import Zod and Node utilities but not device runtime modules. Compare protocol changes with `packages/protocol/src` in the main Luoshu repository before release. Historical import hashes describe the original split, not the current file layout. Source release archives are made directly from the verified tagged Git tree; no secondary source-export tree is generated.
