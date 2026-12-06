import { CopilotProvider } from "./copilot.js";
import { CodexProvider } from "./codex.js";
import { OpenCodeProvider } from "./opencode.js";
import { ClaudeProvider } from "./claude.js";
import { AntigravityProvider } from "./antigravity.js";
import { normalizeProviderName, PROVIDERS } from "./types.js";
/** Resolves the active provider name from the PROVIDER env var, defaulting to Codex. */
export function configuredProviderName() {
    return normalizeProviderName(process.env.PROVIDER);
}
export function isValidProviderName(name) {
    return PROVIDERS.includes(name.toLowerCase());
}
export function createProvider(name, store) {
    const provider = (name ?? configuredProviderName()).toLowerCase();
    switch (provider) {
        case "copilot":
            return new CopilotProvider(store);
        case "codex":
            return new CodexProvider(undefined, store);
        case "opencode":
            return new OpenCodeProvider(store);
        case "claude":
            return new ClaudeProvider(store);
        case "antigravity":
            return new AntigravityProvider(store);
        default:
            throw new Error(`Unknown PROVIDER "${provider}". Choose one of: ${PROVIDERS.join(", ")}.`);
    }
}
