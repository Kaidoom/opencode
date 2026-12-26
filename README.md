# Inference for OpenCode Desktop and Terminal

Monitor llama.cpp and Basalt in the Rune desktop session header or above the interactive OpenCode terminal prompt. Both plugins share the same backend adapters and token accounting. Each can be installed independently, with no third-party telemetry dependencies.

## Install on Linux

This branch tracks Inference independently of OpenCode Desktop and [Fedlab](https://github.com/Kaidoom/opencode/tree/codex/fedlab-plugin). To get just the plugin source, run

```sh
git clone --single-branch --branch codex/inference-plugin https://github.com/Kaidoom/opencode.git opencode-inference
cd opencode-inference
```

### Interactive terminal

Run the following from the plugin checkout with Bun on your PATH. Bun bundles the shared JavaScript for the terminal plugin loader. The installer uses no package downloads.

```sh
./install-tui.sh
```

OpenCode discovers `kaidev-inference/tui.tsx` in `${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins`. Start an interactive `opencode` session with a local model. The status line shows phase, speed, cumulative turn tokens and active session time. Click it or enter `/inference` for turn, chat and server statistics. Scroll with the arrow keys or mouse and press Esc to close. The meter leaves non-interactive `opencode run` output unchanged.

The terminal follows the selected provider's loopback address, detects the backend automatically and polls every 500 ms during active turns. It rejects redirects and sends no credentials. It stops polling while idle or when you leave the session. Live server samples are temporary. Recorded totals and session time survive reopening. Desktop display preferences apply only to Rune.

Run the installer again after updating the checkout. To uninstall, move the `kaidev-inference` folder out of the plugins directory. No entry in `opencode.json` is required. Tested with interactive OpenCode 2.5.0 and 2.6.7.

### Rune desktop

The desktop plugin uses OpenCode's Psychoscript contract 1.21 and needs no build step. Copy the `inference` directory into the stable Rune plugin directory under `$XDG_DATA_HOME`. With the default data directory, install from this repository with the following commands.

```sh
dest="${XDG_DATA_HOME:-$HOME/.local/share}/rune-opencode.stable/plugins/inference"
mkdir -p "$dest"
install -m 644 inference/*.js inference/plugin.toml "$dest/"
```

When Rune asks to enable **Inference**, review the network permission and choose **Enable**. A changed plugin needs approval again. To try the source directly, launch Rune with `--plugin-dir /absolute/path/to/inference` for a development session. A desktop built on the old Electron GUI API uses a different plugin format.

## Desktop settings and shared metrics

Open a local session or a Fedora lab through Fedlab. Click the widget next to the context indicator or open **Settings → Inference**. Auto detects the backend by the response schema at every refresh. A fixed backend displays a mismatch if the server changes. The active interval defaults to 500 ms. The app half shares polling across windows, slows to at least four seconds while idle and backs off for failures.

- **Server** covers active slots, including work other clients may have started. Neither backend identifies the OpenCode session. Hover for the model, per-slot statistics and available prompt, context, time-to-first-token and speculative draft figures.
- **This turn** runs from the start of an agent execution until OpenCode returns to idle. The header shows **Total generated**, including output and reasoning across all assistant steps plus completed compaction summaries. It keeps the total across tool calls and compactions and resets when the next turn starts. Prompt tokens, cache reads and tool results are excluded.
- **Generated tokens** counts assistant output and reasoning. **Compaction tokens** counts the summary output and reasoning separately. **Inference requests** counts assistant steps, with successful **Compactions** listed separately. The ↻ counter is for the entire chat. A trailing + means a summary had no recorded usage, so only the known subtotal is shown.
- During a request, **≈** marks a provisional total using the current server counter. Both backends lack session IDs. If multiple slots or windows are active, the meter holds its last count. OpenCode's recorded usage replaces the provisional count when each request finishes, so the total can correct in either direction. A short request can finish between polls.
- Elapsed includes reasoning, tools and compaction. Generation and average decode speed use timed assistant streams only. Tool wall time counts overlapping calls once. The last observed server sample is separate from the cumulative turn total.
- Basalt reports its live `tok_s` directly. llama.cpp decode estimates use differences in the actual decoded counter and the host's monotonic clock. Counter decreases and changes of task, backend or model break the sample window. No speed uses character counts.
- **≈** marks a calculation. **–** marks unavailable data. Sampled peak and average depend on refresh frequency. Draft ratios use the observed slot counters. They may differ from the final response's speculative statistics.

## Session clock

**Active** in the desktop header and terminal counts the time OpenCode spent working in this chat, starting with the first message. The clock includes reasoning, tool calls and compaction. It pauses when OpenCode returns to idle and resumes on the next turn. A follow-up delivered while the agent is busy stays in the same interval. Durations use minutes and seconds, adding hours when needed.

Hover over the desktop meter or run `/inference` to see **This turn → Elapsed**, **This chat → Active time** and **Since first message**. The last value includes idle gaps. The plugin reconstructs past intervals from the first delivered message and the idle marker for each turn. A turn without a prompt uses its first assistant or compaction timestamp. The active clock needs only the session timestamps and stores nothing on disk.

To restore the previous desktop header clock, disable **Active session clock and time since first message** in **Settings → Inference → Visible metrics** and leave **Turn elapsed time** enabled.

## Chat totals and compactions

**This chat → Total generated tokens** adds up the same output and reasoning as **This turn** across every turn and completed compaction summary in the selected chat. The current turn contributes once, including its provisional count while streaming. Input, cache reads, tool results, failed summaries, and background generation such as automatic titles are excluded. OpenCode's broader session usage can therefore be higher.

The active clock and token counter share one history scan on opening a chat. With the desktop session clock hidden, older pages load on hover. The plugin keeps a subtotal while the chat is open and discards message content. **–** means the full history is still loading or unavailable. Hover again to retry after a failed page. **+** marks a known subtotal when a saved record lacks usage. Toggle the row independently under **Settings → Inference → Visible metrics**. The inline token counter stays scoped to the current turn.

**↻** counts completed compactions in the open chat. **Compacting** appears while OpenCode is shortening the conversation. Failed attempts do not increase the counter. Hover over the meter to see the automatic and manual counts, the age of the last successful compaction, the automatic trigger and estimated tokens remaining. Hide the counter and its details under **Settings > Inference > Visible metrics > Chat compactions and estimated tokens remaining**.

The plugin reads the selected server's saved compaction messages on opening a chat and after compaction or a committed revert. Reopening a saved chat restores the count, including after an OpenCode restart or a model switch. Each chat has its own history. Discarding a temporary Fedlab sandbox also discards its chats.

**Until compaction** estimates room before OpenCode's next automatic threshold. On hover, Inference reads the chat's context usage and prefers the server's trigger. If unavailable, it uses the selected model's input window and OpenCode 2.6's buffer rules. For example, a 131,072-token window with a 32,768-token reserve has a trigger of 98,304. The plugin subtracts the most recent measured prompt (including cache reads and writes), output and reasoning. It uses OpenCode's context estimate when no measurement exists. Newly generated tokens and tool results can change the next prompt before OpenCode measures it. An automatic threshold is an estimate, and manual compaction can happen earlier.

The counter uses OpenCode events independently of the inference sampling interval. The plugin requests context details only on hover, ignores the text of summaries, and stores no per-chat data on disk. It cannot trigger or change compaction.

## Fedlab sessions

Rune identifies these sessions by the desktop plugin's `fedlab:<profile>` server key. Inference runs on the desktop and polls `http://127.0.0.1:1234/slots` for `llama.cpp` or `http://127.0.0.1:8081/slots` for `flap`. These mirror the desktop destinations in Fedlab's `bridge.py`. Neither the lab's private relay address nor a manual telemetry URL controls this mapping. Other remote servers and unknown lab providers have no widget.

The selected provider takes priority. While session details load, the plugin can use the last recorded provider or the server's default model. Generation and prefill rates need live samples. The widget can recover recorded turn timings when loaded midway through a benchmark.

After updating the files, open **Settings > Extensions > Plugins** and reload **Inference**. Approve the existing network permission if Rune asks. Leave Fedlab running to keep a temporary lab alive.

## Network and privacy

The Rune manifest requests only `network`. Automatic discovery accepts HTTP(S) loopback URLs for the selected local provider. A manual override accepts local and private network IP addresses. Apply a blank override to restore automatic discovery. Trailing `/v1` is removed and `/slots` is appended if needed. The reader may query `/v1/models` on the same host if the slot lacks a model name.

Only use a trusted endpoint. Rune 2.6.0's HTTP API controls redirects internally and exposes no per-request redirect setting. The plugin supplies no provider headers, credentials or cookies. It discards slot prompt and generated text, retains only projected metrics and model identifiers, and persists only display settings. Stored OpenCode session timings are read using the host's own server API. A server requiring authentication for its telemetry must provide a locally accessible, credential-free telemetry route.

## Verify

Run `node --test test/*.test.js` with Node 22 or later. The standalone tests exercise the adapters, timing, session attribution, endpoint parsing, backoff, shared polling, compaction history and token estimates. For an integration check, load the folder into a Rune desktop with a local session, hover during reasoning, then check the subdued summary after completion. The tests and this document are unnecessary at runtime.
