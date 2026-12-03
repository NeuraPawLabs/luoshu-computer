# Owner-only native development

The owner-native listener serves terminal and session traffic directly to the browser. Version `owner-native-v1` uses the JSON commands and results in `src/protocol/development.ts`. Engine stores a public connection descriptor and issues the initial access ticket when the owner opens a registered device.

## Device setup

Run this feature under a dedicated Linux OS account. The existing Engine executors can launch unsandboxed native tools; they must not share this account or its readable files. Current `worker run` and Computer daemon processes take a shared account lock; `native-run` takes an exclusive lock. Both modes persist their role in the account's `.local/state/luoshu-account-execution`. A role marker blocks the other mode even while the service is stopped: a stopped unsandboxed Engine daemon may have left child processes or readable state, so stopping its parent is not proof of isolation. Older binaries and unrelated same-user programs do not participate in this guard: stop and disable legacy Computer services before enabling native development. There is deliberately no command to clear the account marker while native data may remain. For simultaneous assistant device execution, use a separate OS user with no access to the owner's directories, state, credentials, or Harness homes.

### Enable entry from the device list

1. Add and activate the Computer Worker in the Console. Obtain its device ID from device settings or `luoshu-computer status` under the Worker account. Obtain your stable account ID from the trusted Engine. Use your account ID, which is distinct from your display name or email.
2. Switch to the dedicated development account. Bind the native service to that Engine, owner, and device ID. Use the exact native HTTPS origin reachable by your browser, including its port when applicable. HTTP is accepted for loopback development only.

   ```sh
   luoshu-computer native-bind --state /absolute/private/native-state \
     --issuer https://console.example.com --subject OWNER_ACCOUNT_ID \
     --device-id DEVICE_UUID --endpoint https://dev-machine.example.com:47831 \
     > "$HOME/native-development.json"
   ```

3. Install that public JSON as `native-development.json` in the separate Computer Worker's state directory, readable by that Worker account. The default Worker state path is `~/.local/share/luoshu-computer/state` under the Worker account. The file names the Engine origin, device ID, native origin, and binding ID. The next heartbeat publishes the native origin and binding ID. Enable the file after the Engine has the matching v11 extension. The Worker's copy may be shared across the two accounts. Keep the native state database and Harness homes private to the development account.
4. Under the development account, start the native service from the same state directory. For a directly reachable HTTPS listener, supply a certificate and key for that hostname. Use your service manager to keep the listener running. A local reverse proxy may terminate HTTPS and route the public origin to the default loopback listener.

   ```sh
   luoshu-computer native-run --state /absolute/private/native-state \
     --root /absolute/workspace --host 0.0.0.0 --port 47831 \
     --tls-cert /absolute/tls/fullchain.pem --tls-key /absolute/tls/privkey.pem
   ```

The bound Engine origin is an allowed browser origin. Now pick the device row in the Console. Engine only issues tickets to its registered owner. Computer independently checks its local binding and the signature issued by that Engine. Repeating `native-bind` with identical settings preserves the binding and native sessions. Changing the native origin rotates the binding ID and invalidates browser credentials issued through the previous origin. Publish the new descriptor when changing the origin. Changing the owner or registered device ID requires a local unbind. Source checkouts can use `npm run worker -- native-bind` and `npm run worker -- native-run` with the same arguments.

### Local pairing

For clients using the existing independent pairing flow, confirm the issuer and stable account subject directly on the device:

```sh
luoshu-computer native-pair --state /absolute/private/state --issuer https://console.example.com --subject OWNER_ACCOUNT_ID
luoshu-computer native-run --state /absolute/private/state --root /absolute/workspace --origin https://console.example.com
```

`native-pair` returns a random proof valid for five minutes and one use. The proof already identifies the device-local owner and pairing generation. A different owner cannot obtain a proof until the binding is explicitly removed from the device. Proof and credential hashes are stored in a private local SQLite file. The client receives the raw credential.

Repeat `--root` for multiple allowed browsing/session-start directories and `--origin` for exact browser origins. Neither defaults to an Engine-managed configuration. Default listener is `http://127.0.0.1:47831`. Non-loopback binding requires `--tls-cert FILE --tls-key FILE`; certificates must be trusted by the client. `--host`, `--port`, `--codex-path`, and `--opencode-path` are optional. No wildcard origins or plaintext remote bind are accepted. A local Console may require browser local-network permission; HTTPS Console deployments should use a reachable TLS listener to avoid mixed-content restrictions.

The root list restricts browse, preview, repository discovery, and session working-directory selection. It is not an OS filesystem sandbox for Codex or OpenCode. The owner is running their own native tools. The interface must not label a reference directory read-only unless another local execution boundary actually enforces it.

## Client HTTP contract

`POST /native/v1/access` accepts `{ "ticket": "…" }` as JSON with the bound Engine as the request's `Origin`. The ticket is a 60-second Ed25519-signed payload. Computer retrieves the public signing key from the configured Engine origin, verifies the issuer, owner subject, registered device, binding ID, audience and expiry, then consumes the ticket exactly once in local SQLite. The reply returns an opaque device credential with the local generation, registered device ID, expiry, and detected native Agent executables. The credential lasts 12 hours and can be revoked locally. An admitted browser keeps using it when Engine is unavailable.

`POST /native/v1/pair` with `Content-Type: application/json`:

```json
{"proof":"device-local-single-use-proof"}
```

Successful reply:

```json
{"credential":"random-bearer-secret","credential_id":"a-uuid","owner":{"issuer":"https://accounts.example.com","subject":"stable-user-id"},"generation":"a-uuid"}
```

Use the credential only for direct Worker requests. Do not send it to Engine or assistant tools. `POST /native/v1/commands` takes `Authorization: Bearer <credential>` and the existing development command JSON. Example request and reply:

```json
{"action":"roots"}
```

```json
{"action":"roots","roots":["/absolute/workspace"]}
```

Supported commands include `roots`, `roots_state`, `list`, `repository`, `sessions`, `history`, `active_sessions`, `preview`, `open`, `read`, `input`, `resize`, and `stop`. Existing `renew` is accepted but does not govern process survival. Harness IDs retain the legacy JSON field name `engine_session_id`; they are local Codex/OpenCode session IDs, not Engine conversation IDs. For a repository with a commit, `repository` reports `current_branch` when Git resolves the checkout. A `null` value indicates detached HEAD. The existing `default_branch` value is unchanged. `codex_settings` is unavailable in this independent path; configure the owner's native Harness locally.

Output uses authenticated polling with `read {session_id,after}`. Advance `after` to the greatest consumed chunk sequence, and respect `truncated`/`next_sequence` on gaps. Stop polling on authentication failure. Detaching a client stops polling only; do not send `stop` on component unmount or client closure. On reconnect, first read active sessions and output. Never automatically replay an input after a network error, since delivery may be unknown. There is no unauthenticated device/session discovery route or WebSocket. Reads and writes reauthenticate, asynchronous results recheck before release, and new processes recheck before spawning.

Errors are JSON with an `error` field. Authentication returns `401 {"error":"Unauthorized"}` without directory or session metadata. Forbidden origins return 403 without CORS allow headers. Valid explicit origins get an OPTIONS preflight for POST with Authorization and Content-Type. Responses use `Cache-Control: no-store`; credentials are never accepted in query strings.

## Revocation, rebinding, and process lifetime

```sh
luoshu-computer native-revoke --state /absolute/private/state --credential-id a-uuid
luoshu-computer native-unbind --state /absolute/private/state
```

Revocation invalidates the named client credential on the next request or pending-result check. Native processes continue under local policy. Deleting or revoking a device in Engine prevents new Engine tickets. Revoke on the device to invalidate an admitted browser before its credential expires. Client detach and Engine outages do not stop processes. Stopping the listener gracefully stops its native processes; active PTYs are not recovered across a Worker crash or restart. Native Harness history remains in generation-specific homes, and its own explicit resume operation is available after restart.

Unbinding revokes every credential and pairing proof, and disables the automatic ticket exchange. Remove `native-development.json` from the Worker to withdraw discovery from the Console. The next owner's first authenticated command stops old generation processes and deletes their generation-specific Harness stores before admitting a new native session. Old session IDs, history catalogs, and credentials are not inherited. Working repositories and files are device resources and are not erased; a device administrator must separately sanitize/restrict directories before handing the machine to a new owner. Native provider login/configuration must be established separately inside each generation's dedicated `CODEX_HOME`/OpenCode XDG directories.

Engine `development_request` messages are denied even when an in-process development service exists. No Engine terminal output sink is attached. There is no Engine forwarding fallback, shared-device override, admin credential, or assistant preview route.

## One-command development enrollment and relay

The Console's Add device flow can issue a development enrollment code. Run the command as the Linux account that owns the native development files. Do not run it with `sudo` or under the task Worker account. The command takes the native account's home directory as the default development root and may repeat `--development-root` for existing subdirectories inside that home.

```sh
luoshu-computer setup --mode development \
  --server https://console.example.com \
  --code '<development-enrollment-code>' \
  --name '家庭开发机'
```

This command acquires the native account lock before submitting the one-time code. It sends the Computer public identity and `mode=development` to the Engine. A successful reply is active immediately and includes the owner ID. The registration code is never persisted. The private native state is stored separately under `~/.local/share/luoshu-computer-development/development-state`; the signed Computer binary remains shared at `~/.local/bin/luoshu-computer` and the release directory remains shared. The setup installs and starts `luoshu-computer-development.service`.

The managed development daemon starts the owner-native listener on a loopback-only ephemeral port and opens an outbound WebSocket to `wss://console.example.com/ws/device-development`. The browser never needs a device hostname. Engine relays encrypted request envelopes only. The Computer decrypts a request with an ephemeral P-256 browser key and its stable relay P-256 key, calls its loopback listener with the configured Engine origin, then encrypts the response. Engine restarts or network loss do not stop the native PTY. Relay reconnects keep the same P-256 key during the daemon lifetime and do not replay an uncertain browser request.

The managed service lifecycle is separate from the task service:

```sh
systemctl --user status luoshu-computer-development.service
systemctl --user restart luoshu-computer-development.service
systemctl --user stop luoshu-computer-development.service
```

The usual `luoshu-computer status`, `start`, `stop`, `restart`, and `uninstall` commands continue to refer to the task service. The device's native service runs only on loopback. It does not bind an external socket and does not expose the development bearer to the Engine.
