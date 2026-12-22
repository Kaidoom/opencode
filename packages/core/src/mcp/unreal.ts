import type { CallToolResult } from "@modelcontextprotocol/client"
import { isRecord } from "@opencode/util/record"
import { Option, Schema } from "effect"

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const captures = new Set(["CaptureEditorImage", "CaptureViewport", "CaptureAssetImage"])

// UE's ToolsetRegistry serializes screenshots into JSON text. Extract them before text truncation.
export function unrealCapture(
  name: string,
  args: Record<string, unknown> | undefined,
  result: CallToolResult,
): CallToolResult {
  if (name !== "call_tool" || args?.toolset_name !== "EditorToolset.EditorAppToolset") return result
  if (typeof args.tool_name !== "string" || !captures.has(args.tool_name) || result.isError) return result
  const part = result.content[0]
  if (result.content.length !== 1 || part?.type !== "text" || result.structuredContent !== undefined) return result
  const parsed = Option.getOrUndefined(decode(part.text))
  if (!isRecord(parsed) || !isRecord(parsed.returnValue)) return result
  const value = parsed.returnValue
  const image = args.tool_name === "CaptureViewport" ? value.image : value
  if (!isRecord(image) || image.mimeType !== "image/png" || typeof image.data !== "string") return result
  if (!image.data.startsWith("iVBORw0KGgo") || image.data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data))
    return result

  const content: CallToolResult["content"] = [{ type: "image", mimeType: "image/png", data: image.data }]
  if (image !== value) {
    const metadata = { ...value }
    delete metadata.image
    content.push({ type: "text", text: JSON.stringify({ returnValue: metadata }) })
  }
  return { ...result, content }
}
