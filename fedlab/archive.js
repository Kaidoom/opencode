// The installer supplies the desktop working directory. Never use a path from the guest.
const directory = "@@SANDBOX@@";

module.exports = (ctx, ui, redraw) => {
    const Server = ctx.GetService("Server");
    const System = ctx.GetService("System");
    const Tabs = ctx.GetService("Tabs");
    const Toast = ctx.GetService("Toast");
    const enc = value => Server.EncodeUri(value);
    const selected = () => Tabs.List().find(tab => tab.active && tab.kind === "session" && tab.sessionId);
    const selection = () => selected()?.id || "";
    let saving = "";

    async function request(server, method, path, body = null) {
        const res = await Server.RequestAsync(method, "/api/" + path, body, { server, timeout: 90 });
        if (!res.ok) throw Error(res.error || "OpenCode returned HTTP " + res.status);
        return res.json || (res.text ? JSON.parse(res.text) : {});
    }

    async function list() {
        const items = [];
        let cursor;
        do {
            const query = cursor ? "cursor=" + enc(cursor) :
                "directory=" + enc(directory) + "&archived=false&order=desc";
            const page = await request("local", "GET", "session?limit=100&" + query);
            for (const info of page.data) {
                if (info.location?.directory === directory && info.metadata?.fedlab?.copy === info.id) items.push(info);
            }
            cursor = page.cursor?.next;
        } while (cursor);
        // A continued desktop branch can be more recently edited than the last import.
        return items.sort((a, b) => b.metadata.fedlab.saved - a.metadata.fedlab.saved);
    }

    function open(id) {
        if (!Tabs.Open({ server: "local", sessionId: id, directory, focus: true })) {
            Toast.Error("Desktop server unavailable", "Check Settings > Servers.");
        }
    }

    function saved(title, info, detail) {
        Toast.Show({ title, description: detail || info.title, variant: "success",
            actions: [{ label: "Open on desktop", run: () => open(info.id) }] });
    }

    // Imports reject reused session and message IDs. Retain the time prefix for sorting.
    function fresh(id) {
        return id.slice(0, 16) + System.RandomId().replace(/-/g, "").slice(0, 14);
    }

    async function save(tab, profile) {
        const sid = tab.sessionId;
        const source = tab.server + "/" + sid;
        const { data } = await request(tab.server, "GET", "experimental/session/" + enc(sid) + "/export");
        if (data?.info?.id !== sid || !Array.isArray(data.messages)) throw Error("Unexpected session export.");
        const { info, messages } = data;
        if (!messages.length) throw Error("This conversation has no completed messages yet.");
        const title = "[" + profile + "] " + (info.title || "Session");
        const revision = JSON.stringify([title, messages.length, messages[messages.length - 1].id]);
        const previous = (await list()).find(item => item.metadata.fedlab.source === source);
        const prior = previous?.metadata.fedlab;
        if (prior?.revision === revision) {
            saved("Already up to date", previous);
            return;
        }

        const id = fresh(sid);
        const location = { directory };
        for (const message of messages) {
            message.id = fresh(message.id);
            delete message.snapshot;
            delete message.credentialID;
        }
        const stamp = { source, copy: id, revision, title, saved: System.Now(), last: messages[messages.length - 1].id };
        // Do not carry sandbox permission grants, fork links or workspace state to the desktop.
        const desktop = { id, title, location, projectID: info.projectID, model: info.model,
            cost: info.cost, tokens: info.tokens, time: { created: info.time.created, updated: info.time.updated },
            metadata: { fedlab: stamp } };
        const imported = await request("local", "POST", "experimental/session/import",
            { info: desktop, messages, location });
        if (imported.data?.id !== id || imported.data.location?.directory !== directory) {
            throw Error("Desktop import could not be confirmed.");
        }

        // Retire only an unchanged earlier copy, after a successful import. Never delete a session.
        if (previous) {
            try {
                const path = "session/" + enc(previous.id);
                const old = (await request("local", "GET", path)).data;
                const latest = (await request("local", "GET", path + "/message?limit=1&order=desc")).data[0];
                if (old.location?.directory === directory && old.metadata?.fedlab?.copy === previous.id && !old.revert &&
                    old.title === prior.title && latest?.id === prior.last && !(old.time.busy > (old.time.idle || 0))) {
                    await request("local", "PATCH", path, { archived: true });
                } else {
                    saved("Conversation archived", desktop, "Kept your changed desktop conversation separate.");
                    return;
                }
            } catch (_) {
                saved("Conversation archived", desktop, "The previous copy may still be visible.");
                return;
            }
        }
        saved(previous ? "Conversation archive updated" : "Conversation archived", desktop);
    }

    function button(lab, busy) {
        const key = "fedlab:" + lab.serverId;
        const tab = selected();
        const matches = tab?.server === key;
        return ui.button({
            key: lab.profile.id + "-archive", text: "Archive conversation", size: "small", variant: "neutral",
            disabled: busy || !!saving || !matches, loading: saving === key,
            help: matches ? "Save completed messages from “" + tab.title + "” to Sandbox on the desktop." :
                "Select a conversation in this lab before opening Settings.",
            onPress: () => {
                const current = selected();
                if (saving || busy || !matches || current?.server !== key || current.sessionId !== tab.sessionId) return;
                saving = key;
                redraw.Fire();
                task.spawn(async () => {
                    try { await save(tab, lab.profile.title); }
                    catch (e) { Toast.Error("Archive failed", String(e)); }
                    finally { saving = ""; redraw.Fire(); }
                });
            },
        });
    }

    return { selection, button, directory };
};
