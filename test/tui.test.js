const test = require("node:test");
const assert = require("node:assert/strict");
const { setImmediate: flush } = require("node:timers/promises");
const { monitor, history, poll } = require("../tui/monitor");
const { measure } = require("../inference/turn");
const { summary, details } = require("../inference/metrics");

const model = { providerID: "test", modelID: "example" };
const session = { id: "chat", time: { busy: 1000, idle: 4000 } };
const idle = { type: "idle", id: "end", time: { created: 4000 } };
const answer = { type: "assistant", id: "a", time: { created: 1500, firstToken: 2000, streamed: 3000 },
    tokens: { input: 230, output: 15, reasoning: 6 } };
const prior = { type: "idle", id: "old", time: { created: 900 } };
const compact = { type: "compaction", id: "c", status: "completed", reason: "auto",
    time: { created: 500 }, tokens: { output: 5 } };
function host(list, baseURL = "http://127.0.0.2:8080/v1") {
    return {
        client: {
            config: { get: async () => [{ type: "document", info: { providers: { test: { settings: { baseURL } } } } }] },
            session: { get: async () => session },
            message: { list },
        },
        data: { session: { status: () => "idle", list: () => [] } },
    };
}

test("TUI defers older pages and counts each completed compaction once", async () => {
    const calls = [];
    const { client } = host(async ({ cursor }) => {
        calls.push(cursor);
        return cursor ? { data: [compact, { ...answer, id: "b" }] }
            : { data: [idle, answer, prior], cursor: { next: "older" } };
    });
    const signal = new AbortController().signal;
    const first = await history(client, session.id, false, signal);
    assert.equal(first.past, undefined);
    assert.equal(measure(first.turn, 4000).total, 21);
    assert.deepEqual(calls, [undefined]);
    const all = await history(client, session.id, false, signal, undefined, true);
    assert.equal(all.past.total, 26);
    assert.equal(all.stats.auto, 1);
    assert.equal(all.used, 251);
    const cached = { through: prior.id, total: 26, stats: all.stats, used: 22 };
    const next = await history(client, session.id, false, signal, cached, true);
    assert.equal(next.past.total, 26);
    assert.equal(next.stats.total, 1);
    assert.equal(next.used, 251);
    assert.deepEqual(calls, [undefined, undefined, "older", undefined]);
});

test("TUI tracks tools and reasoning across requests, replacing previews with saved usage", async t => {
    let receive, stops = 0;
    const ctx = host(async () => ({ data: [idle, answer] }));
    const tracker = monitor(ctx, session, model, () => {}, (url, cb) => {
        assert.equal(url, "http://127.0.0.2:8080/slots");
        receive = cb;
        return () => { stops++; };
    });
    t.after(() => tracker.dispose());
    const { state, event } = tracker;
    const emit = (name, created, data) => event({ type: "session." + name, created,
        data: { sessionID: session.id, assistantMessageID: "next", ...data } });
    await flush();
    emit("execution.started", 4900, { sessionID: "other" });
    assert.equal(receive, undefined);
    emit("execution.started", 5000);
    await flush();
    emit("step.started", 5100);
    emit("reasoning.started", 5200);
    const reading = { status: "Online", backend: "Basalt",
        slots: [{ id: 0, taskID: 3, generated: 13, rate: 90, phase: "Generating" }] };
    receive(reading);
    const live = summary(state, measure(state.turn, 5400));
    assert.deepEqual([live.label, live.speed, live.total], ["Reasoning", "90.0 tok/s", "≈ 13"]);
    emit("step.ended", 5500, { tokens: { output: 12 } });
    emit("tool.called", 5600, { id: "cmd" });
    assert.equal(summary(state, measure(state.turn, 5700)).label, "Tools");
    emit("tool.success", 6100, { id: "cmd" });
    emit("step.started", 6200, { assistantMessageID: "last" });
    receive(reading);
    assert.equal(measure(state.turn, 6400).total, 12);
    emit("step.ended", 7000, { assistantMessageID: "last", tokens: { output: 8, reasoning: 1 } });
    emit("execution.succeeded", 7100);
    const end = measure(state.turn, 7100);
    assert.equal(end.tools, 0.5);
    assert.equal(end.requests, 2);
    assert.equal(end.total, 21);
    assert.equal(details(state, end, 7100).rows.find(r => r.name === "Total generated tokens").text, "42");
    assert.equal(stops, 1);
});

test("cloud sessions never start a poller or read message history", async t => {
    let calls = 0;
    const ctx = host(async () => { calls++; }, "https://example.com/v1");
    ctx.data.session.status = () => "running";
    const tracker = monitor(ctx, session, model, () => {}, () => { calls++; });
    t.after(() => tracker.dispose());
    await flush();
    await tracker.context();
    assert.equal(calls, 0);
});

test("TUI poller sends no credentials, rejects redirects and cancels pending reads", async () => {
    let options, finish, received = 0;
    const stop = poll("http://localhost/slots", () => received++, (_, opts) => {
        options = opts;
        return new Promise(resolve => { finish = resolve; });
    });
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers, undefined);
    stop();
    assert.equal(options.signal.aborted, true);
    finish(Response.json([]));
    await flush();
    assert.equal(received, 0);
});
