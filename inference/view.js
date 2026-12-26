const ui = require("@opencode/ui");
const { count, summary, details } = require("./metrics");

function indicator(state, timing, prefs, compact, open, hover, now) {
    const visible = id => !(prefs.hidden || []).includes(id);
    const stats = visible("compaction") && state.compaction?.state;
    const turn = state.turn;
    const { label, live, speed, total, elapsed, active } = summary(state, timing);
    const fields = [];
    function field(text, width) {
        fields.push(ui.text(text, {
            size: 12, lineHeight: 15, w: width, textAlign: "center", tabular: true, noWrap: true,
            color: turn.running ? "text-chrome" : "text-muted",
        }));
    }
    if (visible("state")) field((live ? "Server · " : "") + label, 125);
    else if (live && visible("rate")) field("Server", 48);
    if (visible("rate")) field(speed, 106);
    if (visible("tokens")) field(total + (timing.total === 1 ? " token" : " tokens"), 124);
    if (visible("chatTime")) field("Active " + active, 104);
    else if (visible("elapsed")) field(elapsed, 60);
    if (stats) field("↻ " + count(stats.total), 44);
    if (!fields.length) return null;
    const line = children => ui.row({ align: "center", gap: 2 }, children);
    const trigger = ui.col({
        key: "inference-meter", role: "button", label: "Inference settings", h: 32,
        justify: "center", align: "center", onPress: open, onHover: hover,
    }, compact && fields.length > 2 ? [line(fields.slice(0, 2)), line(fields.slice(2))] : [line(fields)]);

    const { rows: values, partial } = details(state, timing, now, visible);
    const rows = values.map(({ name, text }) => {
        if (text == null) return ui.text(name, { size: 12, weight: "medium", color: "text-chrome" });
        return ui.row({ w: "full", justify: "between", align: "center", gap: 12 }, [
            ui.text(name, { size: 12, color: "text-muted" }),
            ui.text(text, { size: 12, tabular: true, color: "text-chrome", shrink: true, truncate: true }),
        ]);
    });
    rows.push(ui.text("Server readings may include other sessions.\n≈ calculated   ·   – unavailable" + (partial ? "   ·   + partial total" : ""),
        { size: 11, color: "text-muted", wrap: true }));
    return ui.tooltip({ key: "inference-tip", side: "bottom", align: "end", gap: 6 }, [trigger, ui.col({ w: 334, gap: 5 }, rows)]);
}

module.exports = { indicator };
