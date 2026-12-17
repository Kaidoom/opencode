const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");

test("two windows share one request, a slow reply skips ticks and disconnect discards late data", async () => {
    const filename = path.resolve(__dirname, "../inference/app.js");
    const load = createRequire(filename);
    const requests = [];
    const ticks = [];
    const task = {
        spawn: callback => callback(),
        wait: seconds => new Promise(resolve => ticks.push(() => resolve(seconds))),
        cancel() {},
    };
    const services = {
        Http: { FetchAsync: () => new Promise(resolve => requests.push(resolve)) },
        Contracts: { Provide: (name, api) => { current = api; } },
        Store: { Value: (_, defaults) => ({ Get: () => defaults, Changed: { Connect() {} } }) },
    };
    const module = {};
    let current;
    vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
        task, module,
        require: id => id === "@opencode/plugin" ? { defineApp: cb => cb } : load(id),
    });
    module.exports({ GetService: name => services[name], Disposing: { Connect() {} } });
    const flush = () => new Promise(resolve => setImmediate(resolve));
    const url = "http://127.0.0.1:5555/slots";
    current.watch("one", url, true);
    current.watch("two", url, true);
    ticks.shift()();
    await flush();
    assert.equal(requests.length, 1);
    current.watch("one", "", false);
    const reply = { ok: true, json: [{ id: 0, is_processing: true, model: "local", tok_s: 45, generated: 10, prompt: "private" }] };
    requests.shift()(reply);
    await flush();
    assert.equal(current.readings[0].reading.slots[0].rate, 45);
    assert.equal(JSON.stringify(current.readings).includes("private"), false);
    ticks.shift()();
    await flush();
    assert.equal(requests.length, 1);
    current.watch("two", "", false);
    requests.shift()(reply);
    await flush();
    assert.equal(current.readings.length, 0);
    ticks.shift()();
    await flush();
    assert.equal(requests.length, 0);
});
