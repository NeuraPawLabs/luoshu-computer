# Device development

In Console, open **Devices → Add device** and copy the generated command. Run it on the target device with the Linux account that owns the development files. The same Linux account can run the development service and a personal task Worker.

```sh
luoshu-computer setup \
  --server https://console.example.com \
  --code '<development-enrollment-code>' \
  --name 'Home development machine'
```

Setup registers and binds the device to the account that generated the code. It installs and starts `luoshu-computer-development.service`. Once the device is online, select it in Console to open its workbench. Private device state lives in `~/.local/share/luoshu-computer/development-state`. The Linux account's home directory is the default development root. Repeat `--development-root` to choose specific directories. These roots govern browsing and session working directories. Codex and OpenCode use the account's OS permissions and their own configuration in the device's development state.

## Task service on the same device

In the registered device's settings, open **Worker configuration** and generate a task connection code. Run `luoshu-computer connect-tasks --server URL --code CODE` under the current Linux account. The task service uses its own key and connects to the same device ID. Grant task Agents access in Console after it reports its environment. Tasks use the service account’s filesystem permissions. To share a common machine with a team, the device owner grants task execution to that team. Development access stays with the device owner.

## Connection and authorization

Computer opens an outbound WebSocket to `/ws/device-development`. The Engine verifies the registered device's Ed25519 signature and routes encrypted requests to it. The browser and Computer derive an AES-GCM key using P-256 ECDH and HKDF. Computer decrypts requests and calls its loopback listener.

The owner must have a valid Console session. The Engine issues a 60-second signed ticket, which Computer validates against its local enrollment and redeems once. All subsequent requests use the device-local credential inside the encrypted payload. Credentials expire after 12 hours. Revoking or deleting the device in Console closes its relay and blocks new access.

Terminal output is read by cursor. Losing the relay temporarily interrupts input and output in Console, while PTYs continue on the device. Console can reconnect to running sessions. Input with unknown delivery is never automatically resent. Stopping the development service stops its active PTYs. Codex and OpenCode session history remains available for explicit resume.

## Service commands

```sh
luoshu-computer status
luoshu-computer doctor
luoshu-computer restart
```

To revoke an individual device-local credential, use `luoshu-computer native-revoke --state /path/to/development-state --credential-id ID`. The local database stores only credential hashes.
