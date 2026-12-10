import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ARTIFACT_TOOLS } from "./artifactToolDefinitions.js";
import { RULESET_TOOLS } from "./rulesetToolDefinitions.js";
import type { ArtifactMcpConfig } from "./artifactToolBridge.js";
import type { RulesetMcpConfig } from "./rulesetToolBridge.js";
import { githubContributionTools } from "./githubContributionToolDefinitions.js";
import type { GitHubContributionMcpConfig } from "./githubContributionToolBridge.js";

/**
 * Builds Node launch args and dev-only temporary-directory env vars for a
 * host-owned MCP stdio adapter so tsx uses the active writable TMPDIR inside sandboxes.
 */
export function localMcpBridgeLaunch(
  moduleUrl: string,
  scriptStem: string,
): { args: string[]; env: Record<string, string> } {
  const development = moduleUrl.endsWith(".ts");
  const script = fileURLToPath(new URL(`../${scriptStem}.${development ? "ts" : "js"}`, moduleUrl));
  if (!development) return { args: [script], env: {} };
  const args = ["--import", pathToFileURL(createRequire(moduleUrl).resolve("tsx")).href, script];
  const env: Record<string, string> = {};
  for (const key of ["TMPDIR", "TMP", "TEMP"] as const) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return { args, env };
}

function localServerToml(
  config: { command: string; args: string[]; env: Record<string, string> },
  tools: readonly { name: string }[],
  timeoutSec: number,
): string {
  const env = Object.entries(config.env).map(([key, value]) => `${JSON.stringify(key)}=${JSON.stringify(value)}`).join(",");
  const toolConfig = tools.map(({ name }) => `${JSON.stringify(name)}={approval_mode="approve"}`).join(",");
  return `{command=${JSON.stringify(config.command)},args=${JSON.stringify(config.args)},env={${env}},tools={${toolConfig}},startup_timeout_sec=60,tool_timeout_sec=${timeoutSec}}`;
}

export function codexHostMcpOverride(artifacts?: ArtifactMcpConfig, rulesets?: RulesetMcpConfig, github?: GitHubContributionMcpConfig): string {
  if (!artifacts && !rulesets && !github) return "mcp_servers={}";
  const servers: string[] = [];
  if (artifacts) servers.push(`artifact_tools=${localServerToml(artifacts, ARTIFACT_TOOLS, 960)}`);
  if (rulesets) servers.push(`ruleset_tools=${localServerToml(rulesets, RULESET_TOOLS, 120)}`);
  if (github) servers.push(`github_contributions=${localServerToml(github, githubContributionTools(), 120)}`);
  return `mcp_servers={${servers.join(",")}}`;
}

export function codexHostMcpOverrides(artifacts?: ArtifactMcpConfig, rulesets?: RulesetMcpConfig, replaceAll = true, github?: GitHubContributionMcpConfig): string[] {
  if (replaceAll) return [codexHostMcpOverride(artifacts, rulesets, github)];
  const overrides: string[] = [];
  if (artifacts) overrides.push(`mcp_servers.artifact_tools=${localServerToml(artifacts, ARTIFACT_TOOLS, 960)}`);
  if (rulesets) overrides.push(`mcp_servers.ruleset_tools=${localServerToml(rulesets, RULESET_TOOLS, 120)}`);
  if (github) overrides.push(`mcp_servers.github_contributions=${localServerToml(github, githubContributionTools(), 120)}`);
  return overrides;
}
