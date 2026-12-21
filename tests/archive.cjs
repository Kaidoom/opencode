// Manual imports between a sandbox and a simulated desktop server.
const assert = require("node:assert/strict");
const archive = require("../fedlab/archive");
const lab = { serverId: "bench-1", profile: { id: "bench", title: "Benchmark" } };
const sid = "ses_abcdef123456a";
const tab = { active: true, kind: "session", server: "fedlab:bench-1", id: "tab", sessionId: sid };
const source = {
    info: { id: sid, title: "Test", permissions: ["sandbox"], parentID: "ses_parent", time: { created: 1, updated: 2 } },
    messages: [{ id: "msg_abc123456789a", type: "user", text: "Test" }],
};
const desktop = new Map();
const visible = () => [...desktop.values()].filter(d => !d.info.time.archived);
let active = tab, task, notice, opened, fail = false, seq = 0;
global.task = { spawn: fn => { task = fn(); } };
const ok = data => ({ ok: true, json: { data: structuredClone(data) } });
const services = {
    System: { Now: () => ++seq, RandomId: () => String(++seq).padStart(14, "0") },
    Tabs: { List: () => [active], Open: spec => (opened = spec) },
    Toast: { Show: spec => { notice = spec; }, Error: (title, description) => { notice = { title, description }; } },
    Server: {
        EncodeUri: encodeURIComponent,
        async RequestAsync(method, path, body, { server }) {
            if (server === tab.server && method === "GET" && path === "/api/experimental/session/" + sid + "/export") {
                return ok(source);
            }
            assert.equal(server, "local");
            if (path.startsWith("/api/session?")) return ok(visible().map(d => d.info));
            if (method === "POST" && path === "/api/experimental/session/import") {
                if (fail) return { ok: false, status: 409 };
                assert.equal(body.location.directory, archiveUI.directory);
                assert.ok(!desktop.has(body.info.id));
                desktop.set(body.info.id, body);
                return ok(body.info);
            }
            const entry = desktop.get(path.split("/")[3]);
            if (method === "PATCH" && body.archived) {
                entry.info.time.archived = ++seq;
                return { ok: true };
            }
            assert.equal(method, "GET");
            return ok(path.includes("/message?") ? entry.messages.slice(-1) : entry.info);
        },
    },
};
const archiveUI = archive({ GetService: name => services[name] }, { button: spec => spec }, { Fire() {} });
const control = () => archiveUI.button(lab, false);
async function click() {
    control().onPress();
    assert.equal(control().loading, true);
    await task;
    assert.equal(control().loading, false);
}
async function run() {
    const stale = control();
    for (const other of [{ server: "local" }, { kind: "draft" }, { server: "fedlab:other" }]) {
        active = { ...tab, ...other };
        assert.equal(control().disabled, true);
    }
    stale.onPress();
    assert.equal(task, undefined);
    active = tab;
    await click();
    const first = visible()[0];
    assert.equal(notice.title, "Conversation archived");
    assert.equal(opened, undefined);
    assert.notEqual(first.messages[0].id, source.messages[0].id);
    assert.equal(first.info.permissions, undefined);
    assert.equal(first.info.parentID, undefined);
    await click();
    assert.equal(desktop.size, 1);
    source.messages.push({ id: "msg_abc123456790b", type: "assistant", snapshot: {}, content: [] });
    fail = true;
    await click();
    assert.equal(notice.title, "Archive failed");
    assert.deepEqual(visible(), [first]);
    fail = false;
    await click();
    assert.equal(notice.title, "Conversation archive updated");
    assert.equal(visible().length, 1);
    const second = visible()[0];
    assert.equal(second.messages[1].snapshot, undefined);
    second.messages.push({ id: "msg_Desktop" });
    source.info.title = "Revised";
    await click();
    assert.equal(visible().length, 2);
    assert.equal(visible()[0], second);
    await click();
    assert.equal(notice.title, "Already up to date");
    assert.equal(desktop.size, 3);
    notice.actions.find(action => action.label === "Open on desktop").run();
    assert.equal(opened.server, "local");
    assert.equal(opened.sessionId, visible()[1].info.id);
    console.log("Manual archive, session selection, idempotence, retries, refresh, desktop edits and reopening passed.");
}
run().catch(err => { console.error(err); process.exitCode = 1; });
