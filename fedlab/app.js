const plugin = require("@opencode/plugin");

// The installer fills in a fixed, private path. Never run commands supplied by a lab.
const helper = "@@HELPER@@";
const spec = args => ({ program: "/usr/bin/python3", args: ["-I", helper].concat(args) });

module.exports = plugin.defineApp(ctx => {
    const Process = ctx.GetService("Process");
    const Contracts = ctx.GetService("Contracts");
    const App = ctx.GetService("App");
    const System = ctx.GetService("System");
    const source = ctx.AddServerSource({ id: "fedlab", title: "Fedlab", order: 3 });
    const labs = new Map();
    // Removing the routed server makes Rune select a different conversation.
    // Keep its key without an endpoint until the replacement draft is active.
    const retired = new Map();
    let loaded = false;
    let loading = false;
    let quitting = false;
    let failure = "";

    // Rune restores tabs by server ID. Reserve the next disposable ID before Start can be clicked.
    function serverId(profile) {
        return profile.temporary ? profile.id + "-" + System.RandomId() : profile.id;
    }

    function publish() {
        const entries = [];
        const rows = [];
        labs.forEach(lab => {
            const state = lab.stopping ? "stopped" : lab.state;
            const entry = {
                id: lab.serverId, name: "Fedlab · " + lab.profile.title,
                label: "Fedora", state, listed: state === "ready",
            };
            if (state === "ready") entry.http = lab.http;
            entries.push(entry);
            rows.push({ serverId: lab.serverId, profile: lab.profile, state: lab.state, note: lab.note,
                stopping: lab.stopping, network: lab.network, path: lab.path, directory: lab.directory });
        });
        const covers = [];
        retired.forEach((profile, serverId) => {
            covers.push({ profile, serverId });
            if (labs.get(profile)?.serverId === serverId) return;
            entries.push({ id: serverId, name: "Fedlab · Discarded lab", label: "Fedora",
                state: "stopped", listed: false });
        });
        source.SetEntries(entries, loaded);
        // The per-server HTTP passwords stay on the app side of the plugin.
        Contracts.Provide("fedlab", { rows, covers, loading, failure, start, stop, reset, opened, refresh });
    }

    async function refresh() {
        if (loading) return;
        loading = true;
        failure = "";
        publish();
        try {
            const result = await Process.RunAsync({ ...spec(["list"]), timeout: 12 });
            const data = JSON.parse(result.stdout || "{}");
            if (!result.ok || !Array.isArray(data.profiles)) {
                throw new Error(data.message || result.error || result.stderr || "Cannot load the Fedora profiles");
            }
            const found = new Set();
            for (const profile of data.profiles) {
                found.add(profile.id);
                const old = labs.get(profile.id);
                if (!old || !old.proc) {
                    const reuse = old && old.profile.temporary === profile.temporary;
                    labs.set(profile.id, { profile, serverId: reuse ? old.serverId : serverId(profile),
                        state: "stopped", proc: null, http: null,
                        stopping: false, resetting: false, network: profile.network, path: "", note: "" });
                }
            }
            labs.forEach((lab, id) => {
                if (!found.has(id) && !lab.proc) labs.delete(id);
            });
            loaded = true;
        } catch (e) {
            failure = String(e.message || e);
        }
        loading = false;
        publish();
    }

    function reset(id, expected, keepTab) {
        const lab = labs.get(id);
        if (quitting || !lab || !lab.profile.temporary || lab.serverId !== expected ||
            lab.state !== "ready" || !lab.proc || lab.stopping) return;
        if (keepTab) retired.set(expected, id);
        lab.resetting = true;
        stop(id, expected);
    }

    function opened(id, expected, previous) {
        const lab = labs.get(id);
        if (!lab || lab.serverId !== expected || lab.stopping || lab.state !== "ready" ||
            previous === expected || retired.get(previous) !== id) return;
        retired.delete(previous);
        publish();
    }

    function stop(id, expected) {
        const lab = labs.get(id);
        if (!lab || lab.serverId !== expected || !lab.proc || lab.stopping) return;
        lab.stopping = true;
        lab.note = lab.resetting ? "Resetting Fedora…" : "Disconnecting…";
        if (!lab.proc.Write("\n", true)) lab.proc.Kill();
        publish();
    }

    function start(id, network, folder) {
        const lab = labs.get(id);
        if (quitting || !lab || lab.proc) return;
        lab.state = "starting";
        lab.note = "";
        lab.stopping = false;
        lab.network = typeof network === "boolean" ? network : lab.profile.network;
        lab.directory = folder || null;
        const args = ["serve", id, "--expect-mode", lab.profile.kind, lab.network ? "--network" : "--no-network"];
        if (typeof folder === "string" && folder.startsWith("/")) args.push("--directory", folder);
        else args.push("--no-mount");
        let child;
        try {
            child = Process.Spawn({ ...spec(args), keepStdin: true });
        } catch (e) {
            lab.state = "failed";
            lab.note = String(e.message || e);
            publish();
            return;
        }
        lab.proc = child;
        publish();
        child.Output.Connect((stream, line) => {
            if (child !== lab.proc || stream !== "stdout") return;
            let packet;
            try { packet = JSON.parse(line); } catch { return; }
            if (lab.stopping && packet.event !== "error") return;
            if (packet.event === "progress" && lab.state === "starting") {
                lab.note = packet.message;
            } else if (packet.event === "error") {
                lab.note = packet.message || "Could not open this lab";
                if (lab.stopping && lab.profile.managed) lab.stopError = lab.note;
            } else if (packet.event === "ready" && /^http:\/\/127\.0\.0\.1:[0-9]+$/.test(packet.url) && packet.password) {
                // A mounted project has different sessions from the profile's saved /work.
                if (!lab.profile.temporary && lab.directory) lab.serverId = "mount-" + packet.container;
                lab.http = { url: packet.url, password: packet.password };
                lab.path = packet.path;
                lab.state = "ready";
                lab.note = packet.container;
            }
            publish();
        });
        child.Exited.Connect(exit => {
            if (lab.proc !== child) return;
            const stopped = lab.stopping;
            const restart = lab.resetting && !quitting;
            lab.proc = null;
            lab.http = null;
            lab.path = "";
            lab.serverId = serverId(lab.profile);
            lab.stopping = false;
            lab.resetting = false;
            // Only reuse the Podman name after the old helper has finished cleanup.
            if (lab.stopError) {
                lab.state = "failed";
                lab.note = lab.stopError;
                lab.stopError = "";
                publish();
                return;
            }
            if (restart) {
                if (exit.code === 0 && !exit.killed && !exit.timedOut) {
                    start(id, lab.network, lab.directory);
                    return;
                }
                lab.state = "failed";
                lab.note = exit.error || "Could not finish reset. Check the lab before starting again.";
                publish();
                return;
            }
            if (stopped) lab.note = "";
            else if (lab.state === "ready" || !lab.note) lab.note = exit.error || "The lab server exited. Check the container and try again.";
            lab.state = stopped ? "stopped" : "failed";
            publish();
        });
    }

    App.BeforeQuit.Connect(() => {
        quitting = true;
        labs.forEach((lab, id) => stop(id, lab.serverId));
    });
    task.spawn(refresh);
});
