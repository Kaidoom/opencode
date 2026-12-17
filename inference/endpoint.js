// The Rune VM doesn't supply the browser URL API. Accept only unambiguous local addresses.
function slotsURL(input, explicit) {
    if (typeof input !== "string") return null;
    const m = input.trim().match(/^(https?):\/\/(localhost|\[::1\]|\[[fdc][0-9a-f:]+\]|[0-9.]+)(?::([1-9][0-9]{0,4}))?(\/[a-z0-9._~/-]*)?$/i);
    if (!m || Number(m[3]) > 65535) return null;
    const host = m[2].toLowerCase();
    if (host !== "localhost" && host !== "[::1]") {
        if (host.startsWith("[")) {
            if (!explicit || !/^\[f[cd][a-f0-9]{2}:/.test(host)) return null;
        } else {
            const parts = host.split(".");
            if (parts.length !== 4 || parts.some(s => !/^(0|[1-9]\d{0,2})$/.test(s) || Number(s) > 255)) return null;
            const a = Number(parts[0]), b = Number(parts[1]);
            const lan = a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
            if (a !== 127 && !(explicit && lan)) return null;
        }
    }
    const path = (m[4] || "").replace(/\/+$/, "").replace(/\/v1$/, "");
    if (path.split("/").some(p => p === "." || p === "..") || path.includes("//")) return null;
    const port = m[3] ? ":" + m[3] : "";
    return m[1].toLowerCase() + "://" + host + port + path + (path.endsWith("/slots") ? "" : "/slots");
}

function resolve(config, session) {
    const docs = Array.isArray(config) ? config.filter(e => e && e.type === "document" && e.info).map(e => e.info).reverse() : [];
    let provider = session.providerId;
    let id = session.modelId;
    if (!provider) {
        const ref = docs.find(d => d.model)?.model;
        if (typeof ref === "string") {
            const fields = ref.split("/");
            provider = fields.shift();
            id = fields.join("/");
        } else if (ref) {
            provider = ref.providerID;
            id = ref.model;
        }
    }
    if (!provider) return null;
    for (const doc of docs) {
        const p = doc.providers?.[provider];
        const base = p?.models?.[id]?.settings?.baseURL ?? p?.settings?.baseURL;
        if (base !== undefined) return slotsURL(base, false);
    }
    return null;
}

module.exports = { slotsURL, resolve };
