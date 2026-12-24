// Compaction belongs to an OpenCode chat. A server slot can serve unrelated chats.
const valid = n => Number.isFinite(n) && n >= 0;

function settings(entries, provider, model) {
    const config = {};
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (entry?.type !== "document") continue;
        const info = entry.info;
        const limit = info?.providers?.[provider]?.models?.[model]?.limit;
        if (limit?.context > 0) config.limit = limit.context;
        if (limit?.input > 0) config.input = limit.input;
        if (info?.compaction?.auto != null) config.auto = info.compaction.auto;
        if (info?.compaction?.buffer != null) config.buffer = info.compaction.buffer;
    }
    return config;
}

// Mirror SessionCompaction.calculateCeiling when context/usage lacks model limits.
function ceiling(window, config, catalog) {
    if (config.auto === false) return undefined;
    if (window?.compactionTrigger > 0) return window.compactionTrigger;
    let limit = window?.limit || config.limit || catalog;
    if (config.input) limit = Math.min(limit || config.input, config.input);
    if (!(limit > 0)) return undefined;
    const buffer = config.buffer;
    const reserve = typeof buffer === "string" ? Math.round(limit * parseFloat(buffer) / 100) : buffer;
    if (valid(reserve) && reserve < limit) return limit - reserve;
    return limit - Math.max(Math.floor(limit * 0.15), limit >= 32000 ? 16000 : 0);
}

function stepSize(tokens) {
    if (!valid(tokens?.input)) return undefined;
    const prompt = tokens.input + (tokens.cache?.read || 0) + (tokens.cache?.write || 0);
    if (prompt > 0) return prompt + (tokens.output || 0) + (tokens.reasoning || 0);
}

function estimate(usage) {
    const w = usage?.window;
    // Measured includes prompt cache reads and writes. Add only the latest step's answer.
    if (w?.measured > 0) return w.measured + (w.lastOutput || 0) + (w.lastReasoning || 0);
    if (usage?.estimatedTotal > 0) return usage.estimatedTotal;
}

async function history(get, sid, current, encode) {
    const stats = { total: 0, auto: 0, manual: 0, running: false };
    let cursor;
    const seen = new Set();
    do {
        const query = cursor ? "&cursor=" + encode(cursor) : "&order=desc";
        const page = await get("/api/session/" + sid + "/message?type=compaction&limit=32" + query);
        if (!current() || !Array.isArray(page?.data)) return;
        if (!cursor) stats.running = page.data[0]?.status === "running";
        for (const m of page.data) {
            if (m.type !== "compaction") continue;
            if (m.status !== "completed") continue;
            stats.total++;
            if (m.reason === "manual") stats.manual++;
            if (m.reason === "auto") stats.auto++;
            if (!stats.last && valid(m.time?.created)) stats.last = m.time.created;
        }
        const next = page.cursor?.next;
        if (!next || !page.data.length) break;
        if (seen.has(next)) return;
        seen.add(next);
        cursor = next;
    } while (cursor);
    return stats;
}

function track(services, session, changed, documents) {
    const { Server, System, Models } = services;
    const { serverId, id, directory } = session;
    const provider = session.providerId || session.usageProviderId;
    const model = session.modelId || session.usageModelId;
    const sid = Server.EncodeUri(id);
    const state = {};
    if (session.usage && provider === session.usageProviderId && model === session.usageModelId) {
        const u = session.usage;
        state.used = stepSize({ ...u, cache: { read: u.cacheRead, write: u.cacheWrite } });
    }
    let config = documents && settings(documents, provider, model);
    let revision = 0, step = 0, pending, detail, refreshed, closed = false;

    async function get(path) {
        if (closed) return;
        try {
            const response = await Server.RequestAsync("GET", path, null, { server: serverId, timeout: 6 });
            if (response.ok) return response.json;
        } catch (_) { /* Session history and context usage can fail independently. */ }
    }

    function reload() {
        const ticket = ++revision;
        if (pending) task.cancel(pending);
        const current = () => !closed && revision === ticket;
        pending = task.spawn(async () => {
            try {
                const stats = await history(get, sid, current, value => Server.EncodeUri(value));
                if (!current() || !stats) return;
                Object.assign(state, stats);
                changed();
            } catch (_) { /* A reconnect or the next hover can retry. */ }
            finally { if (current()) pending = null; }
        });
    }

    // The full context breakdown is more expensive than filtered history. Only ask on hover.
    function hover() {
        if (closed || state.running || detail || (refreshed != null && System.Now() - refreshed < 4000)) return;
        if (state.total == null && !pending) reload();
        const ticket = revision;
        const atStep = step;
        detail = task.spawn(async () => {
            try {
                if (!config) {
                    const docs = await get("/api/config?location%5Bdirectory%5D=" + Server.EncodeUri(directory));
                    if (closed || ticket !== revision) return;
                    if (docs) config = settings(docs.data || docs, provider, model);
                }
                if (config?.auto === false) {
                    state.disabled = true;
                    refreshed = System.Now();
                    changed();
                    return;
                }
                const res = await get("/api/experimental/session/" + sid + "/context/usage?topItems=1");
                if (closed || ticket !== revision) return;
                const usage = res?.data;
                if (usage && usage.sessionID !== id) return;
                const w = usage?.window;
                const same = !w?.model || ((!model || w.model.id === model) &&
                    (!provider || w.model.providerID === provider));
                const catalog = provider && model && Models?.Get(provider, model)?.contextLimit;
                state.trigger = ceiling(same && w, config || {}, catalog);
                if (same && atStep === step) state.used = estimate(usage) ?? state.used;
                if (!pending && valid(usage?.compactionCount) && state.total !== usage.compactionCount) {
                    state.total = usage.compactionCount;
                    state.auto = state.manual = state.last = undefined;
                    reload();
                }
                refreshed = System.Now();
                changed();
            } catch (_) { /* History still works if the experimental API is unavailable. */ }
            finally { detail = null; }
        });
    }

    function event(type, data) {
        if (type === "session.step.ended") {
            const used = stepSize(data.tokens);
            if (used != null) {
                step++;
                state.used = used;
            }
            return;
        }
        if (type === "session.compaction.started") {
            revision++;
            state.running = true;
        } else {
            state.running = false;
            refreshed = undefined;
            if (type !== "session.compaction.failed") state.used = undefined;
            reload();
        }
        changed();
    }

    function dispose() {
        closed = true;
        if (pending) task.cancel(pending);
        if (detail) task.cancel(detail);
    }

    reload();
    return { state, event, hover, dispose };
}

module.exports = { track, ceiling, settings, stepSize, estimate };
