import { createEffect, createMemo, createRoot, createSignal, Index, onCleanup, Show, untrack } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import type { Plugin } from "@opencode/plugin/tui";
import { monitor, measure, summary, details } from "./tui/shared.mjs";

export default {
    id: "kaidev.inference",
    setup,
} satisfies Plugin.Definition;

function watch(ctx: Plugin.Context) {
    const [current, setCurrent] = createSignal<ReturnType<typeof monitor>>();
    const [now, setNow] = createSignal(Date.now(), { equals: false });
    const redraw = () => setNow(Date.now());
    const selected = createMemo(() => {
        const route = ctx.ui.router.current();
        if (route.type !== "session") return;
        const session = ctx.data.session.get(route.sessionID);
        if (!session) return;
        const model = ctx.ui.model.current() ?? (session.model && {
            providerID: session.model.providerID, modelID: session.model.id,
        });
        if (model) return { session, model };
    }, undefined, { equals: (a, b) => a?.session.id === b?.session.id &&
        a?.model.providerID === b?.model.providerID && a?.model.modelID === b?.model.modelID });

    createEffect(() => {
        const target = selected();
        if (!target) return setCurrent(undefined);
        const tracker = untrack(() => monitor(ctx, target.session, target.model, redraw));
        setCurrent(tracker);
        onCleanup(() => tracker.dispose());
    });
    onCleanup(ctx.data.listen(({ details: event }) => current()?.event(event)));
    const reading = createMemo(() => {
        const state = current()?.state;
        const at = now();
        if (state?.url) return { state, at, timing: measure(state.turn, at) };
    });

    return { current, reading };
}

function setup(ctx: Plugin.Context) {
    // Keep the host's keymap context. Only the monitor needs its own Solid lifetime.
    const { current, reading, dispose } = createRoot(dispose => ({ ...watch(ctx), dispose }));
    function open() {
        if (!reading()) {
            ctx.ui.toast.show({ title: "Inference", message: "Open a session with a local inference provider." });
            return;
        }
        current()?.context();
        ctx.ui.dialog.show(() => {
            const dimensions = useTerminalDimensions();
            const [ageAt, setAgeAt] = createSignal(Date.now());
            const timer = setInterval(() => setAgeAt(Date.now()), 1000);
            onCleanup(() => clearInterval(timer));
            const report = createMemo(() => {
                const item = reading();
                return item && details(item.state, item.timing, Math.max(item.at, ageAt()));
            });
            return (
                <box paddingLeft={2} paddingRight={2} gap={1}>
                    <box flexDirection="row" justifyContent="space-between">
                        <text fg={ctx.theme.text.base}><b>Inference</b></text>
                        <text fg={ctx.theme.text.muted}>esc</text>
                    </box>
                    <scrollbox height={Math.min(report()?.rows.length || 1, Math.max(3, dimensions().height - 10))} focused>
                        <Index each={report()?.rows}>{row =>
                            row().text == null
                                ? <text fg={ctx.theme.hue.accent[500]}><b>{row().name}</b></text>
                                : <box flexDirection="row" justifyContent="space-between" gap={1}>
                                    <text fg={ctx.theme.text.muted}>{row().name}</text>
                                    <text truncate wrapMode="none" fg={ctx.theme.text.base}>{row().text}</text>
                                </box>
                        }</Index>
                    </scrollbox>
                    <text fg={ctx.theme.text.muted}>
                        Server readings may include other sessions.{"\n"}≈ calculated   ·   – unavailable{report()?.partial ? "   ·   + partial total" : ""}
                    </text>
                </box>
            );
        });
        ctx.ui.dialog.set({ centered: true });
    }

    ctx.keymap.layer(() => ({ mode: "global", commands: [{
        id: "inference.show", title: "Inference statistics", palette: true, group: "Session",
        slash: { name: "inference" }, run: open,
    }] }));
    ctx.ui.slot({
        append: "session.composer.top",
        render: props => {
            const data = createMemo(() => {
                const item = reading();
                if (!item || item.state.id !== props.sessionID) return;
                return summary(item.state, item.timing);
            });
            return <Show when={data()}>{s =>
                <text wrapMode="none" truncate flexShrink={1} fg={s().done ? ctx.theme.text.muted : ctx.theme.text.base}
                    onMouseUp={open}>
                    {s().live ? "Server · " : ""}{s().label} · {s().speed} · {s().total} tokens · Active {s().active}
                </text>
            }</Show>;
        },
    });
    return dispose;
}
