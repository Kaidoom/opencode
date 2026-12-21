const ui = require("@opencode/ui");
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

function age(now, at) {
    const mins = Math.floor((now - at) / 60000);
    if (mins < 1) return "Just now";
    if (mins < 60) return mins + " min ago";
    if (mins < 1440) return Math.floor(mins / 60) + " h ago";
    return Math.floor(mins / 1440) + " d ago";
}

function indicator(state, timing, prefs, compact, open, hover, now) {
    const visible = id => !(prefs.hidden || []).includes(id);
    const stats = visible("compaction") && state.compaction?.state;
    const turn = state.turn;
    const elapsed = elapsedTime(timing.elapsed);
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
    const fields = [];
    function field(text, width) {
        fields.push(ui.text(text, {
            size: 12, lineHeight: 15, w: width, textAlign: "center", tabular: true, noWrap: true,
            color: turn.running ? "text-chrome" : "text-muted",
        }));
    }
    if (visible("state")) field((live ? "Server · " : "") + label, 125);
    else if (live && visible("rate")) field("Server", 48);
    if (visible("rate")) field((speed != null && (derived || done) ? "≈ " : "") + rate(speed), 106);
    if (visible("tokens")) field(total + (tokens === 1 ? " token" : " tokens"), 124);
    if (visible("elapsed")) field(elapsed, 60);
    if (stats) field("↻ " + count(stats.total), 44);
    if (!fields.length) return null;
    const line = children => ui.row({ align: "center", gap: 2 }, children);
    const trigger = ui.col({
        key: "inference-meter", role: "button", label: "Inference settings", h: 32,
        justify: "center", align: "center", onPress: open, onHover: hover,
    }, compact && fields.length > 2 ? [line(fields.slice(0, 2)), line(fields.slice(2))] : [line(fields)]);

    const rows = [];
    function title(text) {
        rows.push(ui.text(text, { size: 12, weight: "medium", color: "text-chrome" }));
    }
    function row(id, name, text) {
        if (!visible(id) || text == null) return;
        rows.push(ui.row({ w: "full", justify: "between", align: "center", gap: 12 }, [
            ui.text(name, { size: 12, color: "text-muted" }),
            ui.text(text, { size: 12, tabular: true, color: "text-chrome", shrink: true, truncate: true }),
        ]));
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
    if (stats || visible("chatTokens")) {
        title("This chat");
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
    rows.push(ui.text("Server readings may include other sessions.\n≈ calculated   ·   – unavailable" + (partial ? "   ·   + partial total" : ""),
        { size: 11, color: "text-muted", wrap: true }));
    return ui.tooltip({ key: "inference-tip", side: "bottom", align: "end", gap: 6 }, [trigger, ui.col({ w: 334, gap: 5 }, rows)]);
}

module.exports = { indicator };
