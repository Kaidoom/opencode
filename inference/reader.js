const { sample, model } = require("./slots");

function period(interval, running, reading, failures) {
    if (failures) return Math.max(interval, Math.min(30000, 1000 * (2 ** Math.min(5, failures - 1))));
    if (reading?.status === "No model") return Math.max(interval, 4000);
    return running || reading?.slots.length ? interval : Math.max(interval, 4000);
}

async function get(http, url, timeout) {
    try {
        const response = await http.FetchAsync({ url, timeout });
        if (!response.ok || response.text?.length > 1048576) return null;
        return response.json ?? JSON.parse(response.text);
    } catch (_) {
        return null;
    }
}

async function readSlots(http, url, at, previous) {
    const json = await get(http, url, 3);
    if (!json) return null;
    return sample(json, at, previous);
}

async function inspect(http, url, at, previous) {
    // Discard the wire response before any extra request for the model.
    const value = await readSlots(http, url, at, previous);
    if (!value || value.status !== "Online") return value;
    if (value.model) return value;

    let advertised = previous?.advertised;
    let checked = previous?.checked;
    if (previous?.backend !== value.backend || checked == null || at - checked >= 15 ||
        (value.slots.length && !previous?.slots.length)) {
        const list = (await get(http, url.slice(0, -6) + "/v1/models", 1))?.data;
        if (Array.isArray(list) && !list.length && !value.slots.length) return { status: "No model", slots: [] };
        advertised = Array.isArray(list) && list.length === 1 ? model(list[0]?.id) : undefined;
        checked = at;
        if (advertised !== previous?.advertised && previous?.advertised) {
            value.counters = {};
            for (const slot of value.slots) {
                delete slot.rate;
                delete slot.average;
                delete slot.promptRate;
            }
        }
    }
    value.model = advertised;
    value.advertised = advertised;
    value.checked = checked;
    for (const slot of value.slots) slot.model = slot.model || advertised;
    return value;
}

module.exports = { inspect, period };
