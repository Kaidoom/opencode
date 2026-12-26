const plugin = require("@opencode/plugin");
const { isFedlab, resolve, slotsURL } = require("./endpoint");
const { create, update, ingest, addHistory, measure, preview, mergeLive, taskKey } = require("./turn");
const { track } = require("./compaction");
const { sum } = require("./slots");
const settings = require("./settings");
const { indicator } = require("./view");
const preferences = require("./preferences");

module.exports = plugin.defineWindow(ctx => {
    const { System, Server, Sessions, Store, Contracts, Layout } = ctx.services;
    const live = Contracts.Use("inference");
    const client = System.RandomId();
    const prefs = preferences(Store);
    const redraw = ctx.CreateSignal();
    const history = new Map();
    let target = null;
    let timer = null;
    let disposed = false;
    let watching = "";
    let connected = false;
    let now = System.Now();

    function changed() {
        now = System.Now();
        redraw.Fire();
    }

    settings.install(ctx, prefs);

    function observe() {
        if (!target || !target.url || live.State() !== "active") return;
        const data = live.Get().readings.find(r => r.url === target.url)?.reading;
        const backend = prefs.Get().backend;
        const value = data?.backend && backend && backend !== "Auto" && backend !== data.backend ?
            { status: "Mismatch", slots: [] } : data;
        target.reading = value;
        const turn = target.turn;
        const sampling = turn.running && value && !measure(turn, System.Now()).working;
        if (sampling) preview(turn, value);
        if (sampling && !turn.compacting && !target.compaction?.state.running) {
            if (value.status !== "Online" || target.last?.backend !== value.backend ||
                (target.last?.model && value.model && target.last.model !== value.model)) {
                target.peak = undefined;
                target.last = null;
            }
            if (value.slots.length) {
                const speed = sum(value.slots, "rate");
                if (speed != null && value.slots.some(s => s.phase === "Generating"))
                    target.peak = Math.max(target.peak || 0, speed);
                target.last = value;
                history.set(target.key, { start: turn.start, last: value, peak: target.peak });
                if (history.size > 64) history.delete(history.keys().next().value);
            }
        }
        changed();
    }

    function sync() {
        const url = target?.url;
        const running = !!target?.turn.running;
        const key = url ? url + "/" + running : "";
        if (!url || (!running && !showAge())) {
            if (timer) task.cancel(timer);
            timer = null;
        } else if (!timer) {
            timer = task.spawn(async () => {
                while (!disposed && target?.url && (target.turn.running || showAge())) {
                    await task.wait(target.turn.running ? 0.25 : 1);
                    if (!disposed && (target?.turn.running || showAge())) changed();
                }
            });
        }
        if (live.State() === "active" && key !== watching) {
            watching = key;
            live.Get().watch(client, url || "", running);
            observe();
        }
        changed();
    }

    function page(t, cursor) {
        const query = cursor ? "cursor=" + Server.EncodeUri(cursor) : "order=desc";
        const path = "/api/session/" + Server.EncodeUri(t.id) + "/message?limit=32&" + query;
        return Server.RequestAsync("GET", path, null, { server: t.serverId, timeout: 5 });
    }

    function showAge() {
        return target?.hovered && !(prefs.Get().hidden || []).includes("chatTime");
    }

    // The inline clock needs all previous turns. When hidden, defer older pages to hover.
    function loadPast(t) {
        const past = t.past;
        const hidden = prefs.Get().hidden || [];
        if (!past?.cursor || past.pending || !t.url) return;
        if (hidden.includes("chatTime") && (!t.hovered || hidden.includes("chatTokens"))) return;
        past.pending = true;
        past.task = task.spawn(async () => {
            try {
                while (past.cursor && target === t && t.past === past && !disposed) {
                    const result = await page(t, past.cursor);
                    if (target !== t || t.past !== past || !result.ok || disposed) return;
                    const messages = result.json?.data;
                    if (!Array.isArray(messages)) return;
                    const next = result.json.cursor?.next;
                    if (next && (next === past.cursor || past.seen.has(next) || !messages.length)) return;
                    addHistory(past, messages);
                    past.seen.add(past.cursor);
                    past.cursor = next;
                }
                past.seen.clear();
                changed();
            } catch (_) { /* Leave the total unavailable until the next hover. */ }
            finally { past.pending = false; past.task = null; }
        });
    }

    async function loadTurn(t) {
        const stamp = ++t.load;
        const sid = Server.EncodeUri(t.id);
        const current = () => t === target && t.load === stamp && !disposed;
        const info = await Server.RequestAsync("GET", "/api/session/" + sid, null, { server: t.serverId, timeout: 4 });
        if (!current() || !info.ok) return;
        const session = info.json?.data;
        const time = session?.time || {};
        const turn = create(time.busy, t.turn.running);
        if (!turn.running) {
            turn.end = time.idle;
            turn.outcome = session?.outcome;
        }
        let cursor;
        const cursors = new Set();
        let past = { total: 0, partial: false, through: undefined, cursor: undefined, seen: cursors };
        while (current()) {
            const result = await page(t, cursor);
            if (!current() || !result.ok) return;
            const messages = result.json?.data;
            if (!Array.isArray(messages)) return;
            const boundary = ingest(turn, messages);
            cursor = result.json.cursor?.next;
            if (cursor && (cursors.has(cursor) || !messages.length)) return;
            if (boundary >= 0) {
                past.through = messages[boundary].id;
                if (past.through && past.through === t.past?.through) past = t.past;
                else {
                    addHistory(past, messages, boundary);
                    past.cursor = cursor;
                }
                break;
            }
            if (!cursor) break;
            cursors.add(cursor);
        }
        if (!current() || (turn.start == null && turn.first == null && t.turn.start != null)) return;
        if (!past.cursor) past.seen.clear();
        if (turn.running) mergeLive(turn, t.turn);
        t.turn = turn;
        if (t.past !== past && t.past?.task) task.cancel(t.past.task);
        t.past = past;
        loadPast(t);
        const saved = history.get(t.key);
        if (saved && saved.start === turn.start) {
            t.last = saved.last;
            t.peak = saved.peak;
        }
        sync();
    }

    function refresh(t) {
        if (!t.url) return;
        if (t.historyTask) task.cancel(t.historyTask);
        t.historyTask = task.spawn(async () => {
            try { await loadTurn(t); } catch (_) { /* The server can disconnect mid-read. */ }
        });
    }

    function startTracker(t, session, docs) {
        if (t.url && !(prefs.Get().hidden || []).includes("compaction"))
            t.compaction = track(ctx.services, session, changed, docs);
    }

    function release() {
        target?.compaction?.dispose();
        if (target?.past?.task) task.cancel(target.past.task);
        if (target?.historyTask) task.cancel(target.historyTask);
        if (target?.configTask) task.cancel(target.configTask);
        target = null;
    }

    function route(force) {
        if (disposed) return;
        const session = Sessions.Routed();
        const config = prefs.Get();
        const lab = isFedlab(session?.serverId);
        if (!session || (!lab && !Server.IsLocal()) || config.enabled === false) {
            if (target) {
                release();
                sync();
            }
            return;
        }
        const provider = session.providerId || (lab && session.usageProviderId);
        const override = lab ? "" : config.endpoint;
        const key = [session.serverId, session.id, session.directory, provider, session.modelId, override].join("\n");
        if (!force && target?.key === key) {
            if ((config.hidden || []).includes("compaction")) {
                target.compaction?.dispose();
                target.compaction = null;
            } else if (!target.compaction) startTracker(target, session);
            if (session.busy !== target.turn.running) {
                if (session.busy) begin(target, System.Now());
                else end(target, System.Now(), "succeeded");
            }
            return;
        }
        const t = {
            key, id: session.id, serverId: session.serverId, turn: create(session.busy ? System.Now() : undefined, session.busy),
            load: 0, last: null, reading: null, past: null, hovered: false,
            url: lab ? resolve([], session) : slotsURL(override, true),
        };
        release();
        target = t;
        sync();
        if (override || (lab && provider)) {
            refresh(t);
            startTracker(t, session);
            return;
        }
        t.configTask = task.spawn(async () => {
            try {
                const path = "/api/config?location%5Bdirectory%5D=" + Server.EncodeUri(session.directory);
                const res = await Server.RequestAsync("GET", path, null, { server: t.serverId, timeout: 5 });
                if (t !== target || disposed || !res.ok) return;
                const docs = res.json?.data || res.json;
                t.url = resolve(docs, session);
                startTracker(t, session, docs);
                sync();
                observe();
                refresh(t);
            } catch (_) { /* Re-evaluate on reconnection or configuration change. */ }
        });
    }

    function begin(t, at) {
        if (t.turn.running) return;
        if (t.past) {
            const previous = measure(t.turn, at);
            if (previous.activeMs != null) {
                t.past.first ??= previous.first;
                t.past.activeMs = (t.past.activeMs ?? 0) + previous.activeMs;
            }
            t.past.total += previous.total ?? 0;
            t.past.partial ||= previous.missingSummary;
            t.past.through = t.turn.idleID;
        }
        t.load++;
        t.last = null;
        t.peak = undefined;
        history.delete(t.key);
        t.turn = create(at, true);
        t.turn.lastTask = taskKey(t.reading);
        sync();
        if (!t.past?.through) refresh(t);
    }

    function end(t, at, outcome) {
        t.turn.running = false;
        t.turn.end = at;
        t.turn.outcome = outcome;
        sync();
        refresh(t);
    }

    function event(e) {
        if (!target || disposed || (e.serverId && e.serverId !== target.serverId)) return;
        const body = e.data || {};
        const data = body.sessionID ? body : body.data;
        if (data?.sessionID !== target.id) return;
        const at = body.created || System.Now();
        if (e.type.startsWith("session.compaction.") || e.type === "session.revert.committed") {
            if (e.type.startsWith("session.compaction.")) update(target.turn, e.type, data, at, body.id);
            else {
                if (target.past?.task) task.cancel(target.past.task);
                target.past = null;
                refresh(target);
            }
            target.compaction?.event(e.type, data);
            changed();
            return;
        }
        if (e.type === "session.step.ended") target.compaction?.event(e.type, data);
        if (e.type === "session.execution.started") return begin(target, at);
        if (e.type.startsWith("session.execution.")) return end(target, at, e.type.slice("session.execution.".length));
        if (!target.turn.running) return;
        update(target.turn, e.type, data, at);
        changed();
    }

    for (const name of ["execution.", "step.", "reasoning.started", "reasoning.ended", "tool.called", "tool.success", "tool.failed"])
        Server.OnEvent("session." + name).Connect(event);
    for (const name of ["compaction.started", "compaction.ended", "compaction.failed", "revert.committed"])
        Server.OnEvent("session." + name).Connect(event);
    Server.OnEvent("config.updated").Connect(() => route(true));
    Server.Connected.Connect(() => route(true));
    Sessions.RoutedChanged.Connect(() => route(false));
    Sessions.Changed.Connect(session => {
        if (session.id === target?.id || !target) route(false);
    });
    prefs.Changed.Connect(() => {
        route(false);
        if (target) loadPast(target);
        observe();
        sync();
    });
    live.Changed.Connect(() => {
        const active = live.State() === "active";
        if (active !== connected) {
            connected = active;
            watching = "";
            sync();
        }
        observe();
    });
    ctx.Disposing.Connect(() => {
        disposed = true;
        release();
        sync();
    });

    ctx.AddSlot({
        id: "telemetry", at: "session.header", order: 9,
        render: (view, props) => {
            if (!target?.url || props.active === false || target.id !== props.sessionId) return null;
            return view.Memo("header", [target.key, redraw.Version(), props.compact].join("/"), () =>
                indicator(target, measure(target.turn, now), prefs.Get(), props.compact,
                    () => Layout.OpenSettings("inference"), e => {
                        if (!target || target.id !== props.sessionId) return;
                        target.hovered = e.entered;
                        if (e.entered) {
                            loadPast(target);
                            target.compaction?.hover();
                        }
                        sync();
                    }, now));
        },
    });
    connected = live.State() === "active";
    route(false);
});
