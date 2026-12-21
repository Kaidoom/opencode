const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const { resolve, isFedlab } = require("../inference/endpoint");

const desktop = "http://127.0.0.1:1234/slots";
const flap = "http://127.0.0.1:8081/slots";
const lab = { id: "turn", directory: "/work", serverId: "fedlab:fedora-go-benchmark", busy: true };

test("Fedlab accepts only the desktop provider mapping, including during model discovery", () => {
    for (const id of ["fedlab:", "fedlab:../guest", "fedlab:lab:remote", "ssh:fedlab:temp", "https://fedlab:3", null])
        assert.equal(isFedlab(id), false);
    const docs = [{ type: "document", info: {
        model: "flap/laptop-qwen4",
        providers: { flap: { settings: { baseURL: "http://127.0.0.1:9999/v1" } } },
    } }];
    assert.equal(resolve(docs, lab), flap);
    assert.equal(resolve(docs, { ...lab, usageProviderId: "llama.cpp" }), desktop);
    assert.equal(resolve(docs, { ...lab, providerId: "flap", usageProviderId: "llama.cpp" }), flap);
    assert.equal(resolve(docs, { ...lab, providerId: "other" }), null);
    assert.equal(resolve(docs, { ...lab, providerId: "__proto__" }), null);
    assert.equal(resolve(docs, { serverId: "local" }), "http://127.0.0.1:9999/slots");
});

function header(request = () => ({ ok: false })) {
    const name = path.resolve(__dirname, "../inference/init.js");
    const load = createRequire(name);
    const signal = () => {
        const listeners = [];
        return { Connect: fn => listeners.push(fn), Fire: (...args) => listeners.forEach(fn => fn(...args)), Version: () => 1 };
    };
    let hover;
    const ui = {
        text: value => value, row: (_, nodes) => nodes, tooltip: (_, nodes) => nodes,
        col: (opts, nodes) => {
            if (opts.onHover) hover = opts.onHover;
            return nodes;
        },
    };
    const task = { spawn: callback => callback(), wait: () => new Promise(() => {}), cancel() {} };
    function read(file) {
        const module = {};
        vm.runInNewContext(fs.readFileSync(file, "utf8"), {
            module, task,
            require: id => id === "@opencode/plugin" ? { defineWindow: cb => cb }
                : id === "@opencode/ui" ? ui : id === "./settings" ? { install() {} }
                : (id === "./view" || id === "./compaction") ? read(load.resolve(id)) : load(id),
        });
        return module.exports;
    }
    let selected, slot;
    const polls = [], paths = [];
    const data = { readings: [], watch: (_, url) => polls.push(url) };
    const live = { State: () => "active", Get: () => data, Changed: signal() };
    const prefs = { enabled: true, endpoint: "http://127.0.0.1:5555/slots" };
    const routed = signal(), events = new Map(), preferenceChanged = signal();
    const on = type => {
        if (!events.has(type)) events.set(type, signal());
        return events.get(type);
    };
    const services = {
        Server: {
            IsLocal: () => selected?.serverId === "local", Connected: signal(), OnEvent: on,
            EncodeUri: encodeURIComponent, RequestAsync: async (method, url, _, options) => {
                paths.push(url);
                return request(url, options, method);
            },
        },
        System: { Now: () => 1000000, RandomId: () => "one" },
        Sessions: { Routed: () => selected, RoutedChanged: routed, Changed: signal() },
        Contracts: { Use: () => live }, Store: { Value: () => ({ Get: () => prefs, Changed: preferenceChanged }) },
    };
    read(name)({ services, CreateSignal: signal, Disposing: signal(), AddSlot: value => { slot = value; } });
    return {
        polls, paths, prefs,
        hover() { this.render(); hover({ entered: true }); },
        hide(hidden) { prefs.hidden = hidden; preferenceChanged.Fire(); },
        event(type, data, serverId = selected.serverId) {
            events.forEach((s, prefix) => {
                if (type.startsWith(prefix)) s.Fire({ type, serverId, data });
            });
        },
        select(session) { selected = session; routed.Fire(); },
        render() { return slot.render({ Memo: (_, __, build) => build() }, { active: true, sessionId: selected.id }); },
        sample(url, value) {
            data.readings = [{ url, reading: { status: "Online", backend: "llama.cpp", slots: [value] } }];
            live.Changed.Fire();
        },
    };
}

test("the actual header switches between Fedlab providers and keeps other remote sessions hidden", () => {
    const window = header();
    window.select({ ...lab, providerId: "llama.cpp" });
    assert.equal(window.polls.at(-1), desktop);
    assert.deepEqual(window.paths, ["/api/session/turn", "/api/session/turn/message?type=compaction&limit=32&order=desc"]);
    window.sample(desktop, { phase: "Prefill", processed: 100, promptRate: 520 });
    assert.match(JSON.stringify(window.render()), /Prefill.*520\.0 tok\/s/);
    window.sample(desktop, { phase: "Generating", generated: 300, rate: 43.8 });
    assert.match(JSON.stringify(window.render()), /Generating.*43\.8 tok\/s/);
    window.select({ ...lab, providerId: "flap" });
    assert.equal(window.polls.at(-1), flap);
    assert.doesNotMatch(JSON.stringify(window.render()), /43\.8 tok\/s/);
    window.select({ ...lab, providerId: "cloud" });
    assert.equal(window.polls.at(-1), "");
    assert.equal(window.render(), null);
    window.select({ ...lab, providerId: "llama.cpp", serverId: "ssh:other" });
    assert.equal(window.render(), null);
    assert.equal(window.paths.length, 4);
    window.select({ ...lab, serverId: "local" });
    assert.equal(window.polls.at(-1), window.prefs.endpoint);
    window.prefs.enabled = false;
    window.select({ ...lab, providerId: "flap" });
    assert.equal(window.polls.at(-1), "");
    assert.equal(window.render(), null);
});

const flush = () => new Promise(resolve => setImmediate(resolve));
const response = (data, next) => ({ ok: true, json: { data, cursor: { next } } });
const chat = { ...lab, id: "one", providerId: "llama.cpp", modelId: "Muse", busy: false };
const completed = (reason, created) => ({ type: "compaction", status: "completed", reason, time: { created } });
const display = win => JSON.stringify(win.render());

test("chat totals survive a fresh window and paged history, without counting failed compactions", async () => {
    const requests = [];
    const request = (url, opts, method) => {
        requests.push([url, opts.server, method]);
        if (url.includes("cursor=next%2Bpage")) return response([completed("manual", 100)]);
        if (url.includes("type=compaction")) return response([
            { type: "compaction", status: "failed" }, completed("auto", 160000), completed("auto", 80000),
        ], "next+page");
        if (url.includes("/context/usage")) return response({
            sessionID: "one", compactionCount: 3,
            window: { measured: 90320, lastOutput: 175, lastReasoning: 25, limit: 0 },
        });
        if (url.includes("/api/config")) return response([{ type: "document", info: {
            providers: { "llama.cpp": { models: { Muse: { limit: { context: 131072 } } } } },
            compaction: { buffer: 32768 },
        } }]);
        return { ok: false };
    };
    for (const serverId of ["local", "local", chat.serverId]) {
        const win = header(request);
        win.select({ ...chat, serverId });
        await flush();
        assert.match(display(win), /↻ 3.*3 \(2 auto, 1 manual\).*14 min ago/);
        assert.equal(requests.some(([url]) => url.includes("context/usage")), false);
        win.hover();
        await flush();
        assert.match(display(win), /98,304 tokens.*Until compaction","≈ 7,784/);
        win.hover();
        await flush();
        assert.equal(requests.filter(([url]) => url.includes("context/usage")).length, 1);
        assert.ok(requests.every(([, server, method]) => method === "GET" && server === serverId));
        assert.ok(requests.find(([url]) => url.includes("cursor="))[0].includes("type=compaction"));
        requests.length = 0;
    }
});

test("live compactions are scoped by server and chat, and repeated notifications are idempotent", async () => {
    const rows = [];
    const win = header(url => url.includes("type=compaction") ? response(rows) : { ok: false });
    win.select(chat);
    await flush();
    assert.match(display(win), /↻ 0/);
    win.event("session.compaction.started", { sessionID: "one" }, "local");
    win.event("session.compaction.started", { sessionID: "two" });
    assert.doesNotMatch(display(win), /Compacting/);
    const payload = { data: { sessionID: "one", reason: "auto" } };
    win.event("session.compaction.started", payload);
    assert.match(display(win), /Compacting/);
    win.event("session.compaction.failed", payload);
    await flush();
    assert.doesNotMatch(display(win), /Compacting/);
    assert.match(display(win), /↻ 0/);
    rows.push(completed("auto", 1000));
    win.event("session.compaction.ended", payload);
    win.event("session.compaction.ended", payload);
    await flush();
    assert.match(display(win), /↻ 1/);
    win.select({ ...chat, providerId: "flap", modelId: "Other" });
    await flush();
    assert.match(display(win), /↻ 1/);
    win.hide(["compaction"]);
    const before = win.paths.length;
    win.hover();
    win.event("session.compaction.started", payload);
    assert.equal(win.paths.length, before);
    assert.doesNotMatch(display(win), /↻|Compacting|Until compaction/);
    rows.length = 0;
    win.hide([]);
    await flush();
    assert.match(display(win), /↻ 0/);
});

test("late responses from a closed chat cannot replace the new chat's count or budget", async () => {
    let finish;
    const win = header(url => {
        if (!url.includes("type=compaction")) return { ok: false };
        if (url.includes("one/")) return new Promise(resolve => { finish = resolve; });
        return response([completed("manual", 200)]);
    });
    win.select(chat);
    win.select({ ...chat, id: "two" });
    await flush();
    finish(response([completed("auto", 100), completed("auto", 101)]));
    await flush();
    assert.match(display(win), /↻ 1.*0 auto, 1 manual/);
});

test("step usage updates the hover estimate, never double counts cache, and clamps at zero", async () => {
    const win = header(url => {
        if (url.includes("type=compaction")) return response([]);
        if (url.includes("context/usage")) return response({
            sessionID: "one", compactionCount: 0, window: { compactionTrigger: 10000, measured: 5000 },
        });
        return { ok: false };
    });
    win.select({ ...chat, busy: true });
    await flush();
    win.hover();
    await flush();
    assert.match(display(win), /≈ 5,000/);
    function step(input) {
        win.event("session.step.ended", { sessionID: "one", assistantMessageID: "m1",
            tokens: { input, cache: { read: 7000, write: 150 }, output: 80, reasoning: 20 } });
    }
    step(1250);
    assert.match(display(win), /Until compaction","≈ 1,500/);
    step(4000);
    assert.match(display(win), /Until compaction","≈ 0/);
});

test("manual compactions stay visible with automatic compaction disabled", async () => {
    const win = header(url => {
        if (url.includes("type=compaction")) return response([completed("manual", 500)]);
        if (url.includes("/api/config")) return response([{ type: "document", info: { compaction: { auto: false } } }]);
        return { ok: false };
    });
    win.select(chat);
    await flush();
    win.hover();
    await flush();
    assert.match(display(win), /↻ 1.*Auto-compaction","Off/);
    assert.doesNotMatch(display(win), /Until compaction/);
    assert.equal(win.paths.some(path => path.includes("context/usage")), false);
});

test("use the server trigger first, then OpenCode's token, percentage and default buffer rules", () => {
    const { ceiling } = require("../inference/compaction");
    assert.equal(ceiling({ limit: 65536, compactionTrigger: 60000 }, { buffer: 32768 }), 60000);
    assert.equal(ceiling({ limit: 0 }, { limit: 131072, buffer: 32768 }), 98304);
    assert.equal(ceiling(null, { buffer: "25%", input: 60000 }, 131072), 45000);
    assert.equal(ceiling(null, {}, 65536), 49536);
    assert.equal(ceiling(null, { buffer: 32768 }, 16000), 13600);
    assert.equal(ceiling(null, {}), undefined);
});

test("a missing history endpoint leaves an unknown count, never a false zero", async () => {
    const win = header();
    win.select(chat);
    await flush();
    win.hover();
    await flush();
    assert.match(display(win), /↻ –.*Until compaction","–/);
});

test("elapsed time uses the same whole units in the header and tooltip", () => {
    const win = header();
    win.select(chat);
    for (const [ms, expected] of [
        [0, "0s"], [45000, "45s"], [59999, "59s"], [60000, "1m"], [1739999, "28m"],
        [3599999, "59m"], [3600000, "1h:00m"], [3780000, "1h:03m"], [4380000, "1h:13m"],
    ]) {
        win.event("session.execution.started", { sessionID: chat.id, created: 1000 });
        win.event("session.execution.succeeded", { sessionID: chat.id, created: 1000 + ms });
        const [headerRows, tooltip] = win.render();
        assert.ok(headerRows.flat().includes(expected), expected);
        assert.equal(tooltip.find(row => row[0] === "Elapsed")[1], expected);
    }
});
