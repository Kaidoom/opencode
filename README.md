# Fedlab for OpenCode Desktop

Fedlab 1.7.0 is a Rune 2.6 plugin for this Fedora desktop. It runs an OpenCode server inside a rootless Fedora container. The GUI, model servers and shared web workers stay where they already run.

## Source and prerequisites

This branch tracks Fedlab separately from OpenCode Desktop and [Inference](https://github.com/Kaidoom/opencode/tree/codex/inference-plugin). Clone it alongside the desktop checkout if you want to use the plugin type definitions in `../opencode`.

```sh
git clone --single-branch --branch codex/fedlab-plugin https://github.com/Kaidoom/opencode.git opencode-fedlab
```

Fedlab uses the host's existing llama-tools modules in `~/.local/lib/llama-tools` and settings in `~/.config/llama-tools`. These dependencies are managed separately. See [Installation and checks](#installation-and-checks) before installing.

## Start a desktop chat

Choose **New desktop chat…** on the **Sandbox disconnected** screen or in **Settings > Fedlab**. Pick a desktop folder. A fresh tab opens on OpenCode's local server. File and shell tools run directly on the desktop with your usual OpenCode permissions. The original lab tab stays separate. Canceling the picker leaves it unchanged.

OpenCode remembers the server for each tab. **+** inherits the active tab's server, even when the lab is disconnected and the draft shows a desktop path. Use **+** from a desktop tab for more desktop chats. Reconnect a saved persistent lab from **Settings > Fedlab** with **Start**. The default sandbox for `llama-local` and `llama-chat` does not select the server for OpenCode tabs.

## Start a session

1. Open the installed Rune desktop. If it was running during installation, quit and reopen it. Approve **Fedlab** when prompted. **Process** lets the trusted desktop helper run Podman. **Servers** lets it register the lab with Rune.
2. Go to **Settings > Fedlab** or **Settings > Servers**. Choose a profile. Use **Mount…** to share a desktop folder with any profile or **Use /work** to open its own workspace. Set the network switch before starting.
3. Click **Start**, then **Open**. Check for the amber **Sandbox** label below the composer and the expected directory. Recalling a prompt with Up inserts its text into the current draft. If the label is missing, wait for the lab to appear in Settings and click **Open** again before sending. Existing desktop chats stay on the desktop.
4. Select the desktop or flap model in the composer. Load the model with `llama-local` or `llama-chat` before sending a prompt. Fedlab does not start or stop inference. At connection it prefers the loaded desktop model, followed by the loaded flap model. It reads the active model IDs on connection. Reconnect to discover a newly introduced alias.

The label moves to the session header once you send a message. It appears only when the draft or session and the active server identify the same ready Fedlab lab. Desktop and unrelated remote sessions have no label. A sandbox with a writable desktop folder can still modify that folder.

## Unreal Benchmark

Fedlab detects `~/Applications/LocalModels/sandbox/unreal-benchmark-tools/preferences.json`. The launcher and its sibling `unreal-benchmark` Git project are separate dependencies. Close other editors and choose **Unreal Benchmark > Start**. Wait for the editor, map and MCP checks, then select **Open**. The model uses the trial's own `/work`, project instructions, UE5 MCP and optional headless Blender. The desktop MCP entries are independent. Set `blender.enabled` and `blender.device` in the preferences file before starting.

This profile has fixed private storage and no direct network. For an editor restart, stop PIE, save edits and follow the clean shutdown and project-only build procedure before running `ue-start`. Export anything worth keeping outside the lab before disposal. **Stop, Reset and quitting OpenCode delete the entire trial, including unsaved work.** A transient user service finishes cleanup if the desktop exits. It attempts a normal shutdown and can force removal of the trial's own containers. Reset waits for cleanup to finish. See the launcher README for recovery after a system interruption.

## Archive a conversation

1. Select a sandbox conversation. In **Settings > Fedlab**, click **Archive conversation** on that lab's row. Drafts and other labs have the button disabled.
2. Wait for the success notification before stopping or resetting the lab. Only completed messages are copied. Click again after a streaming reply finishes to include it.
3. Use **Open on desktop** in the notification or **Search sessions** (`Ctrl+Shift+F`) to find it later. Look for the lab name in brackets and the **Sandbox** folder. It stays available after the lab goes away.

The desktop copy is an ordinary OpenCode session with `~/Sandbox` as its working directory. Its messages live in OpenCode's database. The directory name appears in the location picker and **Desktop** in the header. Sending a prompt uses desktop tools and permissions. Select a desktop model in the composer to continue. The copy can contain sensitive tool outputs and attachments. It does not include a copy of the container filesystem or grants from the sandbox.

Saving an unchanged conversation again reuses the existing copy. OpenCode requires unique IDs, so Fedlab imports an updated conversation before marking its old desktop copy archived. A desktop copy with new messages or a changed title stays separate. **Stop**, **Reset** and quitting never trigger a save. The **Server write** permission lets Fedlab import and archive desktop sessions.

## Reset a temp lab

Choose **Reset** on a running temp profile in **Settings > Fedlab** or **Settings > Servers**. One click discards the container immediately and starts the same profile. It keeps the selected network setting and desktop mount. Save anything important first. Running jobs, chats, installed packages, private files and the contents of `/tmp` disappear. Changes in a mounted desktop directory survive.

Reset leaves Settings open. Click **Open** to start a new draft. If you close Settings and return to the discarded lab, a **Sandbox reset** screen covers the old conversation while Fedora starts. Once ready, Fedlab opens a fresh draft on the new server. Check the amber **Sandbox** label before sending. If a different tab was active, it stays selected.

The old server ID stays disconnected until Rune confirms the replacement draft is active. This prevents a switch to a different chat when the old tabs close. The inference server keeps running. For a fresh benchmark use the image's private `/work` with no mount.

**Stop** still asks before discarding a temp lab without restarting. Persistent profiles offer **Disconnect** and keep their contents. Both types support **Archive conversation**.

## Model selection

Fedlab matches a loaded alias to the model keys and `modelID` values under `providers["llama.cpp"].models` in the desktop OpenCode configuration. For example, a model named `Muse` with `modelID` set to `local-Muse-Glimmer-1.5` is selected as `llama.cpp/Muse`. OpenCode sends the server ID to Fusion. The lab inherits the display name, reasoning levels, capabilities, compatibility settings and limits. When the live context is available the output limit is capped at half of it. Host API keys, headers and transport settings are excluded.

Reloading inference leaves the lab connected to the same port. After changing models, select the matching entry in the composer before the next prompt. A single-model server can answer with the newly loaded weights while OpenCode still applies the previous selection's settings. Reconnect to discover a new alias or refresh the configuration. Save temporary work before stopping a disposable lab.

Save temporary results before reloading the Fedlab plugin or quitting OpenCode. Updated plugin files require approval again on the next load.

## Desktop settings in a lab

Fedlab reads `~/.config/opencode/opencode.json` when connecting a lab. It copies `snapshots`, `compaction`, `tool_output`, `media` and `timezone` when set. An explicit `"snapshots": false` disables new file snapshots, so session undo cannot restore those file changes. It leaves chat history and any existing snapshots intact.

The desktop model catalog supplies names, model IDs, capabilities, limits and compatibility settings. Map the desktop key `laptop-Qwen4-35B` to the server alias with `"modelID": "laptop-qwen4"`. The flap provider can then use the configured reasoning options and output limit even when the desktop is running a different model. The live server supplies the context length.

The helper selects the loaded model, generates private connections and forwards the supported permission rules and MCP settings. Desktop plugins, host commands, unrelated MCPs and API credentials stay outside the lab. Global agent instructions and additional directory permissions follow the shared sandbox settings. Refresh profiles updates the list in Settings. Start a new connection to reread desktop settings. Stopping a temp lab deletes its container, so save your work first.

## Sandbox permissions

Set `tools.sandbox.opencode_permissions` in `~/.config/llama-tools/config.json`. Fedlab appends these rules after the permissions inherited from desktop OpenCode. The last matching rule wins. Each entry in `tools.sandbox.sandboxes` can replace the entire list. Set `"opencode_permissions": []` on a profile to use the desktop rules alone.

For example, this removes directory prompts outside the working directory inside the lab, including `/tmp`. It leaves separate tool permissions and container mounts in place.

```json
"opencode_permissions": [
  { "action": "external_directory", "resource": "*", "effect": "allow" }
]
```

Use `"/tmp/**"` as the resource instead for a narrower exception. Supported effects are `"allow"`, `"ask"` and `"deny"`. Directory permissions also affect edits and shell commands. Any writable host folder mounted into the container remains writable. The desktop OpenCode configuration is unchanged.

Changes take effect on the next lab connection. Save work before stopping a disposable lab.

## Server identity

Each disposable lab gets a unique Rune server key. This includes Temp, Mounted and benchmarks. The key stays the same while that lab is running, including across profile refreshes and new conversations. Stopping and starting the lab, or quitting and reopening OpenCode, creates a new identity. Rune can forget the old lab's tabs without looking for those sessions in a fresh container.

Persistent profiles keep the same server key across reconnects to the same workspace. A persistent mount gets its own server key for the profile, resolved path and access mode. **Start** connects the lab. **Open** creates a draft on that server. If Rune has not listed the server yet, wait for it and click **Open** again.

## What persists

| Lab | Files available to OpenCode | Stop or quit |
| --- | --- | --- |
| **Temp** | Empty `/work` | The disposable lab, history, packages and terminal jobs are discarded. |
| **Mounted** or any temp profile with a mount | The selected desktop folder, mounted at `/work` | The desktop files remain. The disposable container and its history are discarded. |
| Any persistent profile with a mount | The selected folder, mounted at its original absolute path | The project and its path-specific container remain. Another launcher using the same container may stop it. |
| **Coding** | `/work` in `fedora-coding_persistent` | Disconnect closes only the OpenCode server. The lab, installed packages, work and independent tmux sessions stay available. |

Closing a tab leaves the server available. **Stop** asks for confirmation on temporary labs. Quitting Rune releases its temporary labs automatically. Save important files before quitting. On persistent labs, **Disconnect** keeps the lab. OpenCode history lives in the container under `/root/.local/share/fedlab-rune`. A fedlab rebase preserves the named `/work` volume and replaces the rest of that container, including the history. Disconnect before rebasing, destroying or stopping a lab.

Coding deliberately shares a lab with other clients using `coding_persistent`. For example, run `tmux -L llama list-sessions` inside Coding to find named model terminals. Join one from the desktop with `fedlab coding_persistent --attach dev`. Ordinary OpenCode terminals use their own PTYs. To keep a specific job alive across disconnects, start it in a named tmux session.

## Global instructions

Shared settings in `~/.config/llama-tools/config.json` control the global `AGENTS.md` for each connection. Set `tools.sandbox.opencode_agents` to `{"mode": "inherit"}`, `{"mode": "custom", "path": "~/rules/go.md"}` or `{"mode": "disabled"}`. A sandbox can override this field. The default copies `~/.config/opencode/AGENTS.md` into the private config for this connection. Project instructions remain separate. The Go benchmark and new benchmark profiles opt out by default.

## Benchmarks

Fedlab reads the shared image and temporary storage policy from `tools.sandbox.image` and `tools.sandbox.tmp`. Both `temp` and `persistent` profiles can override these settings. OpenCode follows the `llama-local` overrides. By default the helper clears disk-backed `/tmp` on a new container or a start from stopped. Reconnecting to a running lab leaves `/tmp` intact. Override `tmp.clean_on_start` per profile. A persistent lab keeps its existing image, storage type and tmpfs size until you disconnect and run `fedlab NAME --rebase` in Fish. The matching desktop `llama-tools` modules must also be installed. After `fedlab --build-benchmark NAME`, select **Refresh profiles**, **Start** and **Open**. Direct networking starts off. Disable web MCPs separately for a closed-book trial. For another attempt, save your results, discard the lab, start a new one and open a fresh conversation. An additional draft in a running lab shares its current files.

## Profiles, tools and access

- **Refresh profiles** reads the enabled sandbox definitions from `~/.config/llama-tools/config.json`, including desktop overrides. The disabled `none` profile corresponds to the normal desktop server. Add a named persistent profile with an explicit `lab` to select another compatible fedlab environment.
- Add `directory` to any profile for a default desktop mount. Without it, the lab uses its own `/work`. **Mounted** shares `~/llama-sandbox`. A temporary mount hides the image's `/work` contents until you start without the mount. A read/write mount lets the model change and delete real files. Use a separate profile with `"read_only": true` for inspection. A shared lab gives its processes access to the same files and local services. Choose **Temp** for separation.
- **Network off** blocks ordinary container networking. The configured inference and MCP connections still work. A persistent lab with a different network setting is left alone. Match the existing setting to connect. Anyone with write access to a lab can interact with services exposed to that lab.
- The helper generates a dedicated configuration for the two OpenAI-compatible endpoints. It allows model listing and chat completions only. The lab normally uses loopback ports 1234 and 8081 so the desktop Inference plugin sees familiar addresses. If occupied, private relay ports are assigned instead. The lab receives a temporary relay token. Host provider credentials, home directory, raw tools socket and Podman socket stay outside the lab.
- The four desktop MCP integrations inherit their enabled defaults at launch from `~/.config/opencode/opencode.json`. SearXNG starts enabled. Paimon, Playwright and Playwright Local start disabled. Use OpenCode's MCP controls for the selected server. Public Playwright handles public sites. Playwright Local reaches a site inside the lab at `http://127.0.0.1:5173` using a temporary desktop loopback forward. The configured local port is picked up on connection. Disabling a tool in the UI controls agent tool registration. The lab still has the corresponding relay capability.
- Desktop plugins and unrelated native integrations stay on the desktop. The lab uses its own OpenCode config, temporary server credentials and server storage. The model can use the shell to install packages in the container. Treat network-enabled folders as able to send your project data off the computer.

## Installation and checks

Run `python3 -I install.py` from this directory to reinstall. The installer puts the plugin in `~/.local/share/rune-opencode.stable/plugins/fedlab` and the helper in `~/.local/lib/opencode-fedlab`. Rune can request approval again after plugin code changes. The installer needs no RPM rebuild. It expects this desktop's shared llama-tools library and service, rootless Podman, Fedora dev image, Python with aiohttp, and packaged `/usr/share/opencode/opencode-cli`.

The app requests a child process per connected profile. Closing its control pipe ends the guest server. The helper supplies the CLI, generated settings and any selected instructions over the private startup pipe or the CLI's read-only mount. For an existing lab the helper stages the CLI under a private temporary directory inside the lab and removes it on disconnect. A small helper in the lab network namespace passes loopback sockets to the desktop process. Rune uses a random authenticated, loopback-only endpoint per connection.

Run the checks separately while the OpenCode **Temp** and **Mounted** servers are disconnected.

```sh
node tests/reset.cjs             # Check Reset and Stop with simulated Rune events
node tests/archive.cjs           # Check manual desktop imports and updates offline
python3 tests/models.py          # Check config inheritance, model IDs, effort and limits offline
python3 tests/permissions.py     # Test access decisions in fresh disposable labs
python3 tests/smoke.py           # Check server authentication, endpoints and MCP discovery
python3 tests/smoke.py --model   # Ask the selected model to create a marker in the disposable lab
python3 tests/lifecycle.py       # Check mount and reconnect in dedicated scratch labs
python3 tests/unreal_cleanup.py  # Check ownership and timeout handling offline
python3 tests/unreal_trial.py --dirty --quit  # Start, dirty and discard a real UE and Blender trial
python3 tests/agents.py          # Test instructions and snapshot capture with simulated replies
python3 tests/tools.py           # Test loaded Qwen4 on flap and a local Playwright page
```

To uninstall, disconnect labs, quit Rune and remove the two installation directories above. Persistent labs and their volumes are independent of plugin installation.
