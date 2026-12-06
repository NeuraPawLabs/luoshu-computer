# Device development

In Console, open **Devices → Add device** and copy the generated command. Run it on the target device with the Linux account that owns the development files.

```sh
luoshu-computer setup \
  --server https://console.example.com \
  --code '<pairing-code>' \
  --name 'Home development machine'
```

Setup registers and binds the device to the account that generated the code. It installs and starts `luoshu-computer.service`. Once the device is online, select it in Console and open the development workbench from its details. Computer stores its configuration, Ed25519 identity, and authorization data under `~/.local/share/luoshu-computer/state`. Directory browsing starts in the Worker account's home directory. Use `/` or enter another absolute path to browse elsewhere. Computer resolves paths to their real locations and checks the Worker account's filesystem permissions.

The workbench groups running and recently saved sessions by directory. Open the owner terminal to resume a saved Codex or OpenCode session in its project directory. Start new development work in a development chat. Computer loads the account's exported Shell environment in that directory and applies the project's `mise` and `direnv` environment when those tools are available. The workbench uses the resulting `PATH` to find Codex and OpenCode. The Agents run as the same Linux user with their existing permission profiles, login, configuration and session history, including profiles selected by `CODEX_HOME` or XDG variables. They also inherit the Git configuration and credentials available to that Shell environment. A desktop keyring or SSH agent needs to be reachable from the user service for session processes to use it.

## Connection and authorization

Computer authenticates to Engine at `/ws/worker` with the enrolled device's Ed25519 key. Development frames use that authenticated connection. The browser and Computer derive an AES-GCM key using P-256 ECDH and HKDF. Computer decrypts requests and calls its loopback listener.

The owner must have a valid Console session. The Engine issues a 60-second signed ticket, which Computer validates against its local enrollment and redeems once. All subsequent requests use the device-local credential inside the encrypted payload. Credentials expire after 12 hours. Revoking or deleting the device in Console closes its relay and blocks new access.

Terminal output is read by cursor. Losing the relay temporarily interrupts input and output in Console, while PTYs continue on the device. Console can reconnect to running sessions. Input with unknown delivery is never automatically resent. Stopping the Computer service stops its active PTYs. Codex and OpenCode session history remains available for explicit resume.

## Service commands

```sh
luoshu-computer status
luoshu-computer doctor
luoshu-computer restart
```

To revoke an individual device-local credential, use `luoshu-computer native-revoke --state ~/.local/share/luoshu-computer/state --credential-id ID`. The local database stores only credential hashes.
