const { chatTime } = require("./turn");
const { sum } = require("./slots");

const count = n => n == null ? "–" : String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const rate = n => (n == null ? "–" : n.toFixed(1)) + " tok/s";
const seconds = n => n == null ? "–" : n.toFixed(1) + "s";
const ratio = (n, d) => count(n) + " / " + count(d) + " (" + (100 * n / d).toFixed(1) + "%)";

function phase(turn, timing, value, live) {
    if (!turn.running && timing.elapsed != null)
        return turn.outcome === "interrupted" ? "Stopped" : turn.outcome === "failed" ? "Failed" : "Complete";
    if (timing.working) return "Tools";
    if (!value) return "Connecting";
    if (value.status !== "Online") return value.status;
    if (!turn.running) return "Idle";
    if (!live) return "Waiting";
    if (turn.reasoning && value.slots.length === 1) return "Reasoning";
    return value.slots.some(s => s.phase === "Generating") ? "Generating" : value.slots[0].phase;
}

function elapsedTime(seconds) {
    if (seconds == null) return "–";
    if (seconds < 60) return Math.floor(seconds) + "s";
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + "m";
    return Math.floor(minutes / 60) + "h:" + String(minutes % 60).padStart(2, "0") + "m";
}

function clock(ms) {
    if (ms == null) return "–";
    const seconds = Math.floor(Math.max(0, ms) / 1000);
    const minutes = Math.floor(seconds / 60);
    const pad = n => String(n).padStart(2, "0");
    const prefix = minutes < 60 ? String(minutes) : Math.floor(minutes / 60) + ":" + pad(minutes % 60);
    return prefix + ":" + pad(seconds % 60);
}

function age(now, at) {
    const mins = Math.floor((now - at) / 60000);
    if (mins < 1) return "Just now";
    if (mins < 60) return mins + " min ago";
    if (mins < 1440) return Math.floor(mins / 60) + " h ago";
    return Math.floor(mins / 1440) + " d ago";
}

// Both hosts present the same values, including their provisional markers.
function summary(state, timing) {
    const stats = state.compaction?.state;
    const turn = state.turn;
    const elapsed = elapsedTime(timing.elapsed);
    const session = chatTime(state.past, timing);
    const done = !turn.running && timing.elapsed != null;
    const value = done && state.last ? state.last : state.reading;
    const slots = value?.slots || [];
    const compacting = turn.compacting || stats?.running;
    const live = turn.running && !compacting && !timing.working && slots.length > 0;
    const speed = done ? timing.average : live ? sum(slots, "rate") : undefined;
    const tokens = timing.total;
    const total = (timing.provisional ? "≈ " : "") + count(tokens) + (timing.missingSummary && tokens != null ? "+" : "");
    const derived = value?.backend === "llama.cpp";
    const label = compacting ? "Compacting" : phase(turn, timing, value, live);
    return { label, live, speed: (speed != null && (derived || done) ? "≈ " : "") + rate(speed),
        total, elapsed, session, active: clock(session.activeMs), done, value, slots, derived };
}

function details(state, timing, now, visible = () => true) {
    const { elapsed, session, active, done, value, slots, total, derived } = summary(state, timing);
    const turn = state.turn;
    const stats = visible("compaction") && state.compaction?.state;
    const rows = [];
    function title(name) { rows.push({ name }); }
    function row(id, name, text) {
        if (visible(id) && text != null) rows.push({ name, text });
    }
    title("This turn");
    row("elapsed", "Elapsed", elapsed);
    row("tokens", "Generated tokens", (timing.provisional && !turn.compacting ? "≈ " : "") + count(timing.tokens));
    row("tokens", "Compaction tokens", (timing.provisional && turn.compacting ? "≈ " : "") + count(timing.summaryTokens));
    row("tokens", "Total generated", total);
    row("requests", "Inference requests", count(timing.requests));
    row("compaction", "Compactions", count(timing.compactions));
    if (timing.ttft != null) row("ttft", "Time to first token", "≈ " + seconds(timing.ttft));
    if (timing.generation != null) row("generation", "Generation time", "≈ " + seconds(timing.generation));
    row("tools", "Tool execution", "≈ " + seconds(timing.tools));
    if (timing.average != null) row("average", "Average decode speed", "≈ " + rate(timing.average));
    if (stats || visible("chatTokens") || visible("chatTime")) {
        title("This chat");
        row("chatTime", "Active time", active);
        row("chatTime", "Since first message", clock(session.first == null ? null : now - session.first));
        const past = state.past;
        const known = past && !past.cursor;
        const chatTotal = known ? count(past.total + (timing.total ?? 0)) : "–";
        row("chatTokens", "Total generated tokens", (known && timing.provisional ? "≈ " : "") +
            chatTotal + (known && (past.partial || timing.missingSummary) ? "+" : ""));
    }
    if (stats) {
        const split = stats.auto != null ? " (" + stats.auto + " auto, " + stats.manual + " manual)" : "";
        row("compaction", "Compactions", count(stats.total) + split);
        if (stats.last != null) row("compaction", "Last compaction", age(now, stats.last));
        if (stats.running) row("compaction", "Compaction", "In progress");
        else if (stats.disabled) row("compaction", "Auto-compaction", "Off");
        else {
            row("compaction", "Auto-compact at", stats.trigger != null ? count(stats.trigger) + " tokens" : "–");
            const left = stats.trigger != null && stats.used != null ? Math.max(0, stats.trigger - stats.used) : null;
            row("compaction", "Until compaction", left == null ? "–" : "≈ " + count(left) + " tokens");
        }
    }
    title(done && state.last ? "Last server sample" : "Server");
    row("backend", "Backend", value?.backend || value?.status || "–");
    if (state.peak != null) row("peak", "Peak server speed", "≈ " + rate(state.peak));
    if (!slots.length) row("model", "Model", value?.model);
    for (const s of slots) {
        row("state", "Slot " + s.id, s.phase);
        row("model", "Model", s.model);
        if (s.rate != null) row("rate", "Live speed", (derived ? "≈ " : "") + rate(s.rate));
        if (s.average != null) row("average", "Sampled average", "≈ " + rate(s.average));
        if (s.generated != null) row("tokens", "Generated tokens", count(s.generated));
        if (s.ttft != null) row("ttft", "Time to first token", seconds(s.ttft));
        if (s.processed != null) row("prompt", "Prompt processed", s.prompt ? ratio(s.processed, s.prompt) : count(s.processed));
        if (s.cached) row("prompt", "Reused tokens", count(s.cached));
        if (s.promptRate != null) row("prompt", "Prompt speed", "≈ " + rate(s.promptRate));
        if (s.capacity && s.used != null) row("context", "Slot context", ratio(s.used, s.capacity));
        if (s.offered && s.accepted != null && s.accepted <= s.offered)
            row("drafts", "Drafts accepted / offered", ratio(s.accepted, s.offered));
    }
    const partial = timing.missingSummary || (visible("chatTokens") && state.past?.partial);
    return { rows, partial };
}

module.exports = { count, summary, details };
