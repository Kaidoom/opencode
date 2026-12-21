const plugin = require("@opencode/plugin");
const { slotsURL } = require("./endpoint");
const { inspect, period } = require("./reader");
const preferences = require("./preferences");

// The app half owns the network requests, even with several windows on the same provider.
module.exports = plugin.defineApp(ctx => {
    const Http = ctx.GetService("Http");
    const Contracts = ctx.GetService("Contracts");
    const prefs = preferences(ctx.GetService("Store"));
    const endpoints = new Map();

    function publish() {
        const readings = [];
        endpoints.forEach((entry, url) => {
            if (entry.public) readings.push({ url, reading: entry.public });
        });
        Contracts.Provide("inference", { watch, readings });
    }

    function schedule(entry, ms) {
        if (entry.timer) task.cancel(entry.timer);
        entry.delay = ms;
        entry.timer = task.spawn(async () => {
            // Rune supplies elapsed seconds on its monotonic frame clock.
            const elapsed = await task.wait(ms / 1000);
            if (endpoints.get(entry.url) !== entry) return;
            entry.at += elapsed;
            tick(entry);
        });
    }

    function delay(entry) {
        let active = false;
        entry.users.forEach(running => { if (running) active = true; });
        const n = prefs.Get().interval;
        return period([250, 500, 1000, 2000, 5000].includes(n) ? n : 500, active, entry.last, entry.failures);
    }

    function tick(entry) {
        const ms = delay(entry);
        schedule(entry, ms);
        if (entry.flight) return;
        entry.flight = task.spawn(async () => {
            let reading;
            try {
                reading = await inspect(Http, entry.url, entry.at, entry.last);
            } catch (_) {
                reading = null;
            }
            if (endpoints.get(entry.url) !== entry) return;
            entry.flight = null;
            entry.last = reading;
            entry.failures = reading && (reading.status === "Online" || reading.status === "No model") ? 0 : entry.failures + 1;
            // Concurrent active windows cannot associate a server task with just one turn.
            let active = 0;
            entry.users.forEach(running => { if (running) active++; });
            const next = reading ? { status: reading.status, backend: reading.backend, model: reading.model, slots: reading.slots, shared: active > 1 }
                : { status: "Offline", slots: [] };
            const signature = JSON.stringify(next);
            if (entry.signature !== signature) {
                entry.public = next;
                entry.signature = signature;
                publish();
            }
            const wait = delay(entry);
            if (entry.delay !== wait) schedule(entry, wait);
        });
    }

    function stop(entry) {
        endpoints.delete(entry.url);
        if (entry.timer) task.cancel(entry.timer);
        if (entry.flight) task.cancel(entry.flight);
    }

    function watch(key, url, running) {
        const settings = prefs.Get();
        if (!key || settings.enabled === false || !url || slotsURL(url, !!settings.endpoint && url === settings.endpoint) !== url) url = null;
        let removed = false;
        endpoints.forEach((entry, address) => {
            if (address === url || !entry.users.delete(key) || entry.users.size) return;
            stop(entry);
            removed = true;
        });
        if (removed) publish();
        if (!url) return;
        let entry = endpoints.get(url);
        if (!entry) {
            entry = { url, users: new Map(), at: 0, failures: 0 };
            endpoints.set(url, entry);
            entry.users.set(key, running);
            tick(entry);
        } else {
            const old = delay(entry);
            entry.users.set(key, running);
            if (delay(entry) !== old) {
                entry.last = null;
                schedule(entry, delay(entry));
            }
        }
    }

    prefs.Changed.Connect(() => {
        endpoints.forEach(entry => {
            if (prefs.Get().enabled === false) stop(entry);
            else if (entry.delay !== delay(entry)) {
                entry.last = null;
                schedule(entry, delay(entry));
            }
        });
    });
    ctx.Disposing.Connect(() => endpoints.forEach(stop));
    publish();
});
