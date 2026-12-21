const test = require("node:test");
const assert = require("node:assert/strict");
const { resolve, slotsURL } = require("../inference/endpoint");
const { sample, sum } = require("../inference/slots");
const { inspect, period } = require("../inference/reader");
const { create, ingest, update, measure } = require("../inference/turn");

const llama = { id: 0, id_task: 12, n_ctx: 4096, is_processing: true, n_prompt_tokens: 227 };
const basalt = {
    id: 0, is_processing: true, n_ctx: 131076, model: "test", state: "decoding", started: 12,
    generated: 210, tok_s: 107.8, prompt_tokens: 72, prefill_done: 72, reused: 0, prompt_ms: 235.7,
    ttft_s: 0.29, ctx_used: 282, drafts_offered: 116, drafts_accepted: 100,
};

test("a selected cloud provider overrides a local default without contacting it", () => {
    const docs = [{ type: "document", info: {
        model: "a/name", providers: {
            a: { settings: { baseURL: "http://127.0.0.2:3912/proxy/v1/", apiKey: "private" } },
            b: { settings: { baseURL: "https://example.org/v1" } },
        },
    } }];
    assert.equal(resolve(docs, {}), "http://127.0.0.2:3912/proxy/slots");
    assert.equal(resolve(docs, { providerId: "b" }), null);
    assert.equal(slotsURL("http://[::1]:456/v1", false), "http://[::1]:456/slots");
    const lan = "http://192.168.3.5:8000/slots";
    assert.equal(slotsURL(lan, true), lan);
    assert.equal(slotsURL(lan, false), null);
    for (const url of ["http://localhost.evil/", "http://user@localhost/", "http://localhost:99999",
        "file:///etc/passwd", "http://10.1.1.256", "http://127.0.0.1/?key=secret", "http://127.0.0.1/../v1"])
        assert.equal(slotsURL(url, true), null);
});

test("llama.cpp includes the final prompt batch, supports both counter layouts and discards debug text", () => {
    const run = (n, at, prev) => sample([{ ...llama, n_prompt_tokens_processed: n ? 227 : 0,
        prompt: "private", generated: "private", next_token: n === 3 ? { n_decoded: n } : [{ n_decoded: n }] }], at, prev);
    const a = run(0, 0), b = run(0, 1.5, a), c = run(3, 2, b), d = run(9, 2.5, c);
    assert.equal(c.slots[0].rate, undefined);
    assert.equal(c.slots[0].promptRate, 113.5);
    assert.equal(d.slots[0].promptRate, 113.5);
    assert.equal(d.slots[0].rate, 12);
    assert.equal(d.slots[0].average, 12);
    assert.equal(run(9, 3, d).slots[0].rate, 0);
    assert.equal(JSON.stringify(d).includes("private"), false);
});

test("Basalt native speed, draft counts, prefill cache, preemption and idle", () => {
    const read = sample([basalt], 1);
    const slot = read.slots[0];
    assert.equal(slot.rate, 107.8);
    assert.equal(slot.accepted, 100);
    assert.equal(slot.offered, 116);
    assert.equal(slot.ttft, 0.29);
    assert.equal(slot.promptRate.toFixed(1), "305.5");
    const pre = sample([{ ...basalt, generated: 0, state: "prefill", prefill_done: 55, reused: 40, prompt_ms: 100 }], 2);
    assert.equal(pre.slots[0].promptRate, 150);
    assert.equal(sample([{ ...basalt, state: "preempted" }], 3).slots[0].phase, "Paused");
    assert.deepEqual(sample([{ ...basalt, is_processing: false }], 4, read).slots, []);
});

test("task, model, restart, counter reset, backend switch and unload never bridge a speed measurement", () => {
    const before = sample([{ ...llama, next_token: { n_decoded: 7 } }], 0);
    const current = { ...llama, next_token: { n_decoded: 17 } };
    for (const delta of [{ id_task: 14 }, { model: "other" }, { next_token: { n_decoded: 1 } }])
        assert.equal(sample([{ ...current, ...delta }], 1, before).slots[0].rate, undefined);
    for (const rows of [[], [{}], [basalt], [{ ...llama, is_processing: false }]])
        assert.equal(sample([current], 1, sample(rows, 0.5, before)).slots[0].rate, undefined);
    assert.equal(sample([], 0).status, "No model");
    assert.equal(sample([llama, llama], 0).status, "Unsupported");
});

test("slot reordering keeps independent baselines and omits idle counters", () => {
    const rows = ns => ns.map((n, id) => ({ ...llama, id, next_token: [{ n_decoded: n }], is_processing: id !== 2 }));
    const a = sample(rows([2, 8, 200]), 1);
    const b = sample({ slots: rows([6, 14, 220]).reverse() }, 1.5, a);
    assert.deepEqual(b.slots.map(s => s.rate), [12, 8]);
    assert.equal(sum(b.slots, "generated"), 20);
    assert.equal(sum(b.slots, "rate"), 20);
});

test("reader changes adapters at the same address, backs off and omits credentials", async () => {
    const url = "http://127.0.0.1:9000/slots";
    const responses = [[basalt], [{ ...llama, next_token: { n_decoded: 6 } }], { data: [{ id: "advertised" }] }, [], null];
    const http = { async FetchAsync(request) {
        assert.deepEqual(Object.keys(request).sort(), ["timeout", "url"]);
        assert.ok([url, "http://127.0.0.1:9000/v1/models"].includes(request.url));
        const json = responses.shift();
        if (!json) throw new Error("offline");
        return { ok: true, json };
    } };
    const a = await inspect(http, url, 0);
    const b = await inspect(http, url, 1, a);
    assert.equal(a.backend, "Basalt");
    assert.equal(b.backend, "llama.cpp");
    assert.equal(b.model, "advertised");
    assert.equal(b.slots[0].rate, undefined);
    assert.equal((await inspect(http, url, 2, b)).status, "No model");
    assert.equal(await inspect(http, url, 3), null);
    assert.equal(period(500, true, a, 0), 500);
    assert.equal(period(500, false, { slots: [] }, 0), 4000);
    assert.equal(period(500, true, null, 9), 30000);
});

test("reasoning advances without visible text and tool overlap counts once", () => {
    const turn = create(1000, true);
    const step = (type, at, extra = {}) => update(turn, "session." + type, { assistantMessageID: "msg1", ...extra }, at);
    step("step.started", 1100);
    step("step.first-token", 1500);
    step("reasoning.started", 1500);
    assert.equal(turn.reasoning, true);
    assert.equal(measure(turn, 2000).elapsed, 1);
    assert.equal(measure(turn, 2000).tokens, undefined);
    step("step.streamed", 2500);
    step("tool.called", 2500, { id: "one" });
    step("tool.called", 3200, { id: "two" });
    assert.equal(measure(turn, 3500).working, true);
    step("tool.success", 4500, { id: "one" });
    step("tool.success", 5500, { id: "two" });
    step("step.ended", 5600, { tokens: { output: 6, reasoning: 5 } });
    const stats = measure(turn, 5700);
    assert.equal(stats.average, 10);
    assert.equal(stats.tools, 3);
    assert.equal(stats.generation, 1);
    assert.equal(stats.tokens, 11);
});

test("the last completed turn persists across multiple requests and stops at the previous idle marker", () => {
    const turn = create(1000, false);
    const message = firstToken => ({
        type: "assistant", id: String(firstToken), time: { created: firstToken-500, firstToken, streamed: firstToken+1000 },
        tokens: { reasoning: 5, output: 6 }, content: [],
    });
    const idle = created => ({ type: "idle", outcome: "succeeded", time: { created } });
    assert.equal(ingest(turn, [idle(8200), message(7000), message(1500), idle(500), message(100)]), 3);
    const result = measure(turn, 9900);
    assert.equal(result.tokens, 22);
    assert.equal(result.average, 10);
    assert.equal(result.elapsed, 7.2);
    assert.equal(result.ttft, 0.5);
});

test("live Basalt estimates pause for ambiguous or stale samples and reconcile with session usage", () => {
    const { preview } = require("../inference/turn");
    const turn = create(1000, true);
    const start = id => update(turn, "session.step.started", { assistantMessageID: id }, 1100);
    start("a");
    const reading = sample([basalt], 1);
    preview(turn, { ...reading, shared: true });
    preview(turn, sample([basalt, { ...basalt, id: 1 }], 2));
    assert.equal(measure(turn, 1200).total, 0);
    preview(turn, reading);
    preview(turn, sample([{ ...basalt, generated: 5 }], 3));
    preview(turn, { status: "Offline", slots: [] });
    assert.equal(measure(turn, 1300).total, 210);
    update(turn, "session.step.ended", { assistantMessageID: "a", tokens: { output: 211 } }, 1400);
    start("b");
    preview(turn, reading);
    assert.equal(measure(turn, 1500).total, 211);
    preview(turn, sample([{ ...basalt, started: 18, generated: 1 }], 4));
    assert.equal(measure(turn, 1600).total, 212);
});
