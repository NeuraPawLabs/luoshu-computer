# Device protocol

Computer 0.7.0 uses device protocol **v15**. Computer 0.6.0 uses v14. Installers and updates validate the protocol version in the release manifest. Follow the [installation and enrollment steps](releasing.md#installation-and-updates) when updating Computer. Packaged releases target Linux x64 with systemd 254+ user services and cgroup v2.

The v15 schemas in `src/protocol` match the Engine device wire schemas in `packages/protocol/src`. `setup` enrolls a single Ed25519 key through `POST /api/devices/join`. The Worker connects to `/ws/worker`, signs `luoshu:device:v15:<nonce>:<device_id>:<connection_generation>`, and sends that signature and an observation with `auth`. The welcome frame contains `type`, `device_id`, `connection_generation`, and `heartbeat_ms`. The heartbeat frame contains only `type: "heartbeat"`. The device reports its platform, software and detected Agents. Registration does not grant permission to use an Agent. Engine sends the owner’s current Agent allowlist with each encrypted terminal command, and Computer enforces it after decryption.

After welcome, the Worker sends `{"type":"development","payload":{"type":"ready","binding_id":"…","public_key":"…","features":["native_commands","native_output"]}}`. The binding is a UUID and the key is an uncompressed P-256 point encoded as 87 base64url characters. The Engine replies with `{"type":"development","payload":{"type":"ready"}}`. The same envelope carries owner requests and responses, notice revisions, structured chat commands and results, and acknowledged chat output. Owner commands use the [encrypted browser-to-Computer connection](owner-native-development.md#connection-and-authorization). The Worker uses the original connection for request replies. The output relay resends an outstanding output batch after the next connection is ready until the Engine acknowledges it.

The authenticated owner command `{"action":"list"}` starts in the Worker account’s home directory. Include an absolute `path` such as `/` to browse another directory. The result includes `action`, the canonical `path`, `entries`, and `truncated`. The `open` command requires `mode: "resume"` and the ID of a saved native session in the requested directory. The structured `chat_worker_info` reply contains `workspace.agents` and `workspace.platform`.


Runtime archives and launchers use `app/dist/main.js`.
