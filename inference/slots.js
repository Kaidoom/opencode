// Project immediately. A debug /slots reply can contain the entire prompt and generated text.
function number(n) {
    return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function model(value) {
    return typeof value === "string" && value.length > 0 ? value.slice(0, 256) : undefined;
}

function basalt(r) {
    const generated = number(r.generated);
    const processed = number(r.prefill_done);
    const cached = number(r.reused);
    const ms = number(r.prompt_ms);
    return {
        phase: r.state === "preempted" ? "Paused" : r.state === "decoding" || generated ? "Generating" : "Prefill",
        generated, processed, cached, rate: number(r.tok_s), ttft: number(r.ttft_s),
        used: number(r.ctx_used), prompt: number(r.prompt_tokens),
        promptRate: ms && processed !== undefined ? 1000 * Math.max(0, processed - (cached || 0)) / ms : undefined,
        offered: number(r.drafts_offered), accepted: number(r.drafts_accepted),
    };
}

function llama(r) {
    const next = Array.isArray(r.next_token) ? r.next_token[0] : r.next_token;
    const generated = number(next?.n_decoded);
    return {
        phase: generated ? "Generating" : "Prefill",
        generated, processed: number(r.n_prompt_tokens_processed),
        cached: number(r.n_prompt_tokens_cache),
        // This buffer grows during decode, so it isn't a fixed prefill target.
        used: number(r.n_prompt_tokens),
    };
}

function sample(json, at, previous) {
    const rows = Array.isArray(json) ? json : json?.slots;
    if (!Array.isArray(rows)) return { status: "Unsupported", slots: [] };
    if (!rows.length) return { status: "No model", slots: [] };
    const ids = new Set();
    for (const r of rows) {
        if (!r || !Number.isInteger(r.id) || ids.has(r.id) || typeof r.is_processing !== "boolean")
            return { status: "Unsupported", slots: [] };
        ids.add(r.id);
    }
    const isBasalt = rows.some(r => r.tok_s != null || r.prefill_done != null || r.ctx_used != null);
    if (!isBasalt && !rows.some(r => r.n_ctx != null || r.id_task != null || r.next_token))
        return { status: "Unsupported", slots: [] };
    const backend = isBasalt ? "Basalt" : "llama.cpp";
    const counters = {};
    const slots = [];
    for (const r of rows) {
        if (!r.is_processing) continue;
        const slot = isBasalt ? basalt(r) : llama(r);
        slot.id = r.id;
        slot.model = model(r.model);
        slot.capacity = number(r.n_ctx);
        const taskID = isBasalt ? number(r.started) : number(r.id_task) ?? model(r.id_task);
        slot.taskID = taskID;
        const before = previous?.backend === backend ? previous.counters?.[r.id] : undefined;
        const same = before && at > before.at && before.taskID === taskID && before.model === slot.model &&
            (slot.generated || 0) >= (before.generated || 0) && (slot.processed || 0) >= (before.processed || 0);
        const last = same ? before : null;
        const n = slot.generated;
        const p = slot.processed;
        if (!isBasalt && last) {
            if (n && last.generated) slot.rate = (n - last.generated) / (at - last.at);
            // Include prompt batches which first appear alongside the first decoded token.
            const start = last.prefill;
            slot.promptRate = start && p > last.processed ? (p - start.count) / (at - start.at) : last.promptRate;
        }
        const first = slot.phase === "Generating" && n ? last?.first || { count: n, at } : null;
        if (first && at > first.at) slot.average = (n - first.count) / (at - first.at);
        const prefill = slot.phase === "Prefill" && p !== undefined ? last?.prefill || { count: p, at } : null;
        counters[r.id] = { taskID, model: slot.model, at, first, prefill, generated: n, processed: p, promptRate: slot.promptRate };
        slots.push(slot);
    }
    return { status: "Online", backend, slots, counters, model: slots[0]?.model || model(rows[0].model) };
}

function sum(slots, field) {
    if (field === "rate" && slots.every(s => s.phase === "Prefill" && s.rate == null)) return undefined;
    if (!slots.length || slots.some(s => s[field] == null && !(field === "rate" && s.phase === "Prefill"))) return undefined;
    return slots.reduce((total, s) => total + (s[field] || 0), 0);
}

module.exports = { sample, sum, model };
