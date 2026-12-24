const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

module.exports = plugin.defineWindow(ctx => {
    const Servers = ctx.GetService("Servers");
    const Layout = ctx.GetService("Layout");
    const Tabs = ctx.GetService("Tabs");
    const Sessions = ctx.GetService("Sessions");
    const live = ctx.GetService("Contracts").Use("fedlab");
    const redraw = ctx.CreateSignal();
    const overrides = new Map();
    const folders = new Map();
    const Workspace = ctx.GetService("Workspace");
    const Toast = ctx.GetService("Toast");
    const archive = require("./archive")(ctx, ui, redraw);
    let confirm = "";
    let lastVisit = "";
    const api = () => live.State() === "active" ? live.Get() : null;
    const version = () => live.Generation() + "/" + redraw.Version() + "/" + archive.selection();

    const serverKey = lab => "fedlab:" + lab.serverId;

    // Tabs.Open queues a navigation request. Retire the old key only after Rune
    // reports the exact new draft on the intended server in this window.
    let pending = null;
    function checkDraft() {
        if (!pending) return;
        const target = pending;
        const active = Tabs.List().find(tab => tab.active);
        if (!active || active.id !== target.tab || active.kind !== "draft" ||
            active.server !== target.key || Servers.Current() !== target.key) return;
        pending = null;
        for (const old of target.previous) api()?.opened(target.profile, target.server, old);
    }
    Tabs.Changed.Connect(checkDraft);
    Servers.Changed.Connect(checkDraft);

    function desktopButton() {
        return ui.button({
            key: "new-desktop-chat", text: "New desktop chat…", variant: "neutral",
            help: "Choose a desktop folder. File and shell tools run outside the sandbox.",
            onPress: () => task.spawn(async () => {
                try {
                    const directory = await Workspace.PickDirectoryAsync({ title: "Choose a folder for an unsandboxed desktop chat" });
                    if (!directory) return;
                    // Open a separate tab. Changing the active draft's server could carry its prompt to the desktop.
                    if (!Tabs.Open({ server: "local", directory, focus: true })) {
                        Toast.Error("Desktop server unavailable", "Check the local server under Settings > Servers and try again.");
                    }
                } catch (e) { Toast.Error("Cannot open a desktop chat", String(e)); }
            }),
        });
    }

    function openLab(lab) {
        const key = serverKey(lab);
        const state = api();
        const current = state?.rows.find(item => item.serverId === lab.serverId);
        if (!current || current.stopping || current.state !== "ready" ||
            !Servers.List().some(server => server.key === key && server.state === "ready")) {
            Toast.Error("Sandbox is not ready", "Wait for this lab to be listed, then click Open again.");
            return;
        }
        if (pending?.key === key) return;
        const previous = state.covers.filter(old => old.profile === current.profile.id).map(old => old.serverId);
        if (!previous.length) {
            Layout.OpenDraft({ serverKey: key, directory: current.path });
            return;
        }
        const tab = Tabs.Open({ server: key, directory: current.path, focus: true });
        if (!tab) {
            Toast.Error("Sandbox unavailable", "Wait for Fedora to be ready, then click Open again.");
            return;
        }
        pending = { tab, key, profile: current.profile.id, server: current.serverId, previous };
        checkDraft();
    }

    // A running lab alone says nothing about where the next prompt will go.
    function sandboxLabel(key) {
        if (!key || !key.startsWith("fedlab:") || Servers.Current() !== key) return null;
        const lab = api()?.rows.find(item => serverKey(item) === key);
        if (!lab || lab.state !== "ready" || lab.stopping) return null;
        return ui.text("Sandbox", { key: "fedlab-sandbox", size: 12, weight: "medium",
            color: "status-warning", noWrap: true });
    }

    ctx.AddSlot({
        id: "sandbox-draft", at: "new-session.composer.after",
        render: (_view, props) => {
            const label = sandboxLabel(props.server);
            return label ? ui.row({ w: "full", justify: "center" }, [label]) : null;
        },
    });
    ctx.AddSlot({
        id: "sandbox-session", at: "session.header", order: 8,
        render: (_view, props) => {
            if (props.active === false) return null;
            const session = Sessions.Routed();
            if (!session || session.id !== props.sessionId) return null;
            if (session.serverId === "local" && session.directory === archive.directory && Servers.Current() === "local") {
                return ui.text("Desktop", { key: "fedlab-desktop", size: 12, weight: "medium",
                    color: "text-weak", noWrap: true });
            }
            return sandboxLabel(session.serverId);
        },
    });

    function row(lab, health) {
        const p = lab.profile;
        const id = p.id;
        const running = lab.state === "ready";
        const starting = lab.state === "starting";
        const busy = lab.stopping || starting;
        const network = busy || running ? lab.network : overrides.has(id) ? overrides.get(id) : p.network;
        const folder = folders.has(id) ? folders.get(id) : p.directory;
        const meta = p.managed ? "Fresh UE5 project · /work" : p.kind + " · " + (folder ? folder + " (" + p.access + ")" :
            p.lab ? p.lab + " · /work" : "Fresh /work from " + p.image);
        const status = lab.stopping ? lab.note : starting ? (lab.note || "Starting Fedora…") :
            lab.state === "failed" ? lab.note : running ? lab.note + " · " + (lab.directory || lab.path) : meta;
        const controls = [];
        const button = (label, action, variant, disabled, help = undefined) => ui.button({
            key: id + "-" + label, text: label, onPress: action, variant, size: "small", disabled: !!disabled, help,
            w: label === "Start" || label === "Open" ? 56 : undefined,
        });
        if (!busy && !running && !p.managed) {
            controls.push(button("Mount…", () => task.spawn(async () => {
                try {
                    const chosen = await Workspace.PickDirectoryAsync({ title: "Share a desktop folder with Fedora" });
                    if (chosen) { folders.set(id, chosen); redraw.Fire(); }
                } catch (e) { Toast.Error("Cannot select a directory", String(e)); }
            }), "ghost"));
            if (folder) controls.push(button("Use /work", () => {
                folders.set(id, null); redraw.Fire();
            }, "ghost"));
            else if (p.directory) controls.push(button("Use default", () => {
                folders.delete(id); redraw.Fire();
            }, "ghost"));
            controls.push(ui.switch({ key: id + "-net", label: "Direct network", checked: network,
                onChange: e => { overrides.set(id, e.checked === true); redraw.Fire(); } }));
        }
        if (running && confirm === lab.serverId && !busy) {
            controls.push(button("Cancel", () => { confirm = ""; redraw.Fire(); }, "ghost"));
            controls.push(button("Discard lab", () => { confirm = ""; api().stop(id, lab.serverId); redraw.Fire(); }, "danger"));
        } else if (running) {
            controls.push(archive.button(lab, busy));
            controls.push(button(p.temporary ? "Stop" : "Disconnect", () => {
                if (p.temporary) { confirm = lab.serverId; redraw.Fire(); }
                else api().stop(id, lab.serverId);
            }, "neutral", busy));
            if (p.temporary) {
                controls.push(button("Reset", () => {
                    const key = serverKey(lab);
                    const keepTab = Servers.Current() === key || Tabs.List().some(tab => tab.server === key);
                    api().reset(id, lab.serverId, keepTab);
                }, "danger", busy,
                    "Immediately discard this lab, its chats and running jobs, then start fresh. Mounted desktop files stay."));
            }
            controls.push(button("Open", () => openLab(lab), "primary", busy));
        } else {
            controls.push(button(starting ? "Starting…" : "Start", () => api().start(id, network, folder), "neutral", busy));
        }
        // Keep Start and Open under the pointer when a long folder path wraps.
        const toolbar = items => ui.row({ minH: 34, gap: 12, align: "center" }, items);
        return ui.row({ w: "full", gap: 12, align: "start" }, [
            toolbar([ui.serverIndicator(health ? { health } : { connecting: busy })]),
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
                ui.text(p.title + (running ? " · Fedora" : ""), { size: 13, weight: "medium", color: "text-chrome" }),
                ui.text(confirm === lab.serverId && running ? "Discard this container and its running jobs?" : status,
                    { size: 11, wrap: true, color: lab.state === "failed" || confirm === lab.serverId ? "status-danger" : "text-weak" }),
            ]),
            toolbar([
                ui.text(network ? "Network on" : "Network off", { size: 11, color: "text-weak" }),
                ...controls,
            ]),
        ]);
    }

    ctx.AddServerSource({
        id: "fedlab", title: "Fedlab", order: 3,
        cover: (_view, props) => {
            const state = api();
            const old = state?.covers.find(item => item.serverId === props.id);
            const next = old && state.rows.find(lab => lab.profile.id === old.profile);
            const ready = next && next.state === "ready" && !next.stopping;
            const waiting = next && (next.stopping || next.state === "starting");
            const name = state?.rows.find(lab => lab.serverId === props.id)?.profile.title || "a Fedora lab";
            const message = !old ? "This tab belongs to " + name + ". Reconnect in Fedlab settings or start a separate chat outside the sandbox." :
                ready ? "Open a fresh conversation in " + next.profile.title + "." :
                waiting ? "Starting a fresh Fedora lab…" : "Check Fedlab settings to start a new lab.";
            // Rune only draws this cover after leaving Settings. Returning to a
            // discarded tab must not leave its invisible composer taking input.
            const visit = props.tab + ":" + props.visit + ":" + next?.serverId;
            if (ready && !props.dialog && lastVisit !== visit) {
                lastVisit = visit;
                task.delay(0, () => {
                    if (lastVisit !== visit || !Tabs.List().some(t => t.active && t.server === props.key)) return;
                    const current = api()?.rows.find(item => item.serverId === next.serverId);
                    if (current?.state === "ready" && !current.stopping) openLab(current);
                });
            }
            return ui.col({ w: "full", h: "full", gap: 12, align: "center", justify: "center" }, [
                ui.text(old ? "Sandbox reset" : "Sandbox disconnected",
                    { size: 16, weight: "medium", color: "text-chrome" }),
                ui.text(message, { size: 13, color: "text-weak", wrap: true }),
                ui.row({ gap: 10, align: "center" }, [
                    ready ? ui.button({ key: "open-replacement", text: "Open", variant: "primary",
                        onPress: () => openLab(next) }) :
                    ui.button({ key: "open-fedlab", text: "Fedlab settings", variant: "neutral",
                        onPress: () => Layout.OpenSettings("fedlab") }),
                    ...(old ? [] : [desktopButton()]),
                ]),
            ]);
        },
        row: (v, props) => {
            const state = api();
            const lab = state && state.rows.find(x => x.serverId === props.id);
            if (!lab && state?.covers.some(old => old.serverId === props.id)) {
                return ui.text("Previous sandbox discarded. Open its replacement to start a new chat.",
                    { size: 12, color: "text-weak", wrap: true });
            }
            if (!lab) return null;
            return v.Memo("fedlab-" + props.id, version() + "/" + JSON.stringify(props.health || null), () => row(lab, props.health));
        },
    });
    ctx.AddSettingsPage({
        id: "fedlab", title: "Fedlab", icon: "status",
        description: "Run OpenCode inside a Fedora sandbox",
        entries: [{ id: "labs", title: "Fedora labs", keywords: "sandbox container network Podman desktop chat" }],
        render: v => v.Memo("fedlab-settings", version(), () => {
            const state = api();
            const items = [
                ui.row({ w: "full", justify: "between", align: "center" }, [
                    ui.text("Fedora labs", { size: 17, weight: "medium", color: "text-chrome" }),
                    desktopButton(),
                ]),
                ui.text("Start a lab, then choose Open. Reset immediately replaces a temp lab and its chats. Mounted desktop files stay. Use /work for private storage. Network off still allows the configured models and MCP tools.",
                    { size: 13, wrap: true, color: "text-weak" }),
            ];
            if (state) {
                if (state.failure) items.push(ui.text(state.failure, { size: 12, color: "status-danger", wrap: true }));
                for (const lab of state.rows) items.push(row(lab, Servers.Health(serverKey(lab))));
                items.push(ui.button({ key:"reload-labs", text:"Refresh profiles", variant:"neutral",
                    disabled:state.loading, onPress: () => state.refresh() }));
            } else items.push(ui.text("Loading lab profiles…", { size: 12, color: "text-weak" }));
            return ui.col({ w:"full", gap:16 }, items);
        }),
    });
});
