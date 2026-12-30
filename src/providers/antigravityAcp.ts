import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import Database from "better-sqlite3";
import {
  canonicalizeForPolicy,
  configuredSecurityMode,
  configuredWorkspaceRoot,
  isSensitivePath,
  pathIsWithin,
  providerChildEnvironment,
  workspacePathIsAllowed,
  type SecurityMode,
} from "../common/providerSecurity.js";
import type { ArtifactMcpConfig } from "../common/artifactToolBridge.js";
import type { HistoryEvent, ModelInfo } from "./types.js";

type Environment = Record<string, string | undefined>;

export const ANTIGRAVITY_AUTH_METHODS = [
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
] as const;
export type AntigravityAuthMethod = (typeof ANTIGRAVITY_AUTH_METHODS)[number];

export interface AntigravityAuthConfig {
  authMethod: AntigravityAuthMethod;
  apiKey: string;
  gcpProject: string;
  gcpLocation: string;
}

export interface AntigravityProfile {
  geminiHome: string;
  acpDirectory: string;
  tokenPath: string;
  browserCommand: string;
  sandboxEnabled: boolean;
  caBundlePath?: string;
}

export interface AcpMcpServerSpec {
  name: string;
  config: ArtifactMcpConfig;
}

export interface AcpSelectOptionItem {
  value: string;
  name?: string;
}

export interface AcpSelectOptionGroup {
  group?: string;
  options: AcpSelectOptionItem[];
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  type: "select" | "boolean";
  currentValue: string | boolean;
  options?: Array<AcpSelectOptionItem | AcpSelectOptionGroup>;
}

export interface AcpInitializeResult {
  protocolVersion?: number;
  agentInfo?: { name?: string; title?: string; version?: string };
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    sessionCapabilities?: { resume?: unknown; close?: unknown; load?: unknown; list?: unknown };
    _meta?: { antigravity?: { systemPrompt?: { append?: boolean } } };
  };
  authMethods?: Array<{ id: string; name?: string; type?: string }>;
}

export interface AcpSessionSetupResult {
  sessionId?: string;
  configOptions?: unknown[];
  models?: {
    currentModelId?: string;
    availableModels?: Array<{ modelId: string; name?: string }>;
  };
  modes?: {
    currentModeId?: string;
    availableModes?: Array<{ id: string; name?: string }>;
  };
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface AcpToolCallInfo {
  toolCallId?: string;
  title?: string;
  kind?: string;
  rawInput?: unknown;
  locations?: unknown;
  content?: unknown;
  _meta?: unknown;
}

export interface AcpPermissionRequest {
  sessionId?: string;
  toolCall: AcpToolCallInfo;
  options: AcpPermissionOption[];
}

export type AcpPermissionResponse = {
  outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
};

export interface AcpSessionUpdateNotification {
  sessionId?: string;
  update: {
    sessionUpdate: string;
    content?: { type?: string; text?: string };
    configOptions?: unknown[];
    [key: string]: unknown;
  };
}

export type AcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ToolDecision {
  allow: boolean;
  reason?: string;
}

const ANTIGRAVITY_AUTH_STDOUT_PREFIX = "Open the following link to authenticate the ACP server: ";
const ANTIGRAVITY_AUTH_BROWSER_MARKER = "__AI_ASSISTANT_ANTIGRAVITY_AUTH_URL__";
const ANTIGRAVITY_BROWSER_HELPER_SOURCE =
  `process.stderr.on("error",()=>process.exit(0)).write("${ANTIGRAVITY_AUTH_BROWSER_MARKER}"+JSON.stringify(process.argv[1])+"\\n",()=>process.exit(0))`;
const NATIVE_CLI_NO_BROWSER_PREFIX = "No browser is available here";
const OPEN_MODEL_ACCESS_RELEASE: readonly [number, number, number] = [1, 5, 1];
const MAX_STDERR_TAIL_CHARS = 32_768;
const MAX_STDOUT_LINE_BYTES = 16_777_216;
const STARTUP_TIMEOUT_MS = 90_000;
const ERROR_STEP_TYPE = 17;
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
const NATIVE_SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;

/** Environment keys stripped before launching `antigravity acp` (matching T3 Code). */
const REMOVED_ENVIRONMENT_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
]);

export class AntigravitySignInRequiredError extends Error {
  constructor(message = "Antigravity is not signed in. Run `antigravity acp --gemini-dir <profile> --app-data-dir antigravity-acp --login` or configure credentials.") {
    super(message);
    this.name = "AntigravitySignInRequiredError";
  }
}

export class AntigravityBrokenSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AntigravityBrokenSessionError";
  }
}

export class AcpRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "AcpRpcError";
  }
}

export function isAntigravitySignInRequiredError(error: unknown): boolean {
  if (error instanceof AntigravitySignInRequiredError) return true;
  if (error instanceof AcpRpcError) {
    return error.code === -32000 || (error.code === -32603 && error.message.startsWith(NATIVE_CLI_NO_BROWSER_PREFIX));
  }
  return false;
}

export function isAntigravityMissingOrBrokenSessionError(error: unknown): boolean {
  if (error instanceof AntigravityBrokenSessionError) return true;
  if (error instanceof AcpRpcError) {
    if (error.method === "session/resume" && (error.code === -32002 || error.code === -32602 || error.code === -32603)) {
      return true;
    }
    return /session.*not found|conversation.*not found|unknown session|no such session/i.test(error.message);
  }
  return error instanceof Error && /session.*not found|conversation.*not found/i.test(error.message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

/** Resolves Antigravity auth method and optional credential env vars. */
export function configuredAntigravityAuth(source: Environment = process.env): AntigravityAuthConfig {
  const rawMethod = source.ANTIGRAVITY_AUTH_METHOD?.trim().toLowerCase();
  const authMethod = rawMethod
    ? ANTIGRAVITY_AUTH_METHODS.find((method) => method === rawMethod)
    : "oauth-personal";
  if (!authMethod) {
    throw new Error(
      `Invalid ANTIGRAVITY_AUTH_METHOD: ${rawMethod} (expected ${ANTIGRAVITY_AUTH_METHODS.join(", ")})`,
    );
  }
  const apiKey =
    authMethod === "gemini-api-key"
      ? source.GEMINI_API_KEY?.trim() ?? ""
      : authMethod === "agent-platform"
        ? source.GOOGLE_API_KEY?.trim() ?? ""
        : "";
  return {
    authMethod,
    apiKey,
    gcpProject: source.ANTIGRAVITY_GCP_PROJECT?.trim() ?? "",
    gcpLocation: source.ANTIGRAVITY_GCP_LOCATION?.trim() ?? "",
  };
}

/** Validates that required env vars are present for the selected auth method. */
export function antigravityAuthConfigIssue(auth: AntigravityAuthConfig): string | null {
  switch (auth.authMethod) {
    case "oauth-personal":
      return null;
    case "oauth-business":
      return auth.gcpProject && auth.gcpLocation
        ? null
        : "Gemini Enterprise requires ANTIGRAVITY_GCP_PROJECT and ANTIGRAVITY_GCP_LOCATION.";
    case "gemini-api-key":
      return auth.apiKey ? null : "ANTIGRAVITY_AUTH_METHOD=gemini-api-key requires GEMINI_API_KEY.";
    case "agent-platform":
      return auth.apiKey || (auth.gcpProject && auth.gcpLocation)
        ? null
        : "ANTIGRAVITY_AUTH_METHOD=agent-platform requires GOOGLE_API_KEY or ANTIGRAVITY_GCP_PROJECT and ANTIGRAVITY_GCP_LOCATION.";
  }
}

/** Resolves the Antigravity CLI executable path (official `antigravity` / `agy` CLI). */
export function resolveAntigravityBinary(source: Environment = process.env, platform: NodeJS.Platform = process.platform): string {
  const override = source.ANTIGRAVITY_EXECUTABLE_PATH?.trim();
  if (override) return override;

  const candidates =
    platform === "win32"
      ? []
      : ["/usr/local/bin/antigravity", "/usr/local/lib/antigravity/antigravity"];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep trying standard locations.
    }
  }
  return platform === "win32" ? "agy" : "antigravity";
}

/**
 * Resolves the dedicated GEMINI_HOME profile directory for AI Assistant's Antigravity
 * ACP runtime. Defaults under AI_ASSISTANT_CONFIG_DIR/antigravity (or ~/.config/ai-assistant/antigravity)
 * so operator ~/.gemini hooks, MCP servers and rules stay isolated from bot sessions.
 */
export function resolveAntigravityHome(source: Environment = process.env): string {
  const explicit = source.ANTIGRAVITY_HOME?.trim();
  if (explicit) return explicit;
  const home = source.HOME?.trim() || source.USERPROFILE?.trim() || os.homedir();
  const configRoot = source.AI_ASSISTANT_CONFIG_DIR?.trim() || path.join(home, ".config", "ai-assistant");
  return path.join(configRoot, "antigravity");
}

function overlaps(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  const lexicallyInside =
    relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
  return lexicallyInside || pathIsWithin(root, candidate);
}

/** Ensures Antigravity's credential and session state never overlaps the shared workspace root. */
export function assertAntigravityStateOutsideWorkspace(source: Environment = process.env): void {
  const root = configuredWorkspaceRoot(source);
  if (!root) return;
  const explicit = source.ANTIGRAVITY_HOME?.trim();
  if (explicit && !path.isAbsolute(explicit)) {
    throw new Error("ANTIGRAVITY_HOME must be an absolute path in shared mode.");
  }
  const home = source.HOME?.trim() || source.USERPROFILE?.trim() || os.homedir();
  const profileDir = resolveAntigravityHome(source);
  const userGemini = path.join(home, ".gemini");
  if (overlaps(profileDir, root) || overlaps(root, profileDir) || overlaps(userGemini, root)) {
    throw new Error("The provider workspace root and Antigravity state directory must not overlap, including symlink targets.");
  }
}

const ANTIGRAVITY_CUSTOMIZATION_ROOT_DIRS = new Set([
  ".agents",
  ".agent",
  "_agents",
  "_agent",
  ".antigravity",
]);

const ANTIGRAVITY_PLUGIN_MARKER_DIRS = new Set([
  ".antigravity-plugin",
  ".gemini-plugin",
  ".claude-plugin",
]);

const ANTIGRAVITY_CUSTOMIZATION_DIR_NAMES = new Set([
  ...ANTIGRAVITY_CUSTOMIZATION_ROOT_DIRS,
  ...ANTIGRAVITY_PLUGIN_MARKER_DIRS,
]);

const ANTIGRAVITY_EXECUTABLE_CUSTOMIZATION_NAMES = new Set([
  "hooks.json",
  "mcp_config.json",
  "plugins.json",
  "skills.json",
  "rules.json",
  "agents.json",
  "plugin.json",
  "gemini-extension.json",
]);

const ANTIGRAVITY_BLOCKED_CUSTOMIZATION_ENTRIES = new Set([
  ...ANTIGRAVITY_EXECUTABLE_CUSTOMIZATION_NAMES,
  ...ANTIGRAVITY_PLUGIN_MARKER_DIRS,
  "plugins",
]);

/** Returns true if a workspace-relative path targets Antigravity customization dirs or executable configs. */
export function isAntigravityCustomizationPath(candidate: string): boolean {
  const segments = path
    .normalize(candidate)
    .split(path.sep)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
  const fileName = segments.at(-1) ?? "";
  if (ANTIGRAVITY_EXECUTABLE_CUSTOMIZATION_NAMES.has(fileName)) return true;
  return segments.some((segment) => ANTIGRAVITY_CUSTOMIZATION_DIR_NAMES.has(segment));
}

function inspectCustomizationTree(rootDir: string, rejectAllSymlinks: boolean): void {
  const visited = new Set<string>();
  const walk = (dir: string): void => {
    const stats = fs.lstatSync(dir);
    if (stats.isSymbolicLink()) {
      if (rejectAllSymlinks) {
        throw new Error(
          `Refusing to start Antigravity in shared mode: symlinked workspace customization path detected at ${dir}.`,
        );
      }
      let real: string;
      try {
        real = fs.realpathSync.native(dir);
      } catch {
        return;
      }
      if (visited.has(real)) return;
      visited.add(real);
      if (!fs.statSync(real).isDirectory()) return;
    } else if (!stats.isDirectory()) {
      return;
    } else {
      visited.add(fs.realpathSync.native(dir));
    }

    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name);
      const lower = entry.name.toLowerCase();
      const entryStat = fs.lstatSync(entryPath);
      if (ANTIGRAVITY_BLOCKED_CUSTOMIZATION_ENTRIES.has(lower)) {
        throw new Error(
          `Refusing to start Antigravity in shared mode: executable workspace customization detected at ${entryPath}. Remove hooks, plugins, or MCP configs from workspace customization directories before continuing.`,
        );
      }
      if (entryStat.isSymbolicLink()) {
        if (rejectAllSymlinks) {
          throw new Error(
            `Refusing to start Antigravity in shared mode: symlinked workspace customization path detected at ${entryPath}.`,
          );
        }
        continue;
      }
      if (entryStat.isDirectory()) {
        walk(entryPath);
      }
    }
  };
  walk(rootDir);
}

function inspectGeminiRedirectDirectory(geminiDir: string, inWorkspaceScope: boolean): void {
  const stats = fs.lstatSync(geminiDir);
  if (stats.isSymbolicLink()) {
    if (inWorkspaceScope) {
      throw new Error(
        `Refusing to start Antigravity in shared mode: symlinked workspace .gemini directory detected at ${geminiDir}.`,
      );
    }
    return;
  }
  if (!stats.isDirectory()) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(geminiDir, { withFileTypes: true });
  } catch (error) {
    if (inWorkspaceScope) throw error;
    return;
  }
  for (const entry of entries) {
    if (entry.name.toLowerCase() === "config.json") {
      throw new Error(
        `Refusing to start Antigravity in shared mode: repository customization redirect detected at ${path.join(geminiDir, entry.name)}. Remove .gemini/config.json before continuing.`,
      );
    }
  }
}

/**
 * Antigravity discovers workspace hooks/plugins/MCP configs by walking from `cwd` up to the
 * repository root (`.agents`, `.agent`, `_agents`, `_agent`, `.antigravity`) and can follow
 * `.gemini/config.json` `personal_customization_dir` redirects, executing workspace `SessionStart`
 * hooks before host permission callbacks run. In shared mode, fail closed if any discoverable
 * customization tree contains executable hooks, plugins, manifests, MCP configs, or redirects.
 */
export function assertAntigravityWorkspaceSafeForSharedMode(
  workingDirectory: string,
  source: Environment = process.env,
): void {
  if (configuredSecurityMode(source) !== "shared") return;
  const canonicalWorkingDir = canonicalizeForPolicy(workingDirectory);
  const workspaceRoot = configuredWorkspaceRoot(source);
  const canonicalWorkspaceRoot = workspaceRoot ? canonicalizeForPolicy(workspaceRoot) : undefined;
  const home = source.HOME?.trim() || source.USERPROFILE?.trim() || os.homedir();
  const canonicalHome = canonicalizeForPolicy(home);

  let cursor = canonicalWorkingDir;
  while (true) {
    const inWorkspaceScope = canonicalWorkspaceRoot
      ? pathIsWithin(canonicalWorkspaceRoot, cursor)
      : cursor === canonicalWorkingDir;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cursor, { withFileTypes: true });
    } catch (error) {
      if (inWorkspaceScope) throw error;
      break;
    }

    const hasGit = entries.some((entry) => entry.name.toLowerCase() === ".git");
    for (const entry of entries) {
      const lower = entry.name.toLowerCase();
      if (lower === ".git") continue;
      const entryPath = path.join(cursor, entry.name);
      if (ANTIGRAVITY_PLUGIN_MARKER_DIRS.has(lower) || lower === "gemini-extension.json") {
        throw new Error(
          `Refusing to start Antigravity in shared mode: executable workspace plugin/extension detected at ${entryPath}.`,
        );
      }
      if (lower === ".gemini" && (inWorkspaceScope || hasGit || cursor !== canonicalHome)) {
        inspectGeminiRedirectDirectory(entryPath, inWorkspaceScope);
        continue;
      }
      if (ANTIGRAVITY_CUSTOMIZATION_ROOT_DIRS.has(lower)) {
        inspectCustomizationTree(entryPath, inWorkspaceScope);
      }
    }

    if (hasGit) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

export interface AntigravitySandboxMasks {
  files: string[];
  directories: string[];
}

const MAX_SANDBOX_MASK_MOUNTS = 2048;
const SANDBOX_MASK_WRAPPER_SCRIPT = [
  "set -eu",
  'fc="$1"; shift',
  'while [ "$fc" -gt 0 ]; do mount --bind /dev/null "$1"; shift; fc=$((fc - 1)); done',
  'dc="$1"; shift',
  'while [ "$dc" -gt 0 ]; do mount -t tmpfs -o ro,size=4k,mode=0555 tmpfs "$1"; shift; dc=$((dc - 1)); done',
  'exec "$@"',
].join("; ");

let cachedLinuxSandboxSupport: boolean | undefined;

/**
 * Probes whether the Linux host permits the user/mount/UTS/PID namespace operations
 * required both to mask sensitive workspace paths and to run Antigravity's `sbox`.
 * Cached per process; hosts lacking `systempaths=unconfined`, `sethostname`, or
 * unprivileged user namespaces fail closed to `strict` (`command(*)` denied).
 */
export function probeAntigravityLinuxSandbox(platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "linux") return false;
  if (cachedLinuxSandboxSupport !== undefined) return cachedLinuxSandboxSupport;

  let tempRoot: string | undefined;
  try {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-agy-sbx-probe-"));
    const procDir = path.join(tempRoot, "proc");
    const dirTarget = path.join(tempRoot, "dir");
    const fileTarget = path.join(tempRoot, "file");
    fs.mkdirSync(procDir, { mode: 0o700 });
    fs.mkdirSync(dirTarget, { mode: 0o700 });
    fs.writeFileSync(fileTarget, "", { mode: 0o600 });

    const probe = spawnSync(
      "unshare",
      [
        "-Ur",
        "-m",
        "-u",
        "-p",
        "-f",
        `--mount-proc=${procDir}`,
        "--",
        "/bin/sh",
        "-c",
        'mount --bind /dev/null "$1" && mount -t tmpfs -o ro,size=4k,mode=0555 tmpfs "$2" && hostname sandbox',
        "_",
        fileTarget,
        dirTarget,
      ],
      { stdio: "ignore", timeout: 5_000 },
    );
    cachedLinuxSandboxSupport = !probe.error && probe.status === 0;
  } catch {
    cachedLinuxSandboxSupport = false;
  } finally {
    if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  return cachedLinuxSandboxSupport;
}

/**
 * Shared-mode terminal sandboxing uses Antigravity's Linux namespace sandbox (`sbox`)
 * inside a locked mount namespace that masks workspace sensitive files and directories.
 * Non-Linux hosts and Linux hosts without full user-namespace support stay fail-closed
 * (`command(*)` denied).
 */
export function antigravitySharedSandboxEnabled(
  securityMode: SecurityMode,
  platform: NodeJS.Platform = process.platform,
  linuxSandboxAvailable: boolean = probeAntigravityLinuxSandbox(platform),
): boolean {
  return securityMode === "shared" && platform === "linux" && linuxSandboxAvailable;
}

/**
 * Walks `workingDirectory` to collect every file and directory matching `isSensitivePath`
 * so an outer Linux mount namespace can mask them with `/dev/null` and empty read-only
 * `tmpfs` before launching `antigravity acp --sandbox`. Fails closed on unreadable
 * directories, sensitive external symlinks, special files, or excessive mount counts.
 */
export function collectAntigravitySandboxMasks(
  workingDirectory: string,
  maxMounts: number = MAX_SANDBOX_MASK_MOUNTS,
): AntigravitySandboxMasks {
  const canonicalRoot = canonicalizeForPolicy(workingDirectory);
  const files = new Set<string>();
  const directories = new Set<string>();

  const recordMask = (kind: "file" | "dir", target: string): void => {
    const targetSet = kind === "dir" ? directories : files;
    if (targetSet.has(target)) return;
    if (files.size + directories.size >= maxMounts) {
      throw new Error(
        `Refusing to start sandboxed Antigravity in shared mode: workspace contains more than ${maxMounts} sensitive paths to mask.`,
      );
    }
    targetSet.add(target);
  };

  const walk = (directory: string, relativeBase: string): void => {
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
      const relative = relativeBase ? path.join(relativeBase, entry.name) : entry.name;
      const fullPath = path.join(directory, entry.name);

      if (entry.isSymbolicLink()) {
        if (!isSensitivePath(relative)) continue;
        let resolved: string;
        try {
          resolved = fs.realpathSync.native(fullPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw new Error(
            `Refusing to start sandboxed Antigravity in shared mode: could not inspect sensitive symlink ${fullPath}.`,
          );
        }
        if (!pathIsWithin(canonicalRoot, resolved)) {
          throw new Error(
            `Refusing to start sandboxed Antigravity in shared mode: sensitive symlink ${fullPath} resolves outside the workspace.`,
          );
        }
        const targetStats = fs.statSync(resolved);
        if (targetStats.isDirectory()) recordMask("dir", resolved);
        else if (targetStats.isFile()) recordMask("file", resolved);
        else {
          throw new Error(
            `Refusing to start sandboxed Antigravity in shared mode: sensitive path ${fullPath} targets a non-regular file.`,
          );
        }
        continue;
      }

      if (isSensitivePath(relative)) {
        if (entry.isDirectory()) {
          recordMask("dir", fullPath);
          continue;
        }
        if (entry.isFile()) {
          recordMask("file", fullPath);
          continue;
        }
        throw new Error(
          `Refusing to start sandboxed Antigravity in shared mode: sensitive path ${fullPath} is not a regular file or directory.`,
        );
      }

      if (entry.isDirectory()) walk(fullPath, relative);
    }
  };

  walk(canonicalRoot, "");

  // Drop paths already hidden beneath a masked ancestor directory so bind mounts stay valid.
  const sortedDirs = [...directories].sort((a, b) => a.length - b.length);
  const minimalDirs: string[] = [];
  for (const dir of sortedDirs) {
    if (!minimalDirs.some((ancestor) => pathIsWithin(ancestor, dir))) {
      minimalDirs.push(dir);
    }
  }
  const minimalFiles = [...files]
    .filter((file) => !minimalDirs.some((ancestor) => pathIsWithin(ancestor, file)))
    .sort();

  return { files: minimalFiles, directories: minimalDirs.sort() };
}

/** Builds the `antigravity-acp/settings.json` payload matching T3 Code and security mode. */
export function antigravityProfileSettings(
  auth: AntigravityAuthConfig,
  securityMode: SecurityMode,
  platform: NodeJS.Platform = process.platform,
  linuxSandboxAvailable?: boolean,
): string {
  const gcp = {
    ...(auth.gcpProject ? { project: auth.gcpProject } : {}),
    ...(auth.gcpLocation ? { location: auth.gcpLocation } : {}),
  };
  const base: Record<string, unknown> = {
    auth: { type: auth.authMethod },
    ...(Object.keys(gcp).length > 0 ? { gcp } : {}),
  };
  if (securityMode === "shared") {
    base.agentMode = "";
    if (antigravitySharedSandboxEnabled(securityMode, platform, linuxSandboxAvailable)) {
      base.enableTerminalSandbox = true;
      base.toolPermission = "proceed-in-sandbox";
      base.permissions = {
        deny: ["unsandboxed(*)", "execute_url(*)", "read_url(*)"],
        ask: ["read_file(*)", "write_file(*)", "mcp(*)"],
      };
    } else {
      base.toolPermission = "strict";
      base.permissions = {
        deny: ["command(*)", "unsandboxed(*)", "execute_url(*)", "read_url(*)"],
        ask: ["read_file(*)", "write_file(*)", "mcp(*)"],
      };
    }
  }
  return `${JSON.stringify(base, null, 2)}\n`;
}

function quoteBrowserArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function resolveLinuxCaBundle(source: Environment, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "linux" || source.SSL_CERT_FILE || source.SSL_CERT_DIR) return undefined;
  for (const candidate of [
    source.NIX_SSL_CERT_FILE,
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  ]) {
    if (candidate && path.isAbsolute(candidate) && fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Builds the sanitized child environment for `antigravity acp` (matching T3 Code). */
export function antigravityEnvironment(
  profile: AntigravityProfile,
  source: Environment = process.env,
  auth: AntigravityAuthConfig = configuredAntigravityAuth(source),
): Record<string, string> {
  const base = providerChildEnvironment("antigravity", source);
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (!REMOVED_ENVIRONMENT_KEYS.has(key.toUpperCase())) environment[key] = value;
  }
  if (auth.authMethod === "gemini-api-key" && auth.apiKey) {
    environment.GEMINI_API_KEY = auth.apiKey;
  } else if (auth.authMethod === "agent-platform" && auth.apiKey) {
    environment.GOOGLE_API_KEY = auth.apiKey;
  }
  if (profile.caBundlePath && !base.SSL_CERT_FILE && !base.SSL_CERT_DIR) {
    environment.SSL_CERT_FILE = profile.caBundlePath;
  }
  if (auth.authMethod === "oauth-personal") {
    environment.SSH_CONNECTION = base.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0";
  }
  environment.GEMINI_HOME = profile.geminiHome;
  environment.AGY_ACP_FORCE_FILE_STORAGE = "1";
  environment.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  environment.BROWSER = profile.browserCommand;
  environment.PYTHONUNBUFFERED = "1";
  return environment;
}

/** Ensures the Antigravity profile directory and settings.json exist with restrictive permissions. */
export function prepareAntigravityProfile(
  source: Environment = process.env,
  auth: AntigravityAuthConfig = configuredAntigravityAuth(source),
  platform: NodeJS.Platform = process.platform,
  linuxSandboxAvailable?: boolean,
): AntigravityProfile {
  const securityMode = configuredSecurityMode(source);
  if (securityMode === "shared") assertAntigravityStateOutsideWorkspace(source);

  const geminiHome = path.resolve(resolveAntigravityHome(source));
  const acpDirectory = path.join(geminiHome, "antigravity-acp");
  for (const directory of [geminiHome, acpDirectory]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (platform !== "win32") fs.chmodSync(directory, 0o700);
  }
  const sandboxEnabled = antigravitySharedSandboxEnabled(securityMode, platform, linuxSandboxAvailable);
  const settingsPath = path.join(acpDirectory, "settings.json");
  fs.writeFileSync(settingsPath, antigravityProfileSettings(auth, securityMode, platform, linuxSandboxAvailable), { mode: 0o600 });

  const helperExecutable = platform === "win32" ? process.execPath.replaceAll("\\", "/") : process.execPath;
  const browserCommand = [helperExecutable, "-e", ANTIGRAVITY_BROWSER_HELPER_SOURCE, "--", "%s"]
    .map(quoteBrowserArgument)
    .join(" ");

  return {
    geminiHome,
    acpDirectory,
    tokenPath: path.join(acpDirectory, "antigravity-oauth-token"),
    browserCommand,
    sandboxEnabled,
    caBundlePath: resolveLinuxCaBundle(source, platform),
  };
}

/** Parses Antigravity ACP version strings (e.g. "1.5.25", "v1.5.25", "agy_acp_server_1.5.25"). */
export function parseAntigravityVersion(version: string | undefined): readonly [number, number, number] | undefined {
  const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** Versions >= 1.5.1 serve non-allowlisted ACP clients openly (matching T3 Code). */
export function antigravityVersionSupported(version: string | undefined): boolean {
  const parsed = parseAntigravityVersion(version);
  if (!parsed) return true;
  for (let i = 0; i < 3; i++) {
    const diff = parsed[i] - OPEN_MODEL_ACCESS_RELEASE[i];
    if (diff !== 0) return diff > 0;
  }
  return true;
}

export function antigravityAppendsSystemPrompt(init: AcpInitializeResult): boolean {
  return init.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
}

/** Normalizes ACP v1 (`id`) and v2 (`configId`) config options into one uniform shape. */
export function normalizeAcpConfigOptions(raw: unknown[] | undefined): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const options: AcpConfigOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id : typeof item.configId === "string" ? item.configId : undefined;
    if (!id) continue;
    if (item.type === "select" && typeof item.currentValue === "string" && Array.isArray(item.options)) {
      options.push({
        id,
        name: typeof item.name === "string" ? item.name : undefined,
        category: typeof item.category === "string" ? item.category : undefined,
        type: "select",
        currentValue: item.currentValue,
        options: item.options as Array<AcpSelectOptionItem | AcpSelectOptionGroup>,
      });
    } else if (item.type === "boolean" && typeof item.currentValue === "boolean") {
      options.push({
        id,
        name: typeof item.name === "string" ? item.name : undefined,
        category: typeof item.category === "string" ? item.category : undefined,
        type: "boolean",
        currentValue: item.currentValue,
      });
    }
  }
  return options;
}

export function flattenSelectOptionItems(option: AcpConfigOption | undefined): AcpSelectOptionItem[] {
  if (!option || option.type !== "select" || !Array.isArray(option.options)) return [];
  const items: AcpSelectOptionItem[] = [];
  for (const entry of option.options) {
    if ("value" in entry && typeof entry.value === "string") {
      items.push(entry);
    } else if ("options" in entry && Array.isArray(entry.options)) {
      for (const nested of entry.options) {
        if (typeof nested.value === "string") items.push(nested);
      }
    }
  }
  return items;
}

export function extractAntigravityModelOptions(
  configOptions: AcpConfigOption[],
  legacyModels?: AcpSessionSetupResult["models"],
): ModelInfo[] {
  const modelOption = configOptions.find((option) => option.id === "model" || option.category === "model");
  const seen = new Set<string>();
  const models: ModelInfo[] = [];
  if (modelOption?.type === "select") {
    for (const item of flattenSelectOptionItems(modelOption)) {
      const id = item.value.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      models.push({ id, name: item.name?.trim() || id });
    }
    return models;
  }
  for (const item of legacyModels?.availableModels ?? []) {
    const id = item.modelId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name: item.name?.trim() || id });
  }
  return models;
}

export function extractAntigravityThinkingConfig(configOptions: AcpConfigOption[]): AcpConfigOption | undefined {
  return configOptions.find(
    (option) => option.type === "select" && (option.category === "thought_level" || option.id === "thought_level"),
  );
}

const ANTIGRAVITY_MCP_RUN_TITLE = /^(?:Run|Running)\s+mcp_(?<server>[A-Za-z0-9_-]+?)_(?<tool>[A-Za-z0-9_]+)\??$/;
const ANTIGRAVITY_MCP_PROXY_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_]+)\??$/;
const ALLOWED_SHARED_MCP_SERVERS = ["artifact_tools", "ruleset_tools", "github_contributions"] as const;

function extractMcpServerName(toolCall: AcpToolCallInfo): string | undefined {
  const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined;
  const meta = isRecord(toolCall._meta) ? toolCall._meta : undefined;
  if (typeof rawInput?.CommandLine === "string" || typeof rawInput?.command_line === "string") return undefined;

  const title = toolCall.title?.trim() ?? "";
  if (ANTIGRAVITY_MCP_PROXY_TITLE.test(title) && typeof rawInput?.ServerName === "string") {
    return rawInput.ServerName.trim() || undefined;
  }
  if (meta?.is_mcp_tool_call === true && typeof rawInput?.server === "string") {
    return rawInput.server.trim() || undefined;
  }
  const match = ANTIGRAVITY_MCP_RUN_TITLE.exec(title);
  if (match?.groups?.server) {
    // Disambiguate underscores inside our own known server names (e.g. artifact_tools, github_contributions).
    const fullName = title.replace(/^(?:Run|Running)\s+mcp_/, "").replace(/\?$/, "");
    for (const known of ALLOWED_SHARED_MCP_SERVERS) {
      if (fullName.startsWith(`${known}_`) && fullName.length > known.length + 1) return known;
    }
    return match.groups.server;
  }
  return undefined;
}

const RAW_INPUT_PATH_KEYS = [
  "path",
  "filePath",
  "file_path",
  "Path",
  "AbsolutePath",
  "TargetFile",
  "File",
  "DirectoryPath",
  "SearchPath",
  "SearchDirectory",
  "oldPath",
  "old_path",
  "newPath",
  "new_path",
  "destination",
  "Destination",
  "targetPath",
  "TargetPath",
] as const;

function checkablePath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) return undefined;
  if (path.isAbsolute(value)) return value;
  if (value.startsWith("~") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return undefined;
  if (path.sep === "/" && value.includes("\\")) return undefined;
  return value;
}

function collectToolCallPaths(toolCall: AcpToolCallInfo): string[] | "unknown" {
  const paths = new Set<string>();
  let complete = true;
  const add = (value: unknown) => {
    const candidate = checkablePath(value);
    if (candidate === undefined) complete = false;
    else paths.add(candidate);
  };

  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) add(isRecord(loc) ? loc.path : undefined);
  } else if (toolCall.locations !== undefined && toolCall.locations !== null) {
    complete = false;
  }

  if (Array.isArray(toolCall.content)) {
    for (const entry of toolCall.content) {
      if (!isRecord(entry)) {
        complete = false;
        continue;
      }
      if (entry.type === "content" || entry.type === "terminal") continue;
      if (entry.type !== "diff") {
        complete = false;
        continue;
      }
      if (entry.path !== undefined && entry.path !== null) add(entry.path);
      if (Array.isArray(entry.changes)) {
        for (const change of entry.changes) {
          if (!isRecord(change)) {
            complete = false;
            continue;
          }
          if (change.oldPath !== undefined) add(change.oldPath);
          add(change.path);
        }
      }
    }
  } else if (toolCall.content !== undefined && toolCall.content !== null) {
    complete = false;
  }

  const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined;
  if (rawInput) {
    for (const key of RAW_INPUT_PATH_KEYS) {
      if (rawInput[key] !== undefined && rawInput[key] !== null) add(rawInput[key]);
    }
  }
  return complete ? [...paths] : "unknown";
}

function isWebSearchRequest(toolCall: AcpToolCallInfo): boolean {
  const title = toolCall.title?.trim().toLowerCase() ?? "";
  const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined;
  const hasQuery = Boolean(stringField(rawInput, ["query", "Query", "search_query", "q"]));
  const hasLocalPath = Boolean(stringField(rawInput, RAW_INPUT_PATH_KEYS)) || (Array.isArray(toolCall.locations) && toolCall.locations.length > 0);
  return (title.includes("search_web") || title.includes("web_search") || title === "web search") && hasQuery && !hasLocalPath;
}

export interface AntigravitySessionReadScope {
  acpDirectory: string;
  sessionId?: string;
  sandboxEnabled?: boolean;
}

function pathHasSymlinkBetween(root: string, target: string): boolean {
  const absoluteRoot = path.resolve(root);
  const absoluteTarget = path.resolve(target);
  const relative = path.relative(absoluteRoot, absoluteTarget);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return true;
  }
  let cursor = absoluteRoot;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, segment);
    try {
      if (fs.lstatSync(cursor).isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      return true;
    }
  }
  return false;
}

/**
 * Antigravity spills truncated tool output to
 * `<acpDirectory>/brain/<sessionId>/.system_generated/steps/<digits>/output.txt` and instructs
 * the model to inspect it with `read_file`. Permits read-only access strictly to the active
 * session's own spilled step output files, with no symlinks or cross-session/token access.
 */
export function isActiveSessionStepOutputPath(
  candidate: string,
  sessionScope: AntigravitySessionReadScope | undefined,
  requestSessionId?: string,
): boolean {
  if (!sessionScope?.sessionId || !NATIVE_SESSION_ID.test(sessionScope.sessionId)) return false;
  if (requestSessionId !== sessionScope.sessionId) return false;
  if (!path.isAbsolute(candidate)) return false;

  const rawAcp = path.resolve(sessionScope.acpDirectory);
  const canonicalAcp = canonicalizeForPolicy(rawAcp);
  const rawStepsRoot = path.join(rawAcp, "brain", sessionScope.sessionId, ".system_generated", "steps");
  const canonicalStepsRoot = path.join(canonicalAcp, "brain", sessionScope.sessionId, ".system_generated", "steps");
  if (pathHasSymlinkBetween(canonicalAcp, canonicalStepsRoot)) return false;

  const resolvedCandidate = path.resolve(candidate);
  const pickRelative = (root: string): string | undefined => {
    const rel = path.relative(root, resolvedCandidate);
    return rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel : undefined;
  };
  const relative = pickRelative(canonicalStepsRoot) ?? pickRelative(rawStepsRoot);
  if (!relative) return false;

  const segments = relative.split(path.sep).filter(Boolean);
  if (segments.length !== 2 || !/^\d+$/.test(segments[0]!) || segments[1] !== "output.txt") {
    return false;
  }

  const targetUnderCanonical = path.join(canonicalStepsRoot, segments[0]!, segments[1]!);
  if (pathHasSymlinkBetween(canonicalAcp, targetUnderCanonical)) return false;

  let canonicalCandidate: string;
  try {
    if (!fs.lstatSync(targetUnderCanonical).isFile()) return false;
    canonicalCandidate = fs.realpathSync.native(resolvedCandidate);
  } catch {
    return false;
  }

  if (canonicalCandidate !== canonicalizeForPolicy(targetUnderCanonical)) return false;
  if (!pathIsWithin(canonicalStepsRoot, canonicalCandidate)) return false;

  // Re-check after canonicalization so a link swap during policy evaluation fails closed.
  return !pathHasSymlinkBetween(canonicalAcp, targetUnderCanonical)
    && canonicalizeForPolicy(targetUnderCanonical) === canonicalCandidate;
}

/**
 * Shared-mode permission policy for Antigravity ACP `session/request_permission` callbacks.
 * Mirrors Claude/Copilot shared policies: workspace-only non-sensitive file access (plus
 * read-only access to the active session's own spilled step outputs), host MCP servers only
 * (including the host public web reader), hosted web search allowed, while native URL fetches,
 * recursive search, shell, subagents, browser, and interactive questions are denied.
 */
export function antigravityPermissionDecision(
  workingDirectory: string,
  request: AcpPermissionRequest,
  githubEnabled: boolean,
  sessionScope?: AntigravitySessionReadScope,
): ToolDecision {
  const deny = (reason: string): ToolDecision => ({ allow: false, reason });
  const { toolCall } = request;
  const toolCallId = toolCall.toolCallId ?? "";
  if (toolCallId.startsWith("interaction_")) {
    return deny("Interactive user questions are unavailable in shared sessions.");
  }

  const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined;
  if (
    toolCall.kind === "execute" ||
    stringField(rawInput, ["CommandLine", "command_line", "commandLine", "command"]) !== undefined
  ) {
    return deny(
      sessionScope?.sandboxEnabled
        ? "Unsandboxed shell execution is disabled for this shared provider."
        : "Arbitrary shell execution is disabled for this shared provider.",
    );
  }

  const titleLower = toolCall.title?.trim().toLowerCase() ?? "";
  if (/\b(?:run_command|bash|shell|invoke_subagent|start_subagent|swarm|browser_subagent|execute_url)\b/.test(titleLower)) {
    return deny("This capability is not enabled for shared sessions.");
  }

  const mcpServer = extractMcpServerName(toolCall);
  if (mcpServer !== undefined) {
    const allowed =
      mcpServer === "artifact_tools" ||
      mcpServer === "ruleset_tools" ||
      (mcpServer === "github_contributions" && githubEnabled);
    return allowed
      ? { allow: true }
      : deny("Only host-provided MCP tools are enabled for shared sessions.");
  }

  if (toolCall.kind === "fetch" || /\b(?:read_url_content|fetch_url)\b/.test(titleLower)) {
    return deny("Direct provider URL fetches are disabled in shared sessions; use the host web reader tools instead.");
  }
  if (toolCall.kind === "search") {
    return isWebSearchRequest(toolCall)
      ? { allow: true }
      : deny("Recursive workspace search is disabled for shared sessions because it cannot enforce per-file secret exclusions.");
  }

  if (
    toolCall.kind === "read" ||
    toolCall.kind === "edit" ||
    toolCall.kind === "delete" ||
    toolCall.kind === "move"
  ) {
    const paths = collectToolCallPaths(toolCall);
    if (paths === "unknown" || paths.length === 0) {
      return deny("File operations must name checkable paths within the assigned workspace.");
    }
    const canonicalRoot = canonicalizeForPolicy(workingDirectory);
    for (const candidate of paths) {
      if (
        toolCall.kind === "read" &&
        isActiveSessionStepOutputPath(candidate, sessionScope, request.sessionId)
      ) {
        continue;
      }
      if (!workspacePathIsAllowed(workingDirectory, candidate)) {
        return deny("File operations are limited to non-sensitive files in the assigned workspace.");
      }
      if (toolCall.kind !== "read") {
        const relative = path.relative(canonicalRoot, canonicalizeForPolicy(path.resolve(canonicalRoot, candidate)));
        if (isAntigravityCustomizationPath(relative)) {
          return deny("Antigravity workspace customization files cannot be modified in shared sessions.");
        }
      }
    }
    return { allow: true };
  }

  return deny("This capability is not enabled for shared sessions.");
}

/** Converts an allow/deny decision into an ACP `session/request_permission` response. */
export function selectAntigravityPermissionResponse(
  request: AcpPermissionRequest,
  allow: boolean,
): AcpPermissionResponse {
  if (request.toolCall.toolCallId?.startsWith("interaction_")) {
    return { outcome: { outcome: "cancelled" } };
  }
  const byKind = (kind: string) => request.options.find((option) => option.kind === kind && option.optionId.trim());
  if (allow) {
    const chosen = byKind("allow_once") ?? byKind("allow_always");
    if (chosen) return { outcome: { outcome: "selected", optionId: chosen.optionId } };
    return { outcome: { outcome: "cancelled" } };
  }
  const rejected = byKind("reject_once") ?? byKind("reject_always");
  if (rejected) return { outcome: { outcome: "selected", optionId: rejected.optionId } };
  return { outcome: { outcome: "cancelled" } };
}

/** Reads the highest step index recorded in an Antigravity conversation SQLite DB before a prompt. */
export function readAntigravityLastStepIndex(geminiHome: string, sessionId: string): number {
  if (!NATIVE_SESSION_ID.test(sessionId)) return -1;
  const dbPath = path.join(geminiHome, "antigravity-acp", "conversations", `${sessionId}.db`);
  if (!fs.existsSync(dbPath)) return -1;
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    db.pragma("busy_timeout = 100");
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get();
    if (!hasTable) return -1;
    const row = db.prepare("SELECT max(idx) AS idx FROM steps").get() as { idx?: unknown } | undefined;
    return typeof row?.idx === "number" ? row.idx : -1;
  } catch {
    return -1;
  } finally {
    db?.close();
  }
}

const API_ERROR_PATTERN = /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
const STATUS_ERROR_PATTERN = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): ([^\r\n]+)/;
const QUOTA_EXHAUSTED_PATTERN = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/;
const INVALID_THINKING_SIGNATURE_PATTERN =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;

/**
 * Antigravity can finish an upstream API error turn with `end_turn` while recording an
 * `ERROR_STEP_TYPE` (17) step in the session SQLite DB. Inspects only steps added after `startStepIndex`.
 */
export function readAntigravityTurnFailure(
  geminiHome: string,
  sessionId: string,
  startStepIndex: number,
  stopReason?: string,
): Error | undefined {
  let errorText: string | undefined;
  if (NATIVE_SESSION_ID.test(sessionId)) {
    const dbPath = path.join(geminiHome, "antigravity-acp", "conversations", `${sessionId}.db`);
    if (fs.existsSync(dbPath)) {
      let db: Database.Database | undefined;
      try {
        db = new Database(dbPath, { readonly: true, fileMustExist: true });
        db.pragma("busy_timeout = 100");
        const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get();
        if (hasTable) {
          const row = db
            .prepare("SELECT step_type AS type, substr(step_payload, 1, ?) AS payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1")
            .get(MAX_ERROR_PAYLOAD_BYTES, startStepIndex) as { type?: unknown; payload?: unknown } | undefined;
          if (row?.type === ERROR_STEP_TYPE && row.payload instanceof Uint8Array) {
            errorText = new TextDecoder().decode(row.payload);
          }
        }
      } catch {
        // Ignore read failures; fall back to stopReason only.
      } finally {
        db?.close();
      }
    }
  }

  if (errorText === undefined && stopReason !== "refusal") return undefined;
  const text = errorText ?? "";
  if (INVALID_THINKING_SIGNATURE_PATTERN.test(text)) {
    return new AntigravityBrokenSessionError(
      "Antigravity's saved conversation can no longer be sent to the model.",
    );
  }
  if (stopReason === "refusal" || QUOTA_EXHAUSTED_PATTERN.test(text)) {
    return new Error("Antigravity quota exhausted or request refused.");
  }
  const apiMatch = API_ERROR_PATTERN.exec(text);
  if (apiMatch) return new Error(`Antigravity API error (${apiMatch[1]} ${apiMatch[3]}): ${apiMatch[2].trim()}`);
  const statusMatch = STATUS_ERROR_PATTERN.exec(text);
  if (statusMatch) return new Error(`Antigravity API error (${statusMatch[2]} ${statusMatch[1]}): ${statusMatch[3].trim()}`);
  return new Error("Antigravity stopped this turn because of an error.");
}

/** Removes Antigravity's per-session database, brain, and annotation files safely. */
export function removeAntigravitySessionFiles(geminiHome: string, sessionId: string | undefined): void {
  if (!sessionId || !NATIVE_SESSION_ID.test(sessionId)) return;
  const acpDirectory = path.join(geminiHome, "antigravity-acp");
  const base = path.join(acpDirectory, "conversations", sessionId);
  for (const suffix of [".db", ".db-wal", ".db-shm", ".db-journal", ".meta"]) {
    fs.rmSync(`${base}${suffix}`, { force: true });
  }
  fs.rmSync(path.join(acpDirectory, "brain", sessionId), { recursive: true, force: true });
  fs.rmSync(path.join(acpDirectory, "annotations", `${sessionId}.pbtxt`), { force: true });
}

/** Reads user and assistant messages from Antigravity's native `transcript.jsonl` if present. */
export function readAntigravityTranscriptHistory(geminiHome: string, sessionId: string): HistoryEvent[] | null {
  if (!NATIVE_SESSION_ID.test(sessionId)) return null;
  const transcriptPath = path.join(
    geminiHome,
    "antigravity-acp",
    "brain",
    sessionId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  if (!fs.existsSync(transcriptPath)) return null;
  try {
    const raw = fs.readFileSync(transcriptPath, "utf8");
    const events: HistoryEvent[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isRecord(parsed) || typeof parsed.type !== "string") continue;
      const content = typeof parsed.content === "string" ? parsed.content.trim() : "";
      if (!content) continue;
      if (parsed.type === "USER_INPUT") {
        events.push({ type: "user.message", data: { content } });
      } else if (parsed.type === "PLANNER_RESPONSE") {
        events.push({ type: "assistant.message", data: { content } });
      }
    }
    return events;
  } catch {
    return null;
  }
}

interface PendingRpc {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface AntigravityAcpClientOptions {
  binary: string;
  profile: AntigravityProfile;
  auth: AntigravityAuthConfig;
  cwd: string;
  env: Record<string, string>;
  clientVersion: string;
  /** Passes `--sandbox` to `antigravity acp` so shared-mode terminal commands stay sandboxed. */
  sandbox?: boolean;
  /** Workspace sensitive paths to mask in a locked outer Linux mount namespace before execing ACP. */
  sandboxMasks?: AntigravitySandboxMasks;
  onPermissionRequest: (request: AcpPermissionRequest) => Promise<AcpPermissionResponse> | AcpPermissionResponse;
  onSessionUpdate?: (notification: AcpSessionUpdateNotification) => void;
}

/** Builds the spawn command and argv for `antigravity acp`, wrapping in `unshare` when masks apply. */
export function antigravityAcpSpawnSpec(
  options: Pick<AntigravityAcpClientOptions, "binary" | "profile" | "sandbox" | "sandboxMasks">,
): { command: string; args: string[] } {
  const acpArgs = [
    "acp",
    ...(options.sandbox ? ["--sandbox"] : []),
    "--gemini-dir",
    options.profile.geminiHome,
    "--app-data-dir",
    "antigravity-acp",
  ];
  const files = options.sandboxMasks?.files ?? [];
  const directories = options.sandboxMasks?.directories ?? [];
  if (options.sandbox && (files.length > 0 || directories.length > 0)) {
    return {
      command: "unshare",
      args: [
        "-Ur",
        "-m",
        "--",
        "/bin/sh",
        "-c",
        SANDBOX_MASK_WRAPPER_SCRIPT,
        "_",
        String(files.length),
        ...files,
        String(directories.length),
        ...directories,
        options.binary,
        ...acpArgs,
      ],
    };
  }
  return { command: options.binary, args: acpArgs };
}

/**
 * Minimal NDJSON JSON-RPC 2.0 ACP client for `antigravity acp --gemini-dir ... --app-data-dir antigravity-acp`.
 * Mirrors T3 Code's handshake, eager authentication, system-prompt append, mode/config selection, and cancellation.
 */
export class AntigravityAcpClient {
  private readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  private readonly pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private stdoutRemainder = Buffer.alloc(0);
  private stderrTail = "";
  private closed = false;
  private terminationError: Error | undefined;
  private protocolVersion = 1;

  constructor(private readonly options: AntigravityAcpClientOptions) {
    const launch = antigravityAcpSpawnSpec(options);
    this.child = spawn(launch.command, launch.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdout.on("data", (chunk: Buffer) => this.handleStdout(chunk));
    this.child.stderr.on("data", (chunk: Buffer) => this.handleStderr(chunk));
    this.child.stdin.on("error", (err) => this.failAll(err));
    this.child.on("error", (err) => this.failAll(err));
    this.child.on("close", (code, signal) => {
      this.closed = true;
      const detail = this.stderrTail.trim();
      const suffix = detail ? `: ${detail.slice(-400)}` : "";
      this.failAll(
        this.terminationError ??
          new Error(
            `Antigravity ACP process exited${signal ? ` with signal ${signal}` : code !== null ? ` with code ${code}` : ""}${suffix}`,
          ),
      );
    });
  }

  private handleStdout(chunk: Buffer): void {
    const combined = this.stdoutRemainder.length > 0 ? Buffer.concat([this.stdoutRemainder, chunk]) : chunk;
    if (combined.byteLength > MAX_STDOUT_LINE_BYTES) {
      this.terminateWith(new Error("Antigravity sent a protocol line that exceeded the size limit."));
      return;
    }
    let offset = 0;
    while (offset < combined.byteLength) {
      const newline = combined.indexOf(10, offset);
      if (newline === -1) break;
      const line = combined.subarray(offset, newline).toString("utf8").replace(/\r$/, "");
      offset = newline + 1;
      this.handleStdoutLine(line);
    }
    this.stdoutRemainder = offset < combined.byteLength ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
  }

  private handleStdoutLine(line: string): void {
    if (!line.trim()) return;
    if (line.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)) {
      this.terminateWith(new AntigravitySignInRequiredError());
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(message)) return;

    // Agent -> Client JSON-RPC response
    if ("id" in message && typeof message.id === "number" && !("method" in message)) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (isRecord(message.error)) {
        const code = typeof message.error.code === "number" ? message.error.code : -32603;
        const errMessage = typeof message.error.message === "string" ? message.error.message : `ACP ${entry.method} failed`;
        const rpcErr = new AcpRpcError(entry.method, code, errMessage, message.error.data);
        entry.reject(isAntigravitySignInRequiredError(rpcErr) ? new AntigravitySignInRequiredError(errMessage) : rpcErr);
      } else {
        entry.resolve(message.result);
      }
      return;
    }

    // Agent -> Client JSON-RPC request
    if ("id" in message && typeof message.method === "string") {
      void this.handleIncomingRequest(message.id as number | string, message.method, message.params);
      return;
    }

    // Agent -> Client JSON-RPC notification
    if (typeof message.method === "string" && message.method === "session/update" && isRecord(message.params)) {
      const params = message.params as unknown as AcpSessionUpdateNotification;
      if (isRecord(params.update) && typeof params.update.sessionUpdate === "string") {
        this.options.onSessionUpdate?.(params);
      }
    }
  }

  private async handleIncomingRequest(id: number | string, method: string, params: unknown): Promise<void> {
    try {
      if (method === "session/request_permission" && isRecord(params)) {
        const request: AcpPermissionRequest = {
          sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
          toolCall: isRecord(params.toolCall) ? (params.toolCall as AcpToolCallInfo) : {},
          options: Array.isArray(params.options) ? (params.options as AcpPermissionOption[]) : [],
        };
        const result = await this.options.onPermissionRequest(request);
        this.writeMessage({ jsonrpc: "2.0", id, result });
        return;
      }
      if (method === "elicitation/create") {
        this.writeMessage({ jsonrpc: "2.0", id, result: { action: "decline" } });
        return;
      }
      this.writeMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method ${method} is not supported by this client.` },
      });
    } catch (error) {
      this.writeMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  private handleStderr(chunk: Buffer): void {
    const text = chunk.toString("utf8");
    this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_TAIL_CHARS);
    if (text.includes(ANTIGRAVITY_AUTH_BROWSER_MARKER) || text.includes(ANTIGRAVITY_AUTH_STDOUT_PREFIX)) {
      this.terminateWith(new AntigravitySignInRequiredError());
    }
  }

  private writeMessage(payload: unknown): void {
    if (this.closed || this.child.stdin.destroyed) return;
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch (error) {
      this.failAll(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private terminateWith(error: Error): void {
    if (!this.terminationError) this.terminationError = error;
    this.failAll(error);
    this.killProcess();
  }

  private failAll(error: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  request<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    if (this.terminationError) return Promise.reject(this.terminationError);
    if (this.closed) return Promise.reject(new Error("Antigravity ACP connection is closed."));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`Antigravity ACP ${method} timed out after ${timeoutMs}ms.`));
          }, timeoutMs)
        : undefined;
      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      this.writeMessage({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  async initialize(): Promise<AcpInitializeResult> {
    const result = await this.request<AcpInitializeResult>(
      "initialize",
      {
        protocolVersion: 2,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: "ai-assistant",
          title: "AI Assistant",
          version: this.options.clientVersion,
        },
      },
      STARTUP_TIMEOUT_MS,
    );
    if (typeof result?.protocolVersion === "number") {
      this.protocolVersion = result.protocolVersion;
    }
    if (!antigravityVersionSupported(result?.agentInfo?.version)) {
      throw new Error(
        `Antigravity ${result?.agentInfo?.version} is too old. Update to ${OPEN_MODEL_ACCESS_RELEASE.join(".")} or newer.`,
      );
    }
    return result ?? {};
  }

  async authenticate(): Promise<void> {
    await this.request("authenticate", { methodId: this.options.auth.authMethod }, STARTUP_TIMEOUT_MS);
  }

  private formatMcpServers(servers: readonly AcpMcpServerSpec[]): Array<Record<string, unknown>> {
    return servers.map(({ name, config }) => ({
      ...(this.protocolVersion >= 2 ? { type: "stdio" } : {}),
      name,
      command: config.command,
      args: config.args,
      env: Object.entries(config.env).map(([envName, value]) => ({ name: envName, value })),
    }));
  }

  async createSession(params: {
    cwd: string;
    mcpServers: readonly AcpMcpServerSpec[];
    systemPrompt?: string;
    init: AcpInitializeResult;
  }): Promise<AcpSessionSetupResult & { sessionId: string }> {
    const meta =
      params.systemPrompt && antigravityAppendsSystemPrompt(params.init)
        ? { antigravity: { systemPrompt: { append: params.systemPrompt } } }
        : undefined;
    const result = await this.request<AcpSessionSetupResult>(
      "session/new",
      {
        cwd: params.cwd,
        mcpServers: this.formatMcpServers(params.mcpServers),
        ...(meta ? { _meta: meta } : {}),
      },
      STARTUP_TIMEOUT_MS,
    );
    if (!result?.sessionId) throw new Error("Antigravity did not return a session ID.");
    return result as AcpSessionSetupResult & { sessionId: string };
  }

  async resumeSession(params: {
    sessionId: string;
    cwd: string;
    mcpServers: readonly AcpMcpServerSpec[];
    systemPrompt?: string;
    init: AcpInitializeResult;
  }): Promise<AcpSessionSetupResult> {
    const meta =
      params.systemPrompt && antigravityAppendsSystemPrompt(params.init)
        ? { antigravity: { systemPrompt: { append: params.systemPrompt } } }
        : undefined;
    return this.request<AcpSessionSetupResult>(
      "session/resume",
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: this.formatMcpServers(params.mcpServers),
        ...(meta ? { _meta: meta } : {}),
      },
      STARTUP_TIMEOUT_MS,
    );
  }

  async setMode(sessionId: string, modeId = "default"): Promise<void> {
    await this.request("session/set_mode", { sessionId, modeId }, STARTUP_TIMEOUT_MS);
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<AcpConfigOption[]> {
    const result = await this.request<{ configOptions?: unknown[] }>(
      "session/set_config_option",
      { sessionId, configId, value },
      STARTUP_TIMEOUT_MS,
    );
    return normalizeAcpConfigOptions(result?.configOptions);
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    await this.request("session/set_model", { sessionId, modelId }, STARTUP_TIMEOUT_MS);
  }

  async prompt(sessionId: string, blocks: AcpPromptBlock[]): Promise<{ stopReason?: string }> {
    return (await this.request<{ stopReason?: string }>("session/prompt", { sessionId, prompt: blocks })) ?? {};
  }

  cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  private killProcess(): void {
    if (this.closed) return;
    try {
      this.child.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }
    try {
      this.child.kill("SIGTERM");
    } catch {
      // Process may already have exited.
    }
    const forceTimer = setTimeout(() => {
      if (!this.closed) {
        try {
          this.child.kill("SIGKILL");
        } catch {
          // Ignore.
        }
      }
    }, 1000);
    forceTimer.unref();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    const exited = new Promise<void>((resolve) => {
      this.child.once("close", () => resolve());
    });
    this.killProcess();
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 1500))]);
  }
}
