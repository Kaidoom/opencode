# Inference for OpenCode Desktop

A standalone Rune plugin for monitoring llama.cpp and Basalt from the session header. It uses the OpenCode 2.6.0 Psychoscript contract (1.21). There is no build step, package manager or third-party telemetry dependency.

## Install on Linux

Copy the `inference` directory into the stable Rune plugin directory under `$XDG_DATA_HOME`. With the default data directory, install from this repository with the following commands.

```sh
dest="${XDG_DATA_HOME:-$HOME/.local/share}/rune-opencode.stable/plugins/inference"
mkdir -p "$dest"
install -m 644 inference/*.js inference/plugin.toml "$dest/"
```

When Rune asks to enable **Inference**, review the network permission and choose **Enable**. A changed plugin needs approval again. To try the source directly, launch Rune with `--plugin-dir /absolute/path/to/inference` for a development session. A desktop built on the old Electron GUI API uses a different plugin format.

## Settings and interpretation

Select a local provider and open a session. Click the widget next to the context indicator or open **Settings → Inference**. Auto detects the backend by the response schema at every refresh. A fixed backend displays a mismatch if the server changes. The active interval defaults to 500 ms. The app half shares polling across windows, slows to at least four seconds while idle and backs off for failures.

- **Server** covers active slots, including work other clients may have started. Neither backend identifies the OpenCode session. Hover for the model, per-slot statistics and available prompt, context, time-to-first-token and speculative draft figures.
- **This turn** uses OpenCode events and recorded message timings. Elapsed includes reasoning, subsequent requests and tools. Generation uses the first-token to end-of-stream interval of each step. Tool wall time counts overlapping calls once. Completed totals use output and reasoning token usage. A short request may finish between polls. The last observed server sample can therefore be lower than the final turn count.
- Basalt reports its live `tok_s` directly. llama.cpp decode estimates use differences in the actual decoded counter and Rune's monotonic task clock. Counter decreases and changes of task, backend or model break the sample window. No speed uses character counts.
- **≈** marks a calculation. **–** marks unavailable data. Sampled peak and average depend on refresh frequency. Draft ratios use the observed slot counters. They may differ from the final response's speculative statistics.

## Network and privacy

The manifest requests only `network`. Automatic discovery accepts HTTP(S) loopback URLs for the selected local provider. A manual override accepts local and private network IP addresses. Apply a blank override to restore automatic discovery. Trailing `/v1` is removed and `/slots` is appended if needed. The reader may query `/v1/models` on the same host if the slot lacks a model name.

Only use a trusted endpoint. Rune 2.6.0's HTTP API controls redirects internally and exposes no per-request redirect setting. The plugin supplies no provider headers, credentials or cookies. It discards slot prompt and generated text, retains only projected metrics and model identifiers, and persists only display settings. Stored OpenCode session timings are read using the host's own server API. A server requiring authentication for its telemetry must provide a locally accessible, credential-free telemetry route.

## Verify

Run `node --test test/*.test.js` with Node 22 or later. The standalone tests exercise the adapters, timing, session attribution, endpoint parsing, backoff and shared polling. For an integration check, load the folder into a Rune desktop with a local session, hover during reasoning, then check the subdued summary after completion. The tests and this document are unnecessary at runtime.
