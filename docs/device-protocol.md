# Device protocol

The current Computer and Engine builds use device protocol **v12**. The earlier Computer releases **v0.3.0**, **v0.2.0** and **v0.1.1** use v11, v10 and v8 respectively. Install a matching signed Computer package when upgrading Engine, then reconnect the device. The signed manifest declares the protocol version. Installers and automatic updates only accept their own protocol version, so upgrades across protocol versions use the [matching signed installer](releasing.md#installation-and-updates). Packaged releases target Linux x64 with systemd 254+ user services and cgroup v2. The build uses Node.js 22.17.1.

The Computer wire schemas in `src/protocol` and the Engine device wire schemas in `packages/protocol/src` must agree. Device identity (`device_id`), connection generation, conversation, native Agent session, native thread, and execution workspace have separate identities. Device reports describe observed services. Engine grants execution authority.

Native sessions require `role: "main"` or `role: "subagent"`, and every submission requires `output_schema`. Computer passes it to Codex as `turn/start.outputSchema`. Both roles have the same native execution path and use the device's configured permissions, tools, and authorized Codebases. Readiness requires the current `assistant_engine` service and Codex readiness checks.

The separate [development relay](owner-native-development.md#connection-and-authorization) signs its challenge with the `luoshu:development-relay:v2` domain. Owner commands still use the existing encrypted browser-to-Computer connection and credentials.

The authenticated owner command `{ "action": "list" }` starts in the Worker account's home directory. Include an absolute `path` such as `/` to browse another directory. The result carries `action`, the canonical `path`, `entries` and `truncated`. The owner `open` command requires `mode: "resume"` and the ID of a saved native session in the requested directory. The structured `chat_worker_info` reply contains `workspace.agents` and `workspace.platform`.

Native files use a size-and-SHA-256 manifest and bounded 512 KiB chunks on the authenticated device connection (four files and 128 MiB per direction). Inline files are not accepted by the native protocol. The receipt contains the manifest and checks, not file bytes. Engine acknowledges the exact delivery after import; Computer removes transport scratch files without removing the original output directory. Transfer caches expire after 24 hours from turn completion or the last receipt or chunk request, whichever is later.

A pre-reservation capacity refusal uses `DEVICE_AGENT_CAPACITY_UNAVAILABLE`. Engine can confirm a result for an interrupted turn after the turn has been checked against its original receipt. A job with a durable proof that its Codex turn never began reports `not_dispatched`. A submission past the native dispatch journal cannot use that proof. An interrupted turn and an approval response are reconciled against their original receipt, not retransmitted. Task execution, development and maintenance remain separate services. The device owner installs Agent tools such as Codex and OpenCode.

Run the protocol and runtime suites in both repositories before releasing a wire change. Runtime archives and launchers use `app/dist/main.js`.
