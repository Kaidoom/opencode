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
    let now = 1000000;
    const services = {
        Server: {
            IsLocal: () => selected?.serverId === "local", Connected: signal(), OnEvent: on,
            EncodeUri: encodeURIComponent, RequestAsync: async (method, url, _, options) => {
                paths.push(url);
                return request(url, options, method);
            },
        },
        System: { Now: () => now, RandomId: () => "one" },
        Sessions: { Routed: () => selected, RoutedChanged: routed, Changed: signal() },
        Contracts: { Use: () => live }, Store: { Value: () => ({ Get: () => prefs, Changed: preferenceChanged }) },
    };
    read(name)({ services, CreateSignal: signal, Disposing: signal(), AddSlot: value => { slot = value; } });
    return {
        polls, paths, prefs,
        at(ms) { now = ms; },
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

test("the optional turn clock uses the same whole units in the header and tooltip", () => {
    const win = header();
    win.hide(["chatTime"]);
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

const inline = win => win.render()[0].flat().find(text => / tokens?$/.test(text));
const field = (win, name) => win.render()[1].find(row => row[0] === name)?.[1];

test("one turn keeps its live count across tools, compaction, stale slots and the final idle event", () => {
    const win = header();
    win.select({ ...chat, busy: true });
    const emit = (name, data) => win.event("session." + name, { sessionID: chat.id, ...data });
    const step = (id, name, data) => emit("step." + name, { assistantMessageID: id, ...data });
    const sample = (taskID, generated) => win.sample(desktop, { id: 0, phase: "Generating", taskID, generated });
    sample(0, 900);
    assert.equal(inline(win), "0 tokens");
    step("a", "started");
    sample(1, 75);
    assert.equal(inline(win), "≈ 75 tokens");
    step("a", "streamed");
    emit("tool.called", { assistantMessageID: "a", id: "read" });
    sample(2, 2400);
    assert.equal(inline(win), "≈ 75 tokens");
    step("a", "ended", { tokens: { input: 600, output: 70, reasoning: 10 } });
    assert.equal(inline(win), "80 tokens");
    emit("tool.success", { assistantMessageID: "a", id: "read" });
    emit("compaction.started");
    sample(1, 85);
    assert.equal(inline(win), "80 tokens");
    sample(3, 10);
    assert.equal(inline(win), "≈ 90 tokens");
    assert.equal(field(win, "Compaction tokens"), "≈ 10");
    emit("compaction.ended", { tokens: { output: 12 } });
    emit("compaction.ended", { tokens: { output: 12 } });
    assert.equal(inline(win), "92 tokens");
    step("b", "started");
    sample(3, 11);
    assert.equal(inline(win), "92 tokens");
    sample(4, 30);
    assert.equal(inline(win), "≈ 122 tokens");
    sample(5, 900);
    assert.equal(inline(win), "≈ 122 tokens");
    step("b", "ended", { tokens: { output: 31 } });
    emit("execution.succeeded");
    assert.equal(inline(win), "123 tokens");
    assert.equal(field(win, "Generated tokens"), "111");
    assert.equal(field(win, "Compaction tokens"), "12");
    assert.equal(field(win, "Total generated"), "123");
    assert.equal(field(win, "Inference requests"), "2");
    assert.equal(field(win, "Compactions"), "1");
    emit("execution.started");
    assert.equal(inline(win), "0 tokens");
});

test("restored 39-step turn includes the compaction summary once across paged history", async () => {
    const steps = (n, total, start) => Array.from({ length: n }, (_, i) => ({
        type: "assistant", id: "step" + (start + i), time: { created: start + i, completed: start + i + 1 },
        tokens: { output: i ? 1000 : total - 1000 * (n - 1) },
    }));
    const summary = { ...completed("auto", 150), id: "summary", tokens: { output: 17000, reasoning: 197 } };
    const history = [
        { type: "idle", time: { created: 10 } }, ...steps(19, 88169, 100), summary,
        ...steps(20, 25131, 200), { type: "idle", time: { created: 300 } },
    ].reverse();
    const win = header(url => {
        if (url.includes("type=compaction")) return response([summary, completed("manual", 2)]);
        if (url.includes("cursor=page2")) return response(history.slice(32));
        if (url.includes("/message")) return response(history.slice(0, 32), "page2");
        return response({ time: { busy: 100, idle: 300 } });
    });
    win.select(chat);
    await flush();
    assert.equal(inline(win), "130,497 tokens");
    assert.equal(field(win, "Generated tokens"), "113,300");
    assert.equal(field(win, "Compaction tokens"), "17,197");
    assert.equal(field(win, "Total generated"), "130,497");
    assert.equal(field(win, "Inference requests"), "39");
    assert.equal(field(win, "Compactions"), "1");
    assert.match(display(win), /2 \(1 auto, 1 manual\)/);
});

test("hidden chat stats still account for completed summaries and ignore failed compactions", () => {
    const win = header();
    win.hide(["compaction"]);
    win.select({ ...chat, busy: true });
    const emit = (name, output) => win.event("session.compaction." + name, { sessionID: chat.id, tokens: { output } });
    emit("started");
    emit("failed", 30);
    emit("started");
    emit("ended", 10);
    emit("started");
    emit("ended", 20);
    assert.equal(inline(win), "30 tokens");
    assert.equal(field(win, "Compactions"), undefined);
    win.hide(["tokens", "requests"]);
    assert.equal(inline(win), undefined);
    assert.equal(field(win, "Inference requests"), undefined);
    assert.equal(field(win, "Compactions"), "2");
});

test("reconnecting during a request combines earlier history with events arriving mid-read", async () => {
    let finish;
    const win = header(url => {
        if (url.includes("type=compaction")) return response([]);
        if (url.includes("/message")) return new Promise(resolve => { finish = resolve; });
        return response({ time: { busy: 1000 } });
    });
    win.select({ ...chat, busy: true });
    await flush();
    win.event("session.step.started", { sessionID: chat.id, assistantMessageID: "new", started: 3000 });
    win.sample(desktop, { id: 0, phase: "Generating", taskID: 10, generated: 55 });
    finish(response([
        { type: "assistant", id: "new", time: { created: 3000 } },
        { ...completed("auto", 2400), id: "summary", tokens: { output: 80 } },
        { type: "assistant", id: "first", time: { created: 1000, completed: 2000 }, tokens: { output: 100 } },
    ]));
    await flush();
    assert.equal(inline(win), "≈ 235 tokens");
    win.event("session.step.ended", { sessionID: chat.id, assistantMessageID: "new", tokens: { output: 56 } });
    assert.equal(inline(win), "236 tokens");
    assert.equal(field(win, "Inference requests"), "2");
});

test("turn history beyond 512 messages reaches the preceding idle and flags unavailable summary usage", async () => {
    const win = header(url => {
        if (url.includes("type=compaction")) return response([]);
        if (!url.includes("/message")) return response({ time: { busy: 1, idle: 3000 } });
        const page = Number(url.split("cursor=")[1] || 0);
        if (page === 17) return response([
            { ...completed("auto", 2), id: "unknown" },
            { type: "idle", time: { created: 1 } },
            { type: "assistant", id: "previous", tokens: { output: 9000 } },
        ]);
        return response(Array.from({ length: 32 }, (_, i) => ({
            type: "assistant", id: String(page * 32 + i), tokens: { output: 1 }, time: { created: 2000 - page * 32 - i },
        })), String(page + 1));
    });
    win.select(chat);
    await flush();
    assert.equal(inline(win), "544+ tokens");
    assert.equal(field(win, "Inference requests"), "544");
    assert.equal(field(win, "Compaction tokens"), "–");
});

const chatTotal = win => field(win, "Total generated tokens");
const idle = at => ({ id: "idle-" + at, type: "idle", time: { created: at } });
const answer = (at, output, reasoning = 0) => ({
    id: "msg-" + at, type: "assistant", time: { created: at, completed: at + 1 },
    tokens: { input: 500, cache: { read: 1000 }, output, reasoning },
});
const summary = (at, output) => ({ ...completed("auto", at), id: "summary-" + at, tokens: { output } });

test("chat generation sums prior turns and summaries only, then follows live usage without double counting", async () => {
    let latest = [idle(90), answer(80, 5), summary(70, 7), answer(60, 40, 3), idle(50), answer(40, 25)];
    const win = header(url => {
        if (url.includes("type=compaction")) return response([]);
        if (url.includes("cursor=older")) return response([summary(30, 12), idle(20), answer(10, 8),
            { ...summary(5, 500), status: "failed" }, { type: "user", tokens: { output: 300 } }]);
        if (url.includes("/message")) return response(latest, "older");
        return response({ time: { busy: 55, idle: 90 }, tokens: { output: 9999 } });
    });
    win.hide(["chatTime"]); // Without an inline clock, the token subtotal remains lazy.
    win.select(chat);
    await flush();
    const reads = () => win.paths.filter(p => p.includes("cursor=older")).length;
    assert.equal(reads(), 0);
    assert.equal(chatTotal(win), "–");
    win.hover();
    win.hover();
    await flush();
    assert.equal(chatTotal(win), "100");
    assert.equal(inline(win), "55 tokens");
    assert.equal(reads(), 1);
    const emit = (type, data = {}) => win.event("session." + type, { sessionID: chat.id, ...data });
    emit("execution.started", { created: 100 });
    assert.equal(chatTotal(win), "100");
    emit("step.started", { assistantMessageID: "msg-110", started: 110 });
    win.sample(desktop, { id: 0, phase: "Generating", taskID: 11, generated: 8 });
    assert.equal(chatTotal(win), "≈ 108");
    emit("step.ended", { assistantMessageID: "msg-110", tokens: { output: 9, reasoning: 1 } });
    emit("compaction.started");
    emit("compaction.ended", { tokens: { output: 25 } });
    assert.equal(chatTotal(win), "135");
    latest = [idle(150), summary(130, 25), answer(110, 9, 1), ...latest];
    emit("execution.succeeded", { created: 150 });
    await flush();
    assert.equal(inline(win), "35 tokens");
    assert.equal(chatTotal(win), "135");
    assert.equal(reads(), 1);
    win.hide(["compaction"]);
    assert.equal(chatTotal(win), "135");
    win.hide(["chatTokens"]);
    assert.equal(chatTotal(win), undefined);
});

test("older history retries after a failed page and a revert invalidates the subtotal", async () => {
    let tries = 0;
    const win = header(url => {
        if (url.includes("type=compaction")) return response([]);
        if (url.includes("cursor=first")) return response([answer(15, 25)], "second");
        if (url.includes("cursor=second")) return ++tries === 1 ? { ok: false } : response([answer(10, tries)]);
        if (url.includes("/message")) return response([idle(40), answer(30, 1), idle(20)], "first");
        return response({ time: { busy: 30, idle: 40 } });
    });
    win.select(chat);
    await flush();
    assert.equal(tries, 1);
    assert.equal(chatTotal(win), "–");
    win.hover();
    await flush();
    assert.equal(chatTotal(win), "28");
    win.event("session.revert.committed", { sessionID: chat.id });
    await flush();
    assert.equal(chatTotal(win), "29");
});

test("a late page cannot leak a prior chat's generation into the next server", async () => {
    let finish;
    const win = header((url, { server }) => {
        if (url.includes("type=compaction")) return response([]);
        if (url.includes("cursor=next")) return new Promise(resolve => { finish = resolve; });
        if (url.includes("/message")) return server === "local"
            ? response([idle(40), answer(30, 70), idle(20), summary(10, 5)])
            : response([idle(40), answer(30, 2), idle(20)], "next");
        return response({ time: { busy: 30, idle: 40 } });
    });
    win.select(chat);
    await flush();
    win.hover();
    await flush();
    win.select({ ...chat, serverId: "local" });
    await flush();
    finish(response([answer(1, 900)]));
    await flush();
    assert.equal(chatTotal(win), "75");
});

test("session time spans queued prompts, tools, compactions and separate turns, excluding idle gaps", async () => {
    const user = created => ({ type: "user", time: { created } });
    const win = header(url => {
        if (url.includes("type=compaction")) return response([]);
        if (url.includes("cursor=previous")) return response([user(3000), answer(2000, 1), user(1000)]);
        if (url.includes("/message")) return response([idle(81000), answer(78000, 5), user(75000),
            summary(73000, 2), answer(72000, 6), user(71000), idle(51000), answer(41000, 3)], "previous");
        return response({ time: { busy: 75000, idle: 81000 } });
    });
    win.at(101000);
    win.select(chat);
    await flush();
    assert.equal(field(win, "Elapsed"), "10s");
    assert.equal(field(win, "Active time"), "1:00");
    assert.equal(field(win, "Since first message"), "1:40");
    assert.ok(win.render()[0].flat().includes("Active 1:00"));
    assert.equal(chatTotal(win), "17");
    win.at(181000);
    win.hover();
    assert.equal(field(win, "Active time"), "1:00");
    assert.equal(field(win, "Since first message"), "3:00");
    function emit(type, when, more = {}) {
        win.at(when);
        win.event("session." + type, { sessionID: chat.id, created: when, assistantMessageID: "a", ...more });
    }
    emit("execution.started", 201000);
    emit("step.started", 202000);
    emit("step.ended", 204000, { tokens: { output: 7 } });
    emit("tool.called", 205000, { id: "tool" });
    emit("execution.started", 210000);
    emit("tool.success", 211000, { id: "tool" });
    assert.equal(field(win, "Active time"), "1:10");
    assert.equal(field(win, "Tool execution"), "≈ 6.0s");
    assert.equal(chatTotal(win), "24");
    emit("execution.interrupted", 213000);
    assert.equal(field(win, "Active time"), "1:12");
    assert.equal(field(win, "Elapsed"), "12s");
});

test("hiding the active clock restores the turn clock without hiding chat tokens", async () => {
    const win = header(url => {
        if (url.includes("type=compaction")) return response([]);
        if (url.includes("/message")) return response([idle(3603000), answer(1000, 3)]);
        return response({ time: { busy: 1000, idle: 3603000 } });
    });
    win.at(3603000);
    win.select(chat);
    await flush();
    assert.equal(field(win, "Active time"), "1:00:02");
    win.hide(["chatTime"]);
    assert.equal(field(win, "Active time"), undefined);
    assert.ok(win.render()[0].flat().includes("1h:00m"));
    assert.equal(chatTotal(win), "3");
});
