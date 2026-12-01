# Owner-only native development

The owner-native listener is independent of the Engine connection and its wire protocol. It does not create Engine conversations, tasks, runs, codebases, or leases. Version `owner-native-v1` uses the JSON commands and results in `src/protocol/development.ts`; this does not upgrade the separate Engine Worker protocol.

## Device setup

Run this feature under a dedicated Linux OS account. The existing Engine executors can launch unsandboxed native tools; they must not share this account or its readable files. Current `worker run` and Computer daemon processes take a shared account lock; `native-run` takes an exclusive lock. Both modes persist their role in the account's `.local/state/luoshu-account-execution`. A role marker blocks the other mode even while the service is stopped: a stopped unsandboxed Engine daemon may have left child processes or readable state, so stopping its parent is not proof of isolation. Older binaries and unrelated same-user programs do not participate in this guard: stop and disable legacy Computer services before enabling native development. There is deliberately no command to clear the account marker while native data may remain. For simultaneous assistant device execution, use a separate OS user with no access to the owner's directories, state, credentials, or Harness homes.

From the device terminal, establish the trusted issuer and stable account subject. Verify those identifiers through the account provider; do not use display names, email, or an identity supplied by the pairing HTTP client. Running this command is the device-side confirmation:

```sh
npm run worker -- native-pair --state /absolute/private/state --issuer https://accounts.example.com --subject stable-user-id
npm run worker -- native-run --state /absolute/private/state --root /absolute/workspace --origin https://console.example.com
```

`native-pair` returns a random proof valid for five minutes and one use. The proof already identifies the device-local owner and pairing generation. A different owner cannot obtain a proof until the binding is explicitly removed from the device. Proof and credential hashes are stored in a private local SQLite file; raw client credentials are returned only to the client.

Repeat `--root` for multiple allowed browsing/session-start directories and `--origin` for exact browser origins. Neither defaults to an Engine-managed configuration. Default listener is `http://127.0.0.1:47831`. Non-loopback binding requires `--tls-cert FILE --tls-key FILE`; certificates must be trusted by the client. `--host`, `--port`, `--codex-path`, and `--opencode-path` are optional. No wildcard origins or plaintext remote bind are accepted. A local Console may require browser local-network permission; HTTPS Console deployments should use a reachable TLS listener to avoid mixed-content restrictions.

The root list restricts browse, preview, repository discovery, and session working-directory selection. It is not an OS filesystem sandbox for Codex or OpenCode. The owner is running their own native tools. The interface must not label a reference directory read-only unless another local execution boundary actually enforces it.

## Client HTTP contract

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

Supported commands include `roots`, `roots_state`, `list`, `repository`, `sessions`, `history`, `active_sessions`, `preview`, `open`, `read`, `input`, `resize`, and `stop`. Existing `renew` is accepted but does not govern process survival. Harness IDs retain the legacy JSON field name `engine_session_id`; they are local Codex/OpenCode session IDs, not Engine conversation IDs. `codex_settings` is unavailable in this independent path; configure the owner's native Harness locally.

Output uses authenticated polling with `read {session_id,after}`. Advance `after` to the greatest consumed chunk sequence, and respect `truncated`/`next_sequence` on gaps. Stop polling on authentication failure. Detaching a client stops polling only; do not send `stop` on component unmount or client closure. On reconnect, first read active sessions and output. Never automatically replay an input after a network error, since delivery may be unknown. There is no unauthenticated device/session discovery route or WebSocket. Reads and writes reauthenticate, asynchronous results recheck before release, and new processes recheck before spawning.

Errors are JSON with an `error` field. Authentication returns `401 {"error":"Unauthorized"}` without directory or session metadata. Forbidden origins return 403 without CORS allow headers. Valid explicit origins get an OPTIONS preflight for POST with Authorization and Content-Type. Responses use `Cache-Control: no-store`; credentials are never accepted in query strings.

## Revocation, rebinding, and process lifetime

```sh
npm run worker -- native-revoke --state /absolute/private/state --credential-id a-uuid
npm run worker -- native-unbind --state /absolute/private/state
```

Revocation invalidates the named client credential immediately at the next request or pending-result check; native processes continue under local policy. Client detach and Engine outages do not stop processes. Stopping the listener gracefully stops its native processes; active PTYs are not recovered across a Worker crash or restart. Native Harness history remains in generation-specific homes, and its own explicit resume operation is available after restart.

Unbinding revokes every credential and pairing proof. The next owner's first authenticated command stops old generation processes and deletes their generation-specific Harness stores before admitting a new native session. Old session IDs, history catalogs, and credentials are not inherited. Working repositories and files are device resources and are not erased; a device administrator must separately sanitize/restrict directories before handing the machine to a new owner. Native provider login/configuration must be established separately inside each generation's dedicated `CODEX_HOME`/OpenCode XDG directories.

Engine `development_request` messages are denied even when an in-process development service exists. No Engine terminal output sink is attached. There is no Engine forwarding fallback, shared-device override, admin credential, or assistant preview route.
