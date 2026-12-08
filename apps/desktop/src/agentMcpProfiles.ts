import { invoke } from "@tauri-apps/api/core";

export type McpProfile =
  | { name: string; transport: "http"; url: string; token_env: string | null }
  | { name: string; transport: "stdio"; command: string; args: string[] };
export type McpClient = "claude" | "codex";
export const listMcpProfiles = () => invoke<McpProfile[]>("agent_mcp_list");
export const saveMcpProfiles = (expected: McpProfile[], profiles: McpProfile[]) => invoke<void>("agent_mcp_save", { expected, profiles });

export function mcpConfiguration(profile: McpProfile, client: McpClient) {
  const quoted = (value: string) => JSON.stringify(value);
  if (client === "codex") {
    const lines = ["[mcp_servers." + quoted(profile.name) + "]"];
    if (profile.transport === "stdio") lines.push("command = " + quoted(profile.command), "args = [" + profile.args.map(quoted).join(", ") + "]");
    else {
      lines.push("url = " + quoted(profile.url));
      if (profile.token_env) lines.push("bearer_token_env_var = " + quoted(profile.token_env));
    }
    return lines.join("\n");
  }
  const spec = profile.transport === "http"
    ? { type: "http", url: profile.url, ...(profile.token_env && { headers: { Authorization: "Bearer ${" + profile.token_env + "}" } }) }
    : { type: "stdio", command: profile.command, args: profile.args };
  return JSON.stringify({ mcpServers: { [profile.name]: spec } }, null, 2);
}