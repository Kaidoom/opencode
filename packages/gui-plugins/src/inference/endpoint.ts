import type { ConfigEntry, ModelRef } from "@opencode/client/promise"
import { Predicate } from "effect"

// Auto-discovery stays on this computer. A private LAN address requires an explicit preference.
export function slotsURL(base: string, explicit = false) {
  if (!URL.canParse(base)) return
  const url = new URL(base)

  if (url.protocol !== "http:" && url.protocol !== "https:") return

  if (url.username || url.password || url.search || url.hash) return
  const host = url.hostname
  const loopback = host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host)

  const privateIP =
    /^(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+$/.test(host) || /^\[f[cd][\da-f]{2}:/.test(host)

  if (!loopback && !(explicit && privateIP)) return
  const path = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")
  url.pathname = path.endsWith("/slots") ? path : path + "/slots"

  return url.href
}

function defaultModel(entries: readonly ConfigEntry[]) {
  const entry = entries.findLast((item) => item.type === "document" && item.info.model !== undefined)
  const model = entry?.type === "document" && entry.info.model

  if (!model) return

  if (!Predicate.isString(model)) return { providerID: model.providerID, id: model.model }
  const [providerID, ...parts] = model.split("/")

  return { providerID, id: parts.join("/") }
}

export function endpoint(
  entries: readonly ConfigEntry[] | undefined,
  selected: ModelRef | undefined,
  override: string,
) {
  if (override.trim()) return slotsURL(override.trim(), true)

  if (!entries) return
  const model = selected ?? defaultModel(entries)

  if (!model) return

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]

    if (entry.type !== "document") continue
    const provider = entry.info.providers?.[model.providerID]
    const base = provider?.models?.[model.id]?.settings?.baseURL ?? provider?.settings?.baseURL

    if (base !== undefined) return Predicate.isString(base) ? slotsURL(base) : undefined
  }
}
