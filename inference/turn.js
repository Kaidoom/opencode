// Keep timing and usage only. Server slot counters lack a session ID.
function create(start, running) {
    return { start, running, end: undefined, outcome: "", steps: new Map(), tools: new Map(),
        summaries: new Map(), active: null, compacting: false, reasoning: false, lastTask: null, lastSummary: null };
}

function count(tokens) {
    if (!tokens || !Number.isFinite(tokens.output)) return undefined;
    return tokens.output + (Number.isFinite(tokens.reasoning) ? tokens.reasoning : 0);
}

// A live slot is provisional. Keep its last sample across streaming gaps and tools.
// Final usage replaces that sample on the same step, so it can never be added twice.
function taskKey(reading) {
    if (reading?.slots.length !== 1) return null;
    const slot = reading.slots[0];
    return slot.taskID == null ? null : JSON.stringify([reading.backend, slot.id, slot.taskID, slot.model]);
}

function preview(turn, reading) {
    const step = turn.active;
    if (!turn.running || !step || step.end || reading?.shared || reading?.slots.length !== 1) return;
    const slot = reading.slots[0];
    if (slot.phase !== "Generating" || !Number.isFinite(slot.generated)) return;
    const key = taskKey(reading);
    if (key && key === turn.lastTask && !step.task) return;
    if (step.task && step.task !== key) return;
    step.task = key;
    turn.lastTask = key;
    step.preview = Math.max(step.preview || 0, slot.generated);
}

function update(turn, type, data, at, eventID) {
    if (!turn.running) return turn;
    if (type.startsWith("session.compaction.")) {
        if (type === "session.compaction.started") {
            if (turn.compacting) return turn;
            turn.compacting = true;
            const message = typeof eventID === "string" && eventID.replace(/^evt_/, "msg_");
            turn.active = { id: data.inputID || message || "start:" + turn.summaries.size };
        } else {
            if (type === "session.compaction.ended") {
                const stamp = eventID || "end:" + at;
                if (!turn.compacting && turn.lastSummary != null && (!eventID || stamp === turn.lastSummary)) return turn;
                const id = turn.compacting ? turn.active.id : stamp;
                turn.summaries.set(id, count(data.tokens));
                turn.lastSummary = stamp;
            }
            if (turn.compacting) turn.active = null;
            turn.compacting = false;
        }
        return turn;
    }
    if (type.startsWith("session.reasoning.")) {
        turn.reasoning = type === "session.reasoning.started";
        return turn;
    }
    const id = data.assistantMessageID;
    if (!id) return turn;
    if (type.startsWith("session.tool.")) {
        const key = id + "/" + data.id;
        if (type === "session.tool.called") turn.tools.set(key, { start: at });
        else if (turn.tools.has(key)) turn.tools.get(key).end = at;
        return turn;
    }
    const step = turn.steps.get(id) || {};
    if (type === "session.step.started") {
        if (step.start && step.start === (data.started || at)) return turn;
        turn.active = { start: data.started || at };
        turn.steps.set(id, turn.active);
        turn.reasoning = false;
        return turn;
    }
    if (type === "session.step.first-token") step.first = at;
    if (type === "session.step.streamed") step.end = at;
    if (type === "session.step.ended" || type === "session.step.failed") {
        step.end = step.end || at;
        step.count = count(data.tokens);
        delete step.preview;
        if (turn.active === step) turn.active = null;
        turn.reasoning = false;
    }
    turn.steps.set(id, step);
    return turn;
}

// History comes newest first. Return the first index belonging to an earlier turn.
function ingest(turn, messages) {
    for (let i = 0; i < messages.length; i++) {
        const message = messages[i];
        const time = message.time || {};
        if (message.type === "idle") {
            if (turn.running || turn.steps.size || turn.summaries.size || turn.first != null || turn.idleID) return i;
            turn.idleID = message.id;
            turn.end = time.created;
            turn.outcome = message.outcome;
            continue;
        }
        // A queued prompt can move the busy timestamp. Only an idle marker splits turns.
        const at = activityTime(message);
        if (at != null) turn.first = at;
        if (message.type === "compaction") {
            if (message.status === "completed") turn.summaries.set(message.id ?? time.created, count(message.tokens));
            if (turn.running && message.status === "running" && !turn.active) {
                turn.compacting = true;
                turn.active = { id: message.id };
            }
        }
        if (message.type !== "assistant") continue;
        const parts = message.content || [];
        const tool = parts.find(p => p.type === "tool" && p.time?.ran);
        const end = time.streamed || tool?.time.ran || time.completed;
        if (!end && turn.running && parts[parts.length - 1]?.type === "reasoning") turn.reasoning = true;
        const step = { start: time.created, first: time.firstToken, end, count: count(message.tokens) };
        turn.steps.set(message.id, step);
        if (!end && turn.running && !turn.active) turn.active = step;
        for (const part of parts) {
            if (part.type === "tool" && part.time?.ran)
                turn.tools.set(message.id + "/" + part.id, { start: part.time.ran, end: part.time.completed });
        }
    }
    return -1;
}

function activityTime(message) {
    const type = message.type;
    if (type === "user" || type === "synthetic" || type === "assistant" || type === "compaction")
        return message.time?.created;
}

// Walk backwards from each idle marker to the first message in that turn.
// Keep the edge across pages. Starting a new interval skips the idle gap.
function addTime(past, message) {
    if (message.type === "idle") {
        past.edge = message.time?.created;
        return;
    }
    const at = activityTime(message);
    if (at == null || past.edge == null || at > past.edge) return;
    past.activeMs = (past.activeMs ?? 0) + (past.edge - at);
    past.edge = past.first = at;
}

function chatTime(past, timing) {
    if (!past || past.cursor) return {};
    const first = past.first ?? timing.first;
    if (first == null) return {};
    return { first, activeMs: (past.activeMs ?? 0) + (timing.activeMs ?? 0) };
}

// OpenCode's session usage also includes background generation. Match the visible
// turn totals instead, retaining only the subtotal and pagination metadata.
function addHistory(past, messages, offset = 0) {
    for (let i = offset; i < messages.length; i++) {
        const m = messages[i];
        addTime(past, m);
        if (m.type !== "assistant" && !(m.type === "compaction" && m.status === "completed")) continue;
        const n = count(m.tokens);
        if (n != null) past.total += n;
        else past.partial = true;
    }
}

// A long history read can overlap new step events after a reconnect or tab change.
// Merge by message ID so those events neither discard earlier pages nor add a step twice.
function mergeLive(turn, live) {
    if (live.start != null) turn.start = Math.min(live.start, turn.start ?? live.start);
    live.steps.forEach((step, id) => {
        const previous = turn.steps.get(id);
        if (previous && step.start == null) {
            step.start = previous.start;
            step.first ??= previous.first;
            step.end ??= previous.end;
        }
        turn.steps.set(id, step);
    });
    live.tools.forEach((tool, id) => turn.tools.set(id, tool));
    live.summaries.forEach((n, id) => turn.summaries.set(id, n));
    if (live.steps.size || live.compacting || live.summaries.size) {
        turn.active = live.active;
        turn.compacting = live.compacting;
        turn.reasoning = live.reasoning;
        turn.lastTask = live.lastTask;
        turn.lastSummary = live.lastSummary;
    }
}

function measure(turn, now) {
    const stop = turn.running ? now : turn.end;
    const firstMessage = turn.first ?? turn.start;
    const start = turn.start == null ? firstMessage : Math.min(turn.start, firstMessage);
    let first, tokens, generation, timed = 0, pending = false;
    let provisional = false, summaryTokens = 0, missingSummary = false;
    turn.summaries.forEach(n => {
        if (n == null) missingSummary = true;
        else summaryTokens += n;
    });
    if (turn.compacting && turn.active?.preview != null) {
        summaryTokens += turn.active.preview;
        provisional = true;
    }
    turn.steps.forEach(step => {
        const n = step.preview ?? step.count;
        if (n != null) tokens = (tokens || 0) + n;
        if (step.preview != null) provisional = true;
        if (!step.first || !stop) return;
        if (step.start && (!first || step.start < first.start)) first = step;
        const span = Math.max(0, (step.end || stop) - step.first);
        generation = (generation || 0) + span;
        if (!step.end || step.count == null) pending = true;
        else if (span > 0) timed += Math.max(0, step.count - 1);
    });
    let tools = 0, edge = 0, working = false;
    const spans = [];
    turn.tools.forEach(span => spans.push(span));
    for (const span of spans.sort((a, b) => a.start - b.start)) {
        if (!span.end && turn.running) working = true;
        const end = span.end || stop || span.start;
        tools += Math.max(0, end - Math.max(span.start, edge));
        edge = Math.max(edge, end);
    }
    const total = tokens != null || summaryTokens > 0 || turn.running ? (tokens || 0) + summaryTokens : undefined;
    return {
        first: firstMessage,
        activeMs: firstMessage != null && stop != null ? Math.max(0, stop - firstMessage) : undefined,
        elapsed: start != null && stop != null ? Math.max(0, stop - start) / 1000 : undefined,
        generation: generation == null ? undefined : generation / 1000,
        tools: tools / 1000, working, tokens,
        requests: turn.steps.size, compactions: turn.summaries.size,
        summaryTokens: missingSummary ? undefined : summaryTokens, total, provisional, missingSummary,
        average: !pending && generation && timed ? timed * 1000 / generation : undefined,
        ttft: first ? (first.first - first.start) / 1000 : undefined,
    };
}

module.exports = { create, update, ingest, addHistory, chatTime, measure, preview, mergeLive, taskKey };
