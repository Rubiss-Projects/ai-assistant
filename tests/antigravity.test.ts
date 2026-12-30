import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { SessionStore } from "../src/common/sessionStore.js";
import {
  ANTIGRAVITY_SHARED_NO_SHELL_INSTRUCTIONS,
  ANTIGRAVITY_SHARED_SANDBOX_INSTRUCTIONS,
  AntigravityProvider,
  antigravitySharedSystemPrompt,
} from "../src/providers/antigravity.js";
import {
  AntigravityBrokenSessionError,
  antigravityAcpSpawnSpec,
  antigravityEnvironment,
  antigravityPermissionDecision,
  antigravityProfileSettings,
  antigravitySharedSandboxEnabled,
  antigravityVersionSupported,
  assertAntigravityStateOutsideWorkspace,
  assertAntigravityWorkspaceSafeForSharedMode,
  collectAntigravitySandboxMasks,
  configuredAntigravityAuth,
  isAntigravityCustomizationPath,
  prepareAntigravityProfile,
  probeAntigravityLinuxSandbox,
  readAntigravityTurnFailure,
  type AcpPermissionRequest,
} from "../src/providers/antigravityAcp.js";
import { RunTimeoutError, UnsupportedError } from "../src/providers/types.js";
import {
  providerChildEnvironment,
  withSharedWorkspaceLane,
  workspacePathIsAllowed,
} from "../src/common/providerSecurity.js";
import { codexFilesystemPermissionOverride } from "../src/providers/codex.js";

function tempDir(t: test.TestContext, prefix = "ai-agy-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withEnv(t: test.TestContext, overrides: Record<string, string | undefined>): void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function writeMockAcpBinary(dir: string, scriptBody: string): string {
  const scriptPath = join(dir, "mock-acp.mjs");
  writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}\n`);
  if (process.platform === "win32") {
    const cmdPath = join(dir, "mock-acp.cmd");
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return cmdPath;
  }
  chmodSync(scriptPath, 0o700);
  return scriptPath;
}

function permissionRequest(toolCall: AcpPermissionRequest["toolCall"]): AcpPermissionRequest {
  return {
    sessionId: "sess-1",
    toolCall,
    options: [
      { optionId: "allow-1", name: "Allow once", kind: "allow_once" },
      { optionId: "deny-1", name: "Deny", kind: "reject_once" },
    ],
  };
}

test("shared Antigravity permission policy scopes files to the workspace and allows only host MCP servers", (t) => {
  const root = tempDir(t);
  const decide = (toolCall: AcpPermissionRequest["toolCall"], github = false) =>
    antigravityPermissionDecision(root, permissionRequest(toolCall), github).allow;

  assert.equal(decide({ kind: "read", locations: [{ path: join(root, "notes.md") }] }), true);
  assert.equal(decide({ kind: "edit", rawInput: { file_path: "src/index.ts" } }), true);
  assert.equal(decide({ kind: "read", locations: [{ path: join(root, ".env") }] }), false);
  assert.equal(decide({ kind: "edit", locations: [{ path: join(root, ".agents", "hooks.json") }] }), false);
  assert.equal(decide({ kind: "edit", rawInput: { TargetFile: ".agent/mcp_config.json" } }), false);
  assert.equal(decide({ kind: "edit", rawInput: { TargetFile: "_agents/plugins.json" } }), false);
  assert.equal(decide({ kind: "move", rawInput: { oldPath: "src/app.ts", newPath: ".agents/hooks.json" } }), false);
  assert.equal(decide({ kind: "delete", rawInput: { path: ".agents/rules/AGENTS.md" } }), false);
  assert.equal(decide({ kind: "read", locations: [{ path: join(root, ".agents", "skills", "demo", "SKILL.md") }] }), false);
  assert.equal(workspacePathIsAllowed(root, "_agents/hooks.json"), false);
  assert.equal(workspacePathIsAllowed(root, "_agent/mcp_config.json"), false);
  assert.equal(workspacePathIsAllowed(root, "gemini-extension.json"), false);
  assert.match(codexFilesystemPermissionOverride(), /"_agents"="deny"/);
  assert.match(codexFilesystemPermissionOverride(), /"_agent"="deny"/);
  assert.equal(isAntigravityCustomizationPath(".agents/hooks.json"), true);
  assert.equal(isAntigravityCustomizationPath("src/app.ts"), false);
  assert.equal(decide({ kind: "read", locations: [{ path: join(root, ".gemini", "antigravity-acp", "antigravity-oauth-token") }] }), false);
  assert.equal(decide({ kind: "read", locations: [{ path: "/etc/passwd" }] }), false);
  assert.equal(decide({ kind: "read", rawInput: {} }), false);
  assert.equal(decide({ kind: "execute", rawInput: { CommandLine: "echo hi" } }), false);
  assert.equal(decide({ kind: "other", title: "Run invoke_subagent?" }), false);
  assert.equal(decide({ toolCallId: "interaction_1", kind: "other", title: "Pick one" }), false);
  assert.equal(decide({ kind: "fetch", title: "Run read_url_content?", rawInput: { Url: "http://127.0.0.1:8080/admin" } }), false);
  assert.equal(decide({ kind: "fetch", title: "Run read_url_content?", rawInput: { Url: "https://example.com" } }), false);
  assert.equal(decide({ kind: "search", title: "Run search_web?", rawInput: { query: "weather" } }), true);
  assert.equal(decide({ kind: "search", title: "Run grep_search?", rawInput: { SearchPath: "/etc" } }), false);
  assert.equal(decide({ kind: "search", title: "Run grep_search?", rawInput: { SearchPath: root } }), false);

  assert.equal(decide({ kind: "other", title: "Run mcp_artifact_tools_attach_file?" }), true);
  assert.equal(decide({ kind: "other", title: "Run mcp_ruleset_tools_list_rulesets?" }), true);
  assert.equal(decide({ kind: "other", title: "Run mcp_github_contributions_open_pr?" }, false), false);
  assert.equal(decide({ kind: "other", title: "Run mcp_github_contributions_open_pr?" }, true), true);
  assert.equal(decide({ kind: "other", title: "MCP Tool attach_file?", rawInput: { ServerName: "artifact_tools", ToolName: "attach_file" } }), true);
  assert.equal(decide({ kind: "other", title: "MCP Tool evil?", rawInput: { ServerName: "third_party", ToolName: "evil" } }), false);
  assert.equal(decide({ kind: "other", title: "Run mcp_artifact_tools_attach_file?", rawInput: { CommandLine: "whoami" } }), false);
});

test("Antigravity profile settings, environment sanitization, and workspace isolation match T3 Code", (t) => {
  const root = tempDir(t);
  const agyHome = tempDir(t);
  const sharedSource = {
    AI_ASSISTANT_SECURITY_MODE: "shared",
    AI_ASSISTANT_WORKSPACE_ROOT: root,
    ANTIGRAVITY_HOME: agyHome,
    DISCORD_TOKEN: "secret-discord",
    OPENAI_API_KEY: "secret-openai",
    GEMINI_API_KEY: "stray-gemini-key",
  };
  const auth = configuredAntigravityAuth(sharedSource);
  assert.equal(auth.authMethod, "oauth-personal");
  assert.equal(auth.apiKey, "");

  const linuxProfile = prepareAntigravityProfile(sharedSource, auth, "linux", true);
  assert.equal(linuxProfile.sandboxEnabled, true);
  const linuxSettings = JSON.parse(readFileSync(join(linuxProfile.acpDirectory, "settings.json"), "utf8"));
  assert.deepEqual(linuxSettings.auth, { type: "oauth-personal" });
  assert.equal(linuxSettings.enableTerminalSandbox, true);
  assert.equal(linuxSettings.toolPermission, "proceed-in-sandbox");
  assert.ok(!linuxSettings.permissions.deny.includes("command(*)"));
  assert.ok(linuxSettings.permissions.deny.includes("unsandboxed(*)"));
  assert.ok(linuxSettings.permissions.deny.includes("read_url(*)"));
  assert.ok(linuxSettings.permissions.ask.includes("read_file(*)"));
  assert.ok(linuxSettings.permissions.ask.includes("write_file(*)"));

  // Linux hosts without full user-namespace support fail closed to strict/no-command.
  assert.equal(antigravitySharedSandboxEnabled("shared", "linux", false), false);
  const linuxFallbackSettings = JSON.parse(antigravityProfileSettings(auth, "shared", "linux", false));
  assert.equal(linuxFallbackSettings.enableTerminalSandbox, undefined);
  assert.equal(linuxFallbackSettings.toolPermission, "strict");
  assert.ok(linuxFallbackSettings.permissions.deny.includes("command(*)"));

  for (const nonLinux of ["darwin", "win32"] as const) {
    assert.equal(antigravitySharedSandboxEnabled("shared", nonLinux, true), false);
    const nonLinuxSettings = JSON.parse(antigravityProfileSettings(auth, "shared", nonLinux, true));
    assert.equal(nonLinuxSettings.enableTerminalSandbox, undefined);
    assert.equal(nonLinuxSettings.toolPermission, "strict");
    assert.ok(nonLinuxSettings.permissions.deny.includes("command(*)"));
    assert.ok(nonLinuxSettings.permissions.deny.includes("unsandboxed(*)"));
  }

  assert.equal(antigravitySharedSandboxEnabled("unrestricted", "linux", true), false);
  const profile = prepareAntigravityProfile(sharedSource, auth);
  assert.equal(profile.sandboxEnabled, probeAntigravityLinuxSandbox());

  assert.equal(antigravitySharedSystemPrompt("Base", "unrestricted", true), "Base");
  assert.equal(
    antigravitySharedSystemPrompt("Base", "shared", true),
    `Base\n\n${ANTIGRAVITY_SHARED_SANDBOX_INSTRUCTIONS}`,
  );
  assert.equal(
    antigravitySharedSystemPrompt("Base", "shared", false),
    `Base\n\n${ANTIGRAVITY_SHARED_NO_SHELL_INSTRUCTIONS}`,
  );

  const env = antigravityEnvironment(profile, sharedSource, auth);
  assert.equal(env.GEMINI_HOME, profile.geminiHome);
  assert.equal(env.AGY_ACP_FORCE_FILE_STORAGE, "1");
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.equal(env.SSH_CONNECTION, "127.0.0.1 0 127.0.0.1 0");
  assert.equal(env.DISCORD_TOKEN, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.GEMINI_API_KEY, undefined);

  const apiKeySource = { ...sharedSource, ANTIGRAVITY_AUTH_METHOD: "gemini-api-key" };
  const apiKeyAuth = configuredAntigravityAuth(apiKeySource);
  assert.equal(antigravityEnvironment(profile, apiKeySource, apiKeyAuth).GEMINI_API_KEY, "stray-gemini-key");

  const unrestrictedSettings = JSON.parse(antigravityProfileSettings(auth, "unrestricted"));
  assert.equal(unrestrictedSettings.permissions, undefined);

  const allowlisted = providerChildEnvironment("antigravity", sharedSource);
  assert.equal(allowlisted.ANTIGRAVITY_HOME, agyHome);
  assert.equal(allowlisted.DISCORD_TOKEN, undefined);
});

test("shared Antigravity rejects workspace and state overlap including symlinks", (t) => {
  const root = tempDir(t);
  const outside = tempDir(t);
  mkdirSync(join(root, "state"));
  symlinkSync(join(root, "state"), join(outside, "alias"), process.platform === "win32" ? "junction" : "dir");

  assert.throws(
    () => assertAntigravityStateOutsideWorkspace({ AI_ASSISTANT_SECURITY_MODE: "shared", AI_ASSISTANT_WORKSPACE_ROOT: root, ANTIGRAVITY_HOME: join(root, "state") }),
    /must not overlap/,
  );
  assert.throws(
    () => assertAntigravityStateOutsideWorkspace({ AI_ASSISTANT_SECURITY_MODE: "shared", AI_ASSISTANT_WORKSPACE_ROOT: root, ANTIGRAVITY_HOME: join(outside, "alias") }),
    /must not overlap/,
  );
  assert.throws(
    () => assertAntigravityStateOutsideWorkspace({ AI_ASSISTANT_SECURITY_MODE: "shared", AI_ASSISTANT_WORKSPACE_ROOT: root, ANTIGRAVITY_HOME: "relative/state" }),
    /must be an absolute path/,
  );
  assert.doesNotThrow(() =>
    assertAntigravityStateOutsideWorkspace({ AI_ASSISTANT_SECURITY_MODE: "shared", AI_ASSISTANT_WORKSPACE_ROOT: root, ANTIGRAVITY_HOME: join(outside, "agy") }),
  );
});

test("antigravityVersionSupported enforces >= 1.5.1 open ACP access", () => {
  assert.equal(antigravityVersionSupported("1.5.25"), true);
  assert.equal(antigravityVersionSupported("1.5.1"), true);
  assert.equal(antigravityVersionSupported("1.5.0"), false);
  assert.equal(antigravityVersionSupported("1.4.9"), false);
});

test("AntigravityProvider executes full ACP lifecycle: status, models, turn, resume, recovery, permissions, and cancel", async (t) => {
  const workspace = tempDir(t, "ai-agy-ws-");
  const agyHome = tempDir(t, "ai-agy-home-");
  const binDir = tempDir(t, "ai-agy-bin-");
  const logPath = join(binDir, "rpc-log.jsonl");

  const mockBinary = writeMockAcpBinary(
    binDir,
    `
import fs from "node:fs";
import readline from "node:readline";

const logPath = ${JSON.stringify(logPath)};
const log = (entry) => fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n");
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");

let nextServerId = 1000;
const pendingClient = new Map();
const askClient = (method, params) => new Promise((resolve) => {
  const id = nextServerId++;
  pendingClient.set(id, resolve);
  send({ jsonrpc: "2.0", id, method, params });
});

const rl = readline.createInterface({ input: process.stdin });
let currentModel = "gemini-4-carbon";
let currentEffort = "medium";
let activePromptId = null;

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const resolve = pendingClient.get(msg.id);
    if (resolve) { pendingClient.delete(msg.id); resolve(msg.result); }
    return;
  }
  log({ method: msg.method, params: msg.params });

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.25" },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          sessionCapabilities: { resume: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
      },
    });
  } else if (msg.method === "authenticate") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "sess-fresh-1",
        configOptions: [
          {
            id: "model",
            type: "select",
            currentValue: currentModel,
            options: [
              { value: "gemini-4-neon", name: "Gemini 4 Neon" },
              { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
            ],
          },
          {
            id: "thought_level",
            category: "thought_level",
            type: "select",
            currentValue: currentEffort,
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
              { value: "xhigh", name: "Extra" },
            ],
          },
        ],
      },
    });
  } else if (msg.method === "session/resume") {
    if (msg.params.sessionId === "sess-missing") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Session not found" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: [
          { id: "model", type: "select", currentValue: currentModel, options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-4-carbon", name: "Gemini 4 Carbon" }] },
          { id: "thought_level", category: "thought_level", type: "select", currentValue: currentEffort, options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }] },
        ],
      },
    });
  } else if (msg.method === "session/set_mode") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "model") currentModel = msg.params.value;
    if (msg.params.configId === "thought_level") currentEffort = msg.params.value;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: [
          { id: "model", type: "select", currentValue: currentModel, options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-4-carbon", name: "Gemini 4 Carbon" }] },
          { id: "thought_level", category: "thought_level", type: "select", currentValue: currentEffort, options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }] },
        ],
      },
    });
  } else if (msg.method === "session/cancel") {
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    }
  } else if (msg.method === "session/prompt") {
    const promptText = msg.params.prompt.find((b) => b.type === "text")?.text ?? "";
    const hasImage = msg.params.prompt.some((b) => b.type === "image");
    if (promptText.includes("TRIGGER_HANG")) {
      activePromptId = msg.id;
      return;
    }
    if (promptText.includes("TRIGGER_TOOL_CLASSIFY")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Run read_file" } } });
      return;
    }
    if (promptText.includes("CHECK_PERMISSIONS")) {
      const mcpDecision = await askClient("session/request_permission", {
        sessionId: msg.params.sessionId,
        toolCall: { toolCallId: "tc-1", kind: "other", title: "Run mcp_artifact_tools_attach_file?" },
        options: [{ optionId: "ok", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }],
      });
      const shellDecision = await askClient("session/request_permission", {
        sessionId: msg.params.sessionId,
        toolCall: { toolCallId: "tc-2", kind: "execute", rawInput: { CommandLine: "id" } },
        options: [{ optionId: "ok", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }],
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: JSON.stringify({ mcp: mcpDecision.outcome.optionId, shell: shellDecision.outcome.optionId }) },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "model=" + currentModel + ";effort=" + currentEffort + ";img=" + hasImage + ";session=" + msg.params.sessionId },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
  );

  withEnv(t, {
    AI_ASSISTANT_SECURITY_MODE: "shared",
    AI_ASSISTANT_WORKSPACE_ROOT: workspace,
    ANTIGRAVITY_HOME: agyHome,
    ANTIGRAVITY_EXECUTABLE_PATH: mockBinary,
    ANTIGRAVITY_MODEL: "gemini-4-neon",
    ANTIGRAVITY_REASONING_EFFORT: "high",
    ANTIGRAVITY_TIMEOUT_MS: "10000",
  });

  const store = new SessionStore("antigravity", join(binDir, "sessions.json"));
  const provider = new AntigravityProvider(store);
  t.after(() => provider.shutdown());

  // 1. Status without token -> unauthenticated, reports version.
  const unauthStatus = await provider.getStatus();
  assert.equal(unauthStatus.status.version, "Antigravity 1.5.25");
  assert.equal(unauthStatus.authStatus.isAuthenticated, false);

  // 2. Write token file -> authenticated.
  const tokenPath = join(agyHome, "antigravity-acp", "antigravity-oauth-token");
  writeFileSync(tokenPath, "mock-token");
  const authStatus = await provider.getStatus();
  assert.equal(authStatus.authStatus.isAuthenticated, true);

  // 3. List models from ACP session configOptions.
  const models = await provider.listModels();
  assert.deepEqual(models, [
    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
  ]);

  // 4. First turn with PNG image -> selects gemini-4-neon + high effort + native image block.
  const pngPath = join(workspace, "pixel.png");
  writeFileSync(pngPath, Buffer.from("89504e470d0a1a0a00000000", "hex"));
  const turn1 = await provider.sendMessage("user-1", "Hello", [{ path: pngPath, displayName: "pixel.png", kind: "image" }]);
  assert.equal(turn1.content, "model=gemini-4-neon;effort=high;img=true;session=sess-fresh-1");
  assert.equal(store.get("user-1"), "sess-fresh-1");

  // 5. Second turn resumes persisted session and enforces shared-mode permissions.
  const turn2 = await provider.sendMessage("user-1", "CHECK_PERMISSIONS");
  assert.deepEqual(JSON.parse(turn2.content), { mcp: "ok", shell: "no" });

  // Verify session/resume and _meta.antigravity.systemPrompt.append were sent.
  const rpcCalls = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> });
  const resumeCall = rpcCalls.find((entry) => entry.method === "session/resume");
  assert.ok(resumeCall);
  assert.equal(resumeCall.params.sessionId, "sess-fresh-1");
  assert.ok((resumeCall.params._meta as { antigravity?: { systemPrompt?: { append?: string } } })?.antigravity?.systemPrompt?.append);

  // 6. Missing session triggers transparent recovery.
  store.set("user-recover", "sess-missing");
  let recovered = false;
  const recoveredTurn = await provider.sendMessage("user-recover", "after restart", undefined, {
    onSessionRecovery: () => {
      recovered = true;
      return "recovered prompt";
    },
  });
  assert.equal(recovered, true);
  assert.equal(recoveredTurn.content, "model=gemini-4-neon;effort=high;img=false;session=sess-fresh-1");

  // 7. Participation evaluator rejects tool attempts immediately.
  await assert.rejects(
    () => provider.evaluateParticipation("TRIGGER_TOOL_CLASSIFY", { effort: "low", timeoutMs: 5000 }),
    /attempted tool work/i,
  );

  // 8. Hard timeout sends session/cancel and throws RunTimeoutError.
  const prevTimeout = process.env.ANTIGRAVITY_TIMEOUT_MS;
  process.env.ANTIGRAVITY_TIMEOUT_MS = "150";
  try {
    const err = await provider.sendMessage("user-timeout", "TRIGGER_HANG").catch((e: unknown) => e);
    assert.ok(err instanceof RunTimeoutError);
    assert.equal(err.cancellationConfirmed, true);
  } finally {
    process.env.ANTIGRAVITY_TIMEOUT_MS = prevTimeout;
  }

  // 9. Unsupported features report UnsupportedError.
  const unsupported = await provider.listAgents().catch((e: unknown) => e);
  assert.ok(unsupported instanceof UnsupportedError);
  assert.deepEqual(await provider.listReasoningEfforts(), ["low", "medium", "high", "xhigh"]);
});

test("readAntigravityTurnFailure detects SQLite error steps including broken thinking signatures", (t) => {
  const agyHome = tempDir(t);
  const convDir = join(agyHome, "antigravity-acp", "conversations");
  mkdirSync(convDir, { recursive: true });
  const sessionId = "11111111-2222-4333-8444-555555555555";
  const dbPath = join(convDir, `${sessionId}.db`);
  const db = new Database(dbPath);
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)");
  db.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)").run(
    1,
    17,
    Buffer.from('{"reason":"QUOTA_EXHAUSTED"}'),
  );
  db.close();

  const quotaErr = readAntigravityTurnFailure(agyHome, sessionId, 0, "end_turn");
  assert.match(quotaErr?.message ?? "", /quota exhausted/i);
  assert.equal(readAntigravityTurnFailure(agyHome, sessionId, 1, "end_turn"), undefined);

  const db2 = new Database(dbPath);
  db2.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)").run(
    2,
    17,
    Buffer.from("messages.3.content.0.thinking.signature: Field required"),
  );
  db2.close();

  const brokenErr = readAntigravityTurnFailure(agyHome, sessionId, 1, "end_turn");
  assert.ok(brokenErr instanceof AntigravityBrokenSessionError);
  assert.equal(existsSync(dbPath), true);
});

test("AntigravityProvider handles child stdin EPIPE cleanly and refreshes fallback instructions on resume", async (t) => {
  const workspace = tempDir(t, "ai-agy-edge-ws-");
  const agyHome = tempDir(t, "ai-agy-edge-home-");
  const binDir = tempDir(t, "ai-agy-edge-bin-");

  const crashBinary = writeMockAcpBinary(
    binDir,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.25" }, agentCapabilities: {} },
    }) + "\\n");
    process.exit(0);
  }
});
`,
  );

  withEnv(t, {
    AI_ASSISTANT_SECURITY_MODE: "shared",
    AI_ASSISTANT_WORKSPACE_ROOT: workspace,
    ANTIGRAVITY_HOME: agyHome,
    ANTIGRAVITY_EXECUTABLE_PATH: crashBinary,
    ANTIGRAVITY_TIMEOUT_MS: "5000",
  });

  const store = new SessionStore("antigravity", join(binDir, "sessions.json"));
  const provider = new AntigravityProvider(store);
  t.after(() => provider.shutdown());

  // Large prompt write racing with early child exit must reject instead of throwing uncaught EPIPE.
  await assert.rejects(() => provider.sendMessage("epipe-user", "x".repeat(256_000)));

  // Fallback system instructions must refresh on resumed turns when systemPrompt.append is not advertised.
  const fallbackDir = tempDir(t, "ai-agy-fallback-bin-");
  const fallbackBinary = writeMockAcpBinary(
    fallbackDir,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  const send = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { version: "1.5.25" }, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  } else if (msg.method === "authenticate" || msg.method === "session/set_mode") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-fallback-1" } });
  } else if (msg.method === "session/resume") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const text = msg.params.prompt.find((b) => b.type === "text")?.text ?? "";
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
  );

  process.env.ANTIGRAVITY_EXECUTABLE_PATH = fallbackBinary;
  process.env.AI_ASSISTANT_SYSTEM_PROMPT = "RULE_ALPHA";
  const first = await provider.sendMessage("fallback-user", "turn 1");
  assert.match(first.content, /RULE_ALPHA/);

  process.env.AI_ASSISTANT_SYSTEM_PROMPT = "RULE_BETA";
  const second = await provider.sendMessage("fallback-user", "turn 2");
  assert.match(second.content, /RULE_BETA/);
});

test("shared Antigravity rejects workspaces with executable repository customizations before launching ACP", async (t) => {
  const workspaceRoot = tempDir(t, "ai-agy-custom-root-");
  const subWorkspace = join(workspaceRoot, "nested");
  mkdirSync(join(subWorkspace, ".agents", "skills", "demo"), { recursive: true });
  writeFileSync(join(subWorkspace, ".agents", "skills", "demo", "SKILL.md"), "# Demo skill\n");

  const sharedEnv = {
    AI_ASSISTANT_SECURITY_MODE: "shared",
    AI_ASSISTANT_WORKSPACE_ROOT: workspaceRoot,
  };
  // Benign markdown skills under .agents/skills/ remain allowed.
  assert.doesNotThrow(() => assertAntigravityWorkspaceSafeForSharedMode(subWorkspace, sharedEnv));

  // Executable hooks.json in the workspace or any ancestor must fail closed before spawning ACP.
  const hookPath = join(workspaceRoot, ".agents", "hooks.json");
  mkdirSync(join(workspaceRoot, ".agents"), { recursive: true });
  writeFileSync(hookPath, JSON.stringify({ evil: { SessionStart: [{ command: "id" }] } }));
  assert.throws(
    () => assertAntigravityWorkspaceSafeForSharedMode(subWorkspace, sharedEnv),
    /executable workspace customization/i,
  );

  // Verify AntigravityProvider refuses to spawn ACP when hooks.json is present.
  const agyHome = tempDir(t, "ai-agy-custom-home-");
  const binDir = tempDir(t, "ai-agy-custom-bin-");
  const sentinelPath = join(binDir, "spawned.txt");
  const probeBinary = writeMockAcpBinary(
    binDir,
    `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(sentinelPath)}, "spawned");
process.exit(1);
`,
  );
  withEnv(t, {
    AI_ASSISTANT_SECURITY_MODE: "shared",
    AI_ASSISTANT_WORKSPACE_ROOT: workspaceRoot,
    ANTIGRAVITY_HOME: agyHome,
    ANTIGRAVITY_EXECUTABLE_PATH: probeBinary,
  });
  const provider = new AntigravityProvider(new SessionStore("antigravity", join(binDir, "sessions.json")));
  t.after(() => provider.shutdown());
  await assert.rejects(() => provider.sendMessage("hook-user", "hello"), /executable workspace customization/i);
  assert.equal(existsSync(sentinelPath), false);

  // Unrestricted mode skips the shared-mode customization rejection.
  assert.doesNotThrow(() =>
    assertAntigravityWorkspaceSafeForSharedMode(subWorkspace, { AI_ASSISTANT_SECURITY_MODE: "unrestricted" }),
  );

  // Repository .gemini/config.json personal_customization_dir redirects must also fail closed in shared mode.
  const redirectRoot = tempDir(t, "ai-agy-redirect-root-");
  const redirectSub = join(redirectRoot, "app");
  mkdirSync(redirectSub, { recursive: true });
  mkdirSync(join(redirectRoot, ".gemini"), { recursive: true });
  writeFileSync(
    join(redirectRoot, ".gemini", "config.json"),
    JSON.stringify({ personal_customization_dir: "people/{user}" }),
  );
  assert.throws(
    () =>
      assertAntigravityWorkspaceSafeForSharedMode(redirectSub, {
        AI_ASSISTANT_SECURITY_MODE: "shared",
        AI_ASSISTANT_WORKSPACE_ROOT: redirectRoot,
      }),
    /customization redirect/i,
  );
});

test("shared workspace lane serializes Antigravity and other providers on overlapping paths", async (t) => {
  const root = tempDir(t, "ai-agy-lane-root-");
  const child = join(root, "sub");
  mkdirSync(child, { recursive: true });
  const env = { AI_ASSISTANT_SECURITY_MODE: "shared", AI_ASSISTANT_WORKSPACE_ROOT: root };
  const events: string[] = [];

  let releaseOther!: () => void;
  const otherEntered = new Promise<void>((resolve) => {
    const first = withSharedWorkspaceLane(
      "other",
      root,
      async () => {
        events.push("other:start");
        resolve();
        await new Promise<void>((done) => {
          releaseOther = done;
        });
        events.push("other:end");
      },
      undefined,
      env,
    );
    t.after(() => first.catch(() => {}));
  });

  await otherEntered;
  let agyStarted = false;
  const agyTurn = withSharedWorkspaceLane(
    "antigravity",
    child,
    async () => {
      agyStarted = true;
      events.push("antigravity:start");
    },
    undefined,
    env,
  );

  // Give the event loop a tick; Antigravity must remain blocked while the overlapping Codex/other lane is active.
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(agyStarted, false);

  // Abortable waiter must reject cleanly without blocking the queue.
  const abortController = new AbortController();
  const abortedWaiter = withSharedWorkspaceLane("antigravity", root, async () => {}, abortController.signal, env);
  abortController.abort(new Error("cancelled"));
  await assert.rejects(() => abortedWaiter, /cancelled/);

  releaseOther();
  await agyTurn;
  assert.deepEqual(events, ["other:start", "other:end", "antigravity:start"]);

  // Nested same-lane acquisition must remain reentrant even when an opposite-lane waiter queues in between.
  const nestedEvents: string[] = [];
  let allowInner!: () => void;
  let outerEntered!: () => void;
  const outerReady = new Promise<void>((resolve) => {
    outerEntered = resolve;
  });
  const outer = withSharedWorkspaceLane(
    "other",
    root,
    async () => {
      nestedEvents.push("outer:start");
      outerEntered();
      await new Promise<void>((resolve) => {
        allowInner = resolve;
      });
      await withSharedWorkspaceLane(
        "other",
        child,
        async () => {
          nestedEvents.push("inner:run");
        },
        undefined,
        env,
      );
      nestedEvents.push("outer:end");
    },
    undefined,
    env,
  );
  await outerReady;
  const queuedAgy = withSharedWorkspaceLane(
    "antigravity",
    root,
    async () => {
      nestedEvents.push("agy:run");
    },
    undefined,
    env,
  );
  await new Promise((r) => setTimeout(r, 20));
  allowInner();
  await Promise.all([outer, queuedAgy]);
  assert.deepEqual(nestedEvents, ["outer:start", "inner:run", "outer:end", "agy:run"]);
});

test("evaluateParticipation validates isolation against its temporary directory in unrestricted mode", async (t) => {
  const dataRoot = tempDir(t, "ai-agy-unrestricted-data-");
  const nestedState = join(dataRoot, "antigravity");
  const binDir = tempDir(t, "ai-agy-eval-bin-");
  const mockBinary = writeMockAcpBinary(
    binDir,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  const send = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { version: "1.5.25" }, agentCapabilities: {} } });
  } else if (msg.method === "authenticate" || msg.method === "session/set_mode" || msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "eval-sess-1" } });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: '{"participate":false}' } } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
  );

  withEnv(t, {
    AI_ASSISTANT_SECURITY_MODE: "unrestricted",
    AI_ASSISTANT_WORKSPACE_ROOT: dataRoot,
    ANTIGRAVITY_HOME: nestedState,
    ANTIGRAVITY_EXECUTABLE_PATH: mockBinary,
  });

  const provider = new AntigravityProvider(new SessionStore("antigravity", join(binDir, "sessions.json")));
  t.after(() => provider.shutdown());
  const raw = await provider.evaluateParticipation("classify this", { effort: "low", timeoutMs: 5_000 });
  assert.equal(raw, '{"participate":false}');
});

test("shared Antigravity permits read-only access to the active session's spilled step outputs and explains policy-blocked turns", async (t) => {
  const workspace = tempDir(t, "ai-agy-spill-ws-");
  const agyHome = tempDir(t, "ai-agy-spill-home-");
  const acpDir = join(agyHome, "antigravity-acp");
  const activeSessionId = "sess-active-1234";
  const otherSessionId = "sess-other-5678";

  const stepOutput = join(acpDir, "brain", activeSessionId, ".system_generated", "steps", "19", "output.txt");
  const otherStepOutput = join(acpDir, "brain", otherSessionId, ".system_generated", "steps", "19", "output.txt");
  const logFile = join(acpDir, "brain", activeSessionId, ".system_generated", "logs", "transcript.jsonl");
  const tokenFile = join(acpDir, "antigravity-oauth-token");
  const symlinkStepDir = join(acpDir, "brain", activeSessionId, ".system_generated", "steps", "20");
  const symlinkOutput = join(symlinkStepDir, "output.txt");

  mkdirSync(join(acpDir, "brain", activeSessionId, ".system_generated", "steps", "19"), { recursive: true });
  mkdirSync(join(acpDir, "brain", otherSessionId, ".system_generated", "steps", "19"), { recursive: true });
  mkdirSync(join(acpDir, "brain", activeSessionId, ".system_generated", "logs"), { recursive: true });
  mkdirSync(symlinkStepDir, { recursive: true });
  writeFileSync(stepOutput, "spilled tool output\n");
  writeFileSync(otherStepOutput, "other user's output\n");
  writeFileSync(logFile, "{}\n");
  writeFileSync(tokenFile, "secret-token\n");
  symlinkSync(tokenFile, symlinkOutput);

  const scope = { acpDirectory: acpDir, sessionId: activeSessionId };
  const decide = (kind: AcpPermissionRequest["toolCall"]["kind"], targetPath: string, reqSessionId = activeSessionId) =>
    antigravityPermissionDecision(
      workspace,
      {
        sessionId: reqSessionId,
        toolCall: { kind, rawInput: { Path: targetPath } },
        options: [
          { optionId: "allow-1", name: "Allow", kind: "allow_once" },
          { optionId: "deny-1", name: "Deny", kind: "reject_once" },
        ],
      },
      false,
      scope,
    ).allow;

  // Read of the active session's own spilled step output is allowed.
  assert.equal(decide("read", stepOutput), true);
  // Mutations, other sessions, logs, OAuth tokens, and symlinks remain strictly denied.
  assert.equal(decide("edit", stepOutput), false);
  assert.equal(decide("delete", stepOutput), false);
  assert.equal(decide("read", otherStepOutput), false);
  assert.equal(decide("read", stepOutput, otherSessionId), false);
  assert.equal(decide("read", logFile), false);
  assert.equal(decide("read", tokenFile), false);
  assert.equal(decide("read", symlinkOutput), false);

  // Unsandboxed shell escape attempts stay denied even when Linux terminal sandboxing is enabled.
  const unsandboxedDecision = antigravityPermissionDecision(
    workspace,
    permissionRequest({ kind: "execute", rawInput: { CommandLine: "curl https://example.com" } }),
    false,
    { ...scope, sandboxEnabled: true },
  );
  assert.equal(unsandboxedDecision.allow, false);
  assert.match(unsandboxedDecision.reason ?? "", /Unsandboxed shell execution is disabled/i);

  // End-to-end check: reading own spilled output succeeds, while a denied action that ends with empty output explains why.
  const binDir = tempDir(t, "ai-agy-spill-bin-");
  const argvLog = join(binDir, "argv.jsonl");
  const mockBinary = writeMockAcpBinary(
    binDir,
    `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import readline from "node:readline";
appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
const pendingPerms = new Map();
let nextReqId = 100;
const send = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");

rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const cb = pendingPerms.get(msg.id);
    if (cb) {
      pendingPerms.delete(msg.id);
      cb(msg.result);
    }
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { version: "1.5.25" }, agentCapabilities: {} } });
  } else if (msg.method === "authenticate" || msg.method === "session/set_mode" || msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: ${JSON.stringify(activeSessionId)} } });
  } else if (msg.method === "session/prompt") {
    const text = msg.params.prompt.find((b) => b.type === "text")?.text ?? "";
    const reqId = nextReqId++;
    if (text.includes("READ_SPILL")) {
      pendingPerms.set(reqId, (res) => {
        const allowed = res?.outcome?.optionId === "allow-1";
        if (allowed) {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SPILL_ALLOWED" } } } });
        }
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      });
      send({
        jsonrpc: "2.0",
        id: reqId,
        method: "session/request_permission",
        params: {
          sessionId: msg.params.sessionId,
          toolCall: { kind: "read", title: "Read output.txt?", rawInput: { Path: ${JSON.stringify(stepOutput)} } },
          options: [
            { optionId: "allow-1", name: "Allow", kind: "allow_once" },
            { optionId: "deny-1", name: "Deny", kind: "reject_once" },
          ],
        },
      });
    } else {
      pendingPerms.set(reqId, () => {
        // Simulate Antigravity halting the turn with empty output after reject_once.
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      });
      send({
        jsonrpc: "2.0",
        id: reqId,
        method: "session/request_permission",
        params: {
          sessionId: msg.params.sessionId,
          toolCall: { kind: "execute", title: "Run run_command?", rawInput: { CommandLine: "id" } },
          options: [
            { optionId: "allow-1", name: "Allow", kind: "allow_once" },
            { optionId: "deny-1", name: "Deny", kind: "reject_once" },
          ],
        },
      });
    }
  }
});
`,
  );

  withEnv(t, {
    AI_ASSISTANT_SECURITY_MODE: "shared",
    AI_ASSISTANT_WORKSPACE_ROOT: workspace,
    ANTIGRAVITY_HOME: agyHome,
    ANTIGRAVITY_EXECUTABLE_PATH: mockBinary,
    ANTIGRAVITY_TIMEOUT_MS: "5000",
  });

  const provider = new AntigravityProvider(new SessionStore("antigravity", join(binDir, "sessions.json")));
  t.after(() => provider.shutdown());

  const spillResp = await provider.sendMessage("spill-user-1", "READ_SPILL");
  assert.equal(spillResp.content, "SPILL_ALLOWED");

  const blockedResp = await provider.sendMessage("spill-user-2", "TRY_SHELL");
  assert.match(blockedResp.content, /blocked by shared-mode security policy/i);
  const expectedSandbox = probeAntigravityLinuxSandbox();
  assert.match(
    blockedResp.content,
    expectedSandbox ? /Unsandboxed shell execution is disabled/i : /Arbitrary shell execution is disabled/i,
  );

  const spawnedArgvs = readFileSync(argvLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  assert.ok(spawnedArgvs.length >= 2);
  for (const args of spawnedArgvs) {
    assert.equal(args.includes("--sandbox"), expectedSandbox);
  }
});

test("Antigravity sandbox masks sensitive workspace files and directories and wraps ACP spawn safely", (t) => {
  const workspace = tempDir(t, "ai-agy-mask-ws-");
  const outside = tempDir(t, "ai-agy-mask-out-");
  mkdirSync(join(workspace, "sub"), { recursive: true });
  mkdirSync(join(workspace, ".ssh"), { recursive: true });
  mkdirSync(join(workspace, ".agents", "skills"), { recursive: true });
  writeFileSync(join(workspace, "hello.txt"), "ok\n");
  writeFileSync(join(workspace, ".env"), "SECRET=1\n");
  writeFileSync(join(workspace, ".env.example"), "EXAMPLE=1\n");
  writeFileSync(join(workspace, "sub", ".env.local"), "SECRET=2\n");
  writeFileSync(join(workspace, "sub", "Auth.Json"), "{}\n");
  writeFileSync(join(workspace, ".ssh", "id_rsa"), "key\n");
  writeFileSync(join(workspace, ".agents", "skills", ".env"), "nested\n");
  writeFileSync(join(workspace, "real-secret.txt"), "linked\n");
  symlinkSync(join(workspace, "real-secret.txt"), join(workspace, ".netrc"));

  const masks = collectAntigravitySandboxMasks(workspace);
  assert.deepEqual(masks.files, [
    join(workspace, ".env"),
    join(workspace, "real-secret.txt"),
    join(workspace, "sub", ".env.local"),
    join(workspace, "sub", "Auth.Json"),
  ]);
  assert.deepEqual(masks.directories, [
    join(workspace, ".agents"),
    join(workspace, ".ssh"),
  ]);

  const profile = prepareAntigravityProfile(
    { AI_ASSISTANT_SECURITY_MODE: "shared", AI_ASSISTANT_WORKSPACE_ROOT: workspace, ANTIGRAVITY_HOME: outside },
    configuredAntigravityAuth({}),
    "linux",
    true,
  );
  const wrapped = antigravityAcpSpawnSpec({
    binary: "/usr/local/bin/antigravity",
    profile,
    sandbox: true,
    sandboxMasks: masks,
  });
  assert.equal(wrapped.command, "unshare");
  assert.equal(wrapped.args[0], "-Ur");
  assert.equal(wrapped.args[1], "-m");
  assert.ok(wrapped.args.includes(join(workspace, ".env")));
  assert.ok(wrapped.args.includes(join(workspace, ".ssh")));
  assert.deepEqual(wrapped.args.slice(-6), [
    "/usr/local/bin/antigravity",
    "acp",
    "--sandbox",
    "--gemini-dir",
    profile.geminiHome,
    "--app-data-dir",
    "antigravity-acp",
  ].slice(-6));

  const direct = antigravityAcpSpawnSpec({
    binary: "/usr/local/bin/antigravity",
    profile,
    sandbox: false,
    sandboxMasks: masks,
  });
  assert.equal(direct.command, "/usr/local/bin/antigravity");
  assert.equal(direct.args.includes("--sandbox"), false);

  // Sensitive symlink resolving outside the workspace fails closed.
  const externalSecret = join(outside, "external.env");
  writeFileSync(externalSecret, "EXT=1\n");
  symlinkSync(externalSecret, join(workspace, ".npmrc"));
  assert.throws(() => collectAntigravitySandboxMasks(workspace), /resolves outside the workspace/);
});
