// Run the app and window contracts without a desktop session. No real containers.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const profiles = [
    { id: "bench", kind: "temp", temporary: true, network: true, directory: null },
    { id: "coding", title: "Coding", kind: "persistent", temporary: false, network: true, directory: null },
];
let api, page, source, entries, quit, task, serial = 0;
const children = [];
let tabs = [], activeServer = "local", tabsChanged, serversChanged, requested;
let chosen = "/example/project", localAvailable = true, error;
const slots = {};
const serverKey = id => "fedlab:" + id;
const plugin = { defineApp: f => f, defineWindow: f => f };
const ui = {
    text: String, row: (_, items) => items, col: (_, items) => items, serverIndicator: x => x,
    switch: x => x, button: x => x,
};
const services = {
    System: { RandomId: () => String(++serial) },
    App: { BeforeQuit: { Connect(fn) { quit = fn; } } },
    Servers: {
        Health() {}, Current: () => activeServer,
        List: () => entries.filter(e => e.listed).map(e => ({ key: serverKey(e.id), state: e.state })),
        Changed: { Connect(fn) { serversChanged = fn; } },
    },
    Tabs: {
        List: () => tabs,
        Open(spec) {
            if (spec.server === "local" && !localAvailable) return null;
            requested = spec;
            return "new-draft";
        },
        Changed: { Connect(fn) { tabsChanged = fn; } },
    },
    Layout: { OpenDraft() { throw Error("Unexpected navigation"); } },
    Workspace: { PickDirectoryAsync: async () => chosen },
    Toast: { Error(title) { error = title; } },
    Contracts: {
        Provide(_, contract) { api = contract; },
        Use: () => ({ State: () => "active", Get: () => api, Generation: () => 0 }),
    },
    Process: {
        RunAsync: async () => ({ ok: true, stdout: JSON.stringify({ profiles }) }),
        Spawn(spec) {
            const child = {
                args: Array.from(spec.args), writes: 0,
                Output: { Connect(fn) { child.emit = fn; } },
                Exited: { Connect(fn) { child.exit = fn; } },
                Write() { this.writes++; return true; },
            };
            children.push(child);
            return child;
        },
    },
};
const ctx = {
    GetService: name => services[name],
    AddSettingsPage(x) { page = x; },
    AddSlot(spec) { slots[spec.id] = spec; },
    AddServerSource(spec) {
        if (spec.row) source = spec;
        return { SetEntries(rows) {
            // Rune removes a vanished server's tabs and focuses the last remaining tab.
            const removed = (entries || []).filter(old => !rows.some(r => r.id === old.id));
            for (const old of removed) {
                const key = serverKey(old.id);
                tabs = tabs.filter(t => t.server !== key);
                if (activeServer === key) activeServer = tabs.at(-1)?.server;
            }
            entries = rows;
        } };
    },
    CreateSignal: () => ({ Fire() {}, Version: () => 0 }),
};
function load(file) {
    const module = {};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../fedlab", file), "utf8"), {
        module, require: id => id === "./archive" ? require("../fedlab/archive.js") : id.endsWith("/ui") ? ui : plugin,
        task: { spawn(fn) { return task = fn(); }, delay(_, fn) { fn(); } },
    });
    module.exports(ctx);
}
const row = id => api.rows.find(item => item.profile.id === id);
const view = { Memo: (_, __, render) => render() };
function button(key, server) {
    const nodes = server ? source.row(view, { id: server }) : page.render(view);
    return nodes.flat(Infinity).find(n => n?.key === key);
}
function ready(child) {
    child.emit("stdout", JSON.stringify({ event: "ready", path: "/work", container: "test",
        url: "http://127.0.0.1:1234", password: "fixture" }));
}
function checkLaunchPosition(id, label) {
    const last = source.row(view, { id: row(id).serverId }).flat(Infinity).at(-1);
    assert.equal(last.text, label);
    assert.equal(last.w, 56);
}
async function run() {
    load("app.js");
    await task;
    load("init.js");
    activeServer = serverKey("coding");
    tabs = [{ id: "saved", server: activeServer, kind: "draft", directory: "/work", active: true }];
    const disconnected = source.cover(view, { id: "coding", key: activeServer }).flat(Infinity);
    assert.ok(disconnected.includes("Sandbox disconnected"));
    assert.ok(disconnected.some(s => typeof s === "string" && s.includes("belongs to Coding")));
    const desktop = disconnected.find(n => n?.key === "new-desktop-chat");
    assert.equal(requested, undefined);
    chosen = null;
    await desktop.onPress();
    assert.equal(requested, undefined);
    assert.equal(error, undefined);
    chosen = "/example/project";
    localAvailable = false;
    await desktop.onPress();
    assert.equal(error, "Desktop server unavailable");
    assert.equal(requested, undefined);
    localAvailable = true;
    for (const control of [desktop, button("new-desktop-chat")]) {
        await control.onPress();
        assert.deepEqual({ ...requested }, { server: "local", directory: chosen, focus: true });
        assert.equal(tabs[0].server, serverKey("coding"));
        assert.equal(children.length, 0);
        requested = undefined;
    }
    console.log("Desktop routing, cancellation and unavailable desktop server passed.");
    assert.equal(button("bench-Reset"), undefined);
    checkLaunchPosition("coding", "Start");
    button("coding-Start").onPress();
    ready(children[0]);
    checkLaunchPosition("coding", "Open");
    assert.equal(button("coding-Reset"), undefined);
    api.reset("coding", row("coding").serverId);
    assert.equal(children[0].writes, 0);

    await button("bench-Mount…").onPress();
    button("bench-net").onChange({ checked: false });
    checkLaunchPosition("bench", "Start");
    button("bench-Start").onPress();
    const old = children[1];
    ready(old);
    checkLaunchPosition("bench", "Open");
    const id = row("bench").serverId;
    const oldKey = serverKey(id);
    activeServer = oldKey;
    tabs = [{ id: "desktop", title: "Session", server: "local", kind: "session" },
        { id: "old", title: "Session", server: oldKey, kind: "session", active: true }];
    const cover = () => source.cover(view, { id, key: oldKey }).flat(Infinity);
    assert.ok(button("bench-Reset", id));
    const reset = button("bench-Reset").onPress;
    reset();
    reset();
    assert.equal(old.writes, 1);
    assert.equal(children.length, 2);
    assert.equal(button("bench-Reset").disabled, true);
    assert.equal(entries.find(e => e.id === id).http, undefined);
    assert.ok(cover().includes("Sandbox reset"));
    assert.ok(!cover().some(n => n?.key === "new-desktop-chat"));
    old.exit({ code: 0 });
    assert.equal(children.length, 3);
    const fresh = children[2];
    assert.deepEqual(fresh.args, old.args);
    assert.deepEqual(fresh.args.slice(-5), ["--expect-mode", "temp", "--no-network", "--directory", "/example/project"]);
    assert.notEqual(row("bench").serverId, id);
    assert.equal(row("bench").state, "starting");
    assert.equal(activeServer, oldKey);
    assert.equal(cover().find(n => n?.text === "Open"), undefined);
    ready(fresh);
    await api.refresh();
    assert.equal(activeServer, oldKey);
    assert.equal(requested, undefined);
    assert.equal(entries.find(e => e.id === id).listed, false);
    assert.equal(entries.find(e => e.id === id).http, undefined);
    const newKey = serverKey(row("bench").serverId);
    cover(); // Closing Settings returns to the discarded tab.
    assert.equal(requested.server, newKey);
    assert.equal(requested.directory, "/work");
    assert.equal(requested.focus, true);
    assert.equal(requested.sessionId, undefined);
    serversChanged();
    assert.equal(activeServer, oldKey);
    tabs[1].active = false;
    tabs.push({ id: "new-draft", kind: "draft", server: newKey, active: true });
    tabsChanged();
    assert.ok(entries.some(e => e.id === id));
    activeServer = newKey;
    serversChanged();
    assert.equal(activeServer, newKey);
    assert.equal(tabs.length, 2);
    assert.equal(tabs[0].server, "local");
    assert.ok(!entries.some(e => e.id === id));
    assert.deepEqual(Array.from(slots["sandbox-draft"].render(view, { server: newKey })), ["Sandbox"]);
    assert.equal(slots["sandbox-draft"].render(view, { server: "local" }), null);
    reset(); // Stale window.
    assert.equal(fresh.writes, 0);
    button("bench-Reset").onPress();
    fresh.exit({ code: 1 });
    assert.equal(row("bench").state, "failed");
    assert.equal(activeServer, newKey);
    assert.equal(entries.find(e => serverKey(e.id) === newKey).http, undefined);
    assert.equal(children.length, 3);
    button("bench-Use /work").onPress();
    button("bench-Start").onPress();
    assert.equal(children[3].args.at(-1), "--no-mount");
    ready(children[3]);
    button("bench-Stop").onPress();
    assert.equal(children[3].writes, 0);
    button("bench-Discard lab").onPress();
    children[3].exit({ code: 0 });
    assert.equal(row("bench").state, "stopped");
    button("bench-Start").onPress();
    ready(children[4]);
    button("bench-Reset").onPress();
    quit();
    children[4].exit({ code: 0 });
    assert.equal(children.length, 5);
    console.log("Reset routing, verified sandbox draft, stale clicks, cleanup failure, shutdown and Stop passed.");
}
run().catch(err => { console.error(err); process.exitCode = 1; });
