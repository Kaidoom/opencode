const ui = require("@opencode/ui");
const { slotsURL } = require("./endpoint");

const metrics = {
    state: "Inference state", rate: "Tokens per second", tokens: "Generated tokens", elapsed: "Turn elapsed time",
    chatTime: "Active session clock and time since first message",
    requests: "Inference requests", model: "Model name", ttft: "Time to first token", prompt: "Prompt processing", context: "Slot context",
    chatTokens: "Total generated tokens in this chat",
    drafts: "Draft acceptance", average: "Average speed", peak: "Peak server speed",
    generation: "Generation time", tools: "Tool execution time",
    compaction: "Chat compactions and estimated tokens remaining",
};

function install(ctx, prefs) {
    const editor = ctx.CreateEditor(prefs.Get().endpoint || "");
    const changed = ctx.CreateSignal();
    editor.Changed.Connect(() => changed.Fire());
    prefs.Changed.Connect(() => changed.Fire());

    function save(values) {
        prefs.Set(Object.assign({}, prefs.Get(), values));
    }

    function render() {
        const p = prefs.Get();
        const hidden = p.hidden || [];
        const row = (id, title, control, description) => ui.settingsRow({ id, title, description }, control);
        const toggle = (id, title, checked, set, description) => row(id, title, ui.switch({
            key: id, label: title, checked, onChange: e => set(e.checked === true),
        }), description);
        const select = (id, title, value, options, set) => row(id, title, ui.select({
            key: id, label: title, value: String(value),
            options: options.map(item => ({ value: String(item), label: String(item) + (id === "interval" ? " ms" : "") })),
            onChange: e => set(e.value),
        }));
        const address = editor.Text().trim();
        const normalized = slotsURL(address, true);
        const invalid = address !== "" && !normalized;
        const apply = () => {
            if (invalid) return;
            save({ endpoint: normalized || "" });
            editor.SetText(normalized || "");
        };
        const rows = [
            toggle("enabled", "Enable inference telemetry", p.enabled !== false, enabled => save({ enabled }),
                "Local and Fedlab sessions. Live readings may include other clients."),
            select("backend", "Backend", p.backend || "Auto", ["Auto", "llama.cpp", "Basalt"], backend => save({ backend })),
            select("interval", "Refresh interval", p.interval || 500, [250, 500, 1000, 2000, 5000], interval => save({ interval: Number(interval) })),
        ];
        const visibility = Object.keys(metrics).map(id => toggle(id, metrics[id], !hidden.includes(id), visible =>
            save({ hidden: visible ? hidden.filter(item => item !== id) : hidden.concat([id]) })));
        return ui.col({ w: "full", gap: 14 }, [
            ui.settingsList({ key: "monitor" }, rows),
            ui.text("Telemetry endpoint", { size: 13, weight: "medium", color: "text-base" }),
            ui.row({ w: "full", gap: 8, align: "center" }, [
                ui.field({ key: "endpoint", editor, grow: 1, label: "Telemetry endpoint", placeholder: "Use the local provider address", invalid, onSubmit: apply }),
                ui.button({ key: "save-endpoint", text: "Apply", variant: "neutral", disabled: invalid, onPress: apply }),
            ]),
            ui.text(invalid ? "Enter a local URL without credentials, query or fragment." :
                "Blank uses the local provider. Private LAN addresses require an explicit URL. Fedlab always follows the selected backend.",
                { size: 12, wrap: true, color: invalid ? "status-danger" : "text-weak" }),
            ui.text("Visible metrics", { size: 13, weight: "medium", color: "text-base" }),
            ui.settingsList({ key: "metrics" }, visibility),
        ]);
    }

    ctx.AddSettingsPage({
        id: "inference", title: "Inference", icon: "status",
        description: "Monitor llama.cpp and Basalt in the session header.",
        entries: [{ id: "enabled", title: "Enable inference telemetry", keywords: "tokens llama.cpp basalt telemetry" }],
        render: view => view.Memo("settings", changed.Version() + "/" + prefs.Version() + "/" + editor.Version(), render),
    });
}

module.exports = { install };
