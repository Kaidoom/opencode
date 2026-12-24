const { resolve } = require("../inference/endpoint");
const { inspect, period } = require("../inference/reader");
const { sum } = require("../inference/slots");
const { ceiling, settings, stepSize, estimate } = require("../inference/compaction");
const { create, update, ingest, addHistory, measure, mergeLive, preview, taskKey } = require("../inference/turn");

// Only the selected session owns a poller. One request at a time, no idle timer.
function poll(url, receive, fetcher = fetch) {
    const controller = new AbortController();
    const { signal } = controller;
    let timer, previous, failures = 0;
    const http = {
        async FetchAsync({ url, timeout }) {
            const response = await fetcher(url, {
                signal: AbortSignal.any([signal, AbortSignal.timeout(timeout * 1000)]),
                redirect: "error", credentials: "omit",
            });
            if (!response.ok || Number(response.headers.get("content-length")) > 1048576) {
                await response.body?.cancel();
                return { ok: false };
            }
            return { ok: true, text: await response.text() };
        },
    };
    async function tick() {
        const reading = await inspect(http, url, performance.now() / 1000, previous).catch(() => null);
        if (signal.aborted) return;
        previous = reading;
        failures = reading && ["Online", "No model"].includes(reading.status) ? 0 : failures + 1;
        receive(reading || { status: "Offline", slots: [] });
        if (!signal.aborted) timer = setTimeout(tick, period(500, true, reading, failures));
    }
    tick();
    return () => { clearTimeout(timer); controller.abort(); };
}

function record(stats, m) {
    if (m.type !== "compaction" || m.status !== "completed") return;
    stats.total++;
    if (m.reason === "auto" || m.reason === "manual") stats[m.reason]++;
    stats.last ??= m.time?.created;
}

// Read newest first, retaining neither messages nor tool content. Once a previous
// idle boundary is known, repeated reads can reuse everything behind that ID.
async function history(client, sessionID, running, signal, cached, full = false) {
    const session = await client.session.get({ sessionID }, { signal });
    if (signal.aborted) return;
    const turn = create(session.time.busy, running);
    if (!running) {
        turn.end = session.time.idle;
        turn.outcome = session.outcome;
    }
    const stats = { total: 0, auto: 0, manual: 0 };
    const past = { total: 0, partial: false };
    let cursor, used;
    const seen = new Set();
    do {
        const page = await client.message.list({ sessionID, limit: 100, ...(cursor ? { cursor } : { order: "desc" }) }, { signal });
        if (signal.aborted) return;
        const messages = page.data;
        const boundary = past.through ? 0 : ingest(turn, messages);
        const match = boundary >= 0 && cached && messages[boundary]?.id === cached.through;
        for (const m of match ? messages.slice(0, boundary) : messages) {
            record(stats, m);
            if (m.type === "assistant") used ??= stepSize(m.tokens);
        }
        if (match) {
            stats.total += cached.stats.total;
            stats.auto += cached.stats.auto;
            stats.manual += cached.stats.manual;
            stats.last ??= cached.stats.last;
            past.total += cached.total;
            past.partial ||= cached.partial;
            used ??= cached.used;
            break;
        }
        cursor = page.cursor?.next;
        if (boundary >= 0) {
            past.through ??= messages[boundary].id;
            addHistory(past, messages, boundary);
            if (cursor && !full) return { turn, used };
        }
        if (cursor && (!messages.length || seen.has(cursor))) throw new Error("Invalid history cursor");
        seen.add(cursor);
    } while (cursor);
    return { turn, past, stats, used };
}

function monitor(ctx, session, model, changed, startPoll = poll) {
    const id = session.id;
    const abort = new AbortController();
    const running = ctx.data.session.status(id) === "running";
    const state = { id, url: null, turn: create(session.time.busy, running), compaction: { state: {} } };
    let stop, clock, read, cache, config, detail, expanded = false;
    let revision = 0;
    const closed = () => abort.signal.aborted;

    function observe(value) {
        if (closed()) return;
        state.reading = value;
        const turn = state.turn;
        if (turn.running && !measure(turn, Date.now()).working) {
            const shared = ctx.data.session.list().some(other => other.id !== id &&
                ctx.data.session.status(other.id) === "running" && other.model?.providerID === model.providerID);
            if (!shared) preview(turn, value);
            if (state.last?.backend !== value.backend || state.last?.model !== value.model) {
                state.last = undefined;
                state.peak = undefined;
            }
            if (value.slots.length && !turn.compacting) {
                state.last = value;
                const speed = sum(value.slots, "rate");
                if (speed != null) state.peak = Math.max(state.peak || 0, speed);
            }
        }
        changed();
    }

    async function refresh() {
        if (!state.url) return;
        read?.abort();
        const { signal } = read = new AbortController();
        try {
            const result = await history(ctx.client, id, state.turn.running, signal, cache, expanded);
            if (!result || signal.aborted) return;
            const { turn, past, stats, used } = result;
            if (turn.running) mergeLive(turn, state.turn);
            state.turn = turn;
            state.past = past;
            Object.assign(state.compaction.state, { total: undefined, auto: undefined, last: undefined }, stats);
            if (used != null) state.compaction.state.used = used;
            // The next turn can stop at this idle message, even for a long chat.
            if (!turn.running && turn.idleID && past) {
                const timing = measure(turn, turn.end);
                cache = { through: turn.idleID, total: past.total + (timing.total ?? 0),
                    partial: past.partial || timing.missingSummary, stats, used };
            }
            changed();
        } catch (_) { /* Keep live counters if history is unavailable during reconnect. */ }
    }

    function sync() {
        if (state.url && state.turn.running) {
            stop ??= startPoll(state.url, observe);
            clock ??= setInterval(changed, 500);
        } else {
            stop?.();
            stop = undefined;
            clearInterval(clock);
            clock = undefined;
        }
        changed();
    }

    async function configure() {
        const ticket = ++revision;
        const docs = await ctx.client.config.get({ location: session.location }, { signal: abort.signal }).catch(() => []);
        if (closed() || ticket !== revision) return;
        const url = resolve(docs, { providerId: model.providerID, modelId: model.modelID });
        if (url !== state.url) {
            stop?.();
            stop = undefined;
            read?.abort();
            state.url = url;
            state.reading = state.last = state.peak = undefined;
        }
        config = settings(docs, model.providerID, model.modelID);
        state.compaction.state.disabled = config.auto === false;
        state.compaction.state.trigger = ceiling(null, config);
        if (url) refresh();
        sync();
    }

    async function context() {
        if (!state.url || detail) return;
        expanded = true;
        if (!state.past) refresh();
        if (!ctx.client.experimental?.session?.contextUsage) return;
        detail = true;
        const ticket = revision;
        try {
            const usage = await ctx.client.experimental.session.contextUsage({ sessionID: id, topItems: 1 }, { signal: abort.signal });
            if (closed() || ticket !== revision || usage.sessionID !== id) return;
            const stats = state.compaction.state;
            stats.trigger = ceiling(usage.window, config);
            stats.used = estimate(usage) ?? stats.used;
            changed();
        } catch (_) { /* Older servers may lack the optional context endpoint. */ }
        finally { detail = false; }
    }

    function event(event) {
        if (closed()) return;
        const { type, data, created, id: eventID } = event;
        if (type === "server.connected") {
            state.turn = create(session.time.busy, ctx.data.session.status(id) === "running");
            return configure();
        }
        if (type === "config.updated") return configure();
        if (data?.sessionID !== id) return;
        const turn = state.turn;
        if (type === "session.revert.committed") {
            state.past = cache = state.last = state.peak = state.reading = undefined;
            state.compaction.state.used = undefined;
            refresh();
            return;
        }
        if (type === "session.execution.started") {
            if (turn.running) return;
            state.turn = create(created, true);
            state.turn.lastTask = taskKey(state.reading);
            state.last = state.peak = state.reading = undefined;
            state.past = undefined;
            if (state.url) refresh();
            return sync();
        }
        if (/^session\.execution\.(succeeded|interrupted|failed)$/.test(type)) {
            turn.running = false;
            turn.end = created;
            turn.outcome = type.slice("session.execution.".length);
            sync();
            if (state.url) refresh();
            return;
        }
        if (!turn.running || !/^session\.(step|reasoning|compaction|tool)\./.test(type) || type.endsWith(".delta")) return;
        if (type.startsWith("session.tool.") && !/^session\.tool\.(called|success|failed)$/.test(type)) return;
        update(turn, type, data, created, eventID);
        if (type === "session.step.ended") state.compaction.state.used = stepSize(data.tokens);
        if (type === "session.compaction.ended") refresh();
        changed();
    }

    configure();
    return { state, event, context, dispose() {
        abort.abort();
        read?.abort();
        stop?.();
        clearInterval(clock);
    } };
}

module.exports = { monitor, poll, history };
