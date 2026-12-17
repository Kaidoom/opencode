// Keep timing and usage only. Server slot counters lack a session ID.
function create(start, running) {
    return { start, running, end: undefined, outcome: "", steps: new Map(), tools: new Map(), reasoning: false };
}

function count(tokens) {
    if (!tokens || !Number.isFinite(tokens.output)) return undefined;
    return tokens.output + (Number.isFinite(tokens.reasoning) ? tokens.reasoning : 0);
}

function update(turn, type, data, at) {
    if (!turn.running) return turn;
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
        turn.steps.set(id, { start: data.started || at });
        turn.reasoning = false;
        return turn;
    }
    if (type === "session.step.first-token") step.first = at;
    if (type === "session.step.streamed") step.end = at;
    if (type === "session.step.ended" || type === "session.step.failed") {
        step.end = step.end || at;
        step.count = count(data.tokens);
        turn.reasoning = false;
    }
    turn.steps.set(id, step);
    return turn;
}

// Session history comes newest first. Stop at the preceding idle boundary.
function ingest(turn, messages) {
    for (const message of messages) {
        const time = message.time || {};
        if (message.type === "idle") {
            if (turn.running || turn.steps.size || turn.sent) return true;
            turn.end = time.created;
            turn.outcome = message.outcome;
            continue;
        }
        if (turn.start && time.created < turn.start && message.type !== "user") return true;
        if (message.type === "user" || message.type === "synthetic") turn.sent = time.created;
        if (message.type !== "assistant") continue;
        const parts = message.content || [];
        const tool = parts.find(p => p.type === "tool" && p.time?.ran);
        const end = time.streamed || tool?.time.ran || time.completed;
        if (!end && turn.running && parts[parts.length - 1]?.type === "reasoning") turn.reasoning = true;
        turn.steps.set(message.id, { start: time.created, first: time.firstToken, end, count: count(message.tokens) });
        for (const part of parts) {
            if (part.type === "tool" && part.time?.ran)
                turn.tools.set(message.id + "/" + part.id, { start: part.time.ran, end: part.time.completed });
        }
    }
    return false;
}

function measure(turn, now) {
    const stop = turn.running ? now : turn.end;
    const start = turn.start || turn.sent;
    let first, tokens, generation, timed = 0, pending = false;
    turn.steps.forEach(step => {
        if (step.count != null) tokens = (tokens || 0) + step.count;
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
    return {
        elapsed: start && stop ? Math.max(0, stop - start) / 1000 : undefined,
        generation: generation == null ? undefined : generation / 1000,
        tools: tools / 1000, working, tokens,
        average: !pending && generation && timed ? timed * 1000 / generation : undefined,
        ttft: first ? (first.first - first.start) / 1000 : undefined,
    };
}

module.exports = { create, update, ingest, measure };
