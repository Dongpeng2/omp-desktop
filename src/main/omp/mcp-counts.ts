import type { McpCounts } from "../../shared/files"
import { DesktopError } from "../ipc"

// BOM을 제거하지 않아 JSON.parse가 거부하도록 한다.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const serverName = /^[a-zA-Z0-9_.:-]+(?: [a-zA-Z0-9_.:-]+)*$/

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function mcpCounts(bytes: Buffer): McpCounts {
  const counts = { stdio: 0, http: 0, sse: 0, invalid: 0, disabled: 0 }
  let config: unknown
  try {
    config = JSON.parse(utf8.decode(bytes))
  } catch {
    throw new DesktopError("invalid")
  }
  if (!record(config)) throw new DesktopError("invalid")
  const servers = config.mcpServers
  if (servers === undefined) return counts
  if (!record(servers)) throw new DesktopError("invalid")
  for (const name in servers) {
    if (!Object.hasOwn(servers, name)) continue
    const server = servers[name]
    if (
      name.length > 100 ||
      !serverName.test(name) ||
      !record(server) ||
      (server.enabled !== undefined && typeof server.enabled !== "boolean")
    ) {
      counts.invalid++
      continue
    }
    const { type = "stdio", command, url, enabled } = server
    if (type === "stdio" && typeof command === "string" && command && !url) {
      counts.stdio++
    } else if ((type === "http" || type === "sse") && typeof url === "string" && url && !command) {
      counts[type]++
    } else {
      counts.invalid++
      continue
    }
    if (enabled === false) counts.disabled++
  }
  return counts
}
