import sheet from "./brand-assets/agent-icons.svg?no-inline";
import { Icon } from "./ui/Icon";

// The symbol IDs follow the ACP registry snapshot used by the installer.
const marks = new Set([
  "agoragentic-acp", "amp-acp", "antigravity-acp", "auggie", "autohand", "bob", "claude-acp",
  "cline", "codebuddy-code", "codex-acp", "cortex-code", "corust-agent", "crow-cli", "cursor",
  "deepagents", "devin", "dimcode", "dirac", "factory-droid", "fast-agent", "gemini",
  "github-copilot-cli", "gitlab-duo", "glm-acp-agent", "goose", "grok-build", "harn", "junie",
  "kilo", "kimchi", "kimi", "kimi-code", "kiro", "minimax-code", "minion-code", "mistral-vibe",
  "muse-code", "nova", "opencode", "pi-acp", "poolside", "qoder", "qwen-code", "sigit",
  "stakpak", "vtcode",
]);

const aliases = new Map([
  ["codex", "codex-acp"],
  ["claude", "claude-acp"],
  ["opencode-v2", "opencode"],
]);

export function AgentIcon({ id, size = 20 }: { id?: string | null; size?: number }) {
  const mark = id && (aliases.get(id) ?? id);
  if (!mark || !marks.has(mark)) return <Icon name="bot" size={size} />;
  return (
    <svg width={size} height={size} fill="currentColor" aria-hidden="true" focusable="false">
      <use href={sheet + "#" + mark} width="100%" height="100%" />
    </svg>
  );
}
