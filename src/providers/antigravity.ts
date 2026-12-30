import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SessionStore } from "../common/sessionStore.js";
import { resolveSessionContext, withContextTurn } from "../common/sessionContext.js";
import { captureAgentArtifacts, withArtifactOutputPrompt } from "../common/agentResponse.js";
import { ArtifactToolSessions, artifactInputPrompt } from "../common/artifactToolBridge.js";
import { RulesetToolSessions, rulesetToolPrompt } from "../common/rulesetToolBridge.js";
import type { RulesetTools } from "../common/rulesetTools.js";
import { GitHubContributionSessions, githubContributionPrompt } from "../common/githubContributionToolBridge.js";
import { configuredMilliseconds, providerTimeout, startProgressUpdates } from "../common/runLifecycle.js";
import {
  configuredSecurityMode,
  ensureProviderWorkingDirectory,
  resolveConfiguredWorkspace,
  withSharedWorkspaceLane,
  type SecurityMode,
} from "../common/providerSecurity.js";
import {
  AntigravityAcpClient,
  antigravityAppendsSystemPrompt,
  antigravityAuthConfigIssue,
  antigravityEnvironment,
  antigravityPermissionDecision,
  assertAntigravityWorkspaceSafeForSharedMode,
  collectAntigravitySandboxMasks,
  configuredAntigravityAuth,
  extractAntigravityModelOptions,
  extractAntigravityThinkingConfig,
  flattenSelectOptionItems,
  isAntigravityMissingOrBrokenSessionError,
  isAntigravitySignInRequiredError,
  normalizeAcpConfigOptions,
  prepareAntigravityProfile,
  readAntigravityLastStepIndex,
  readAntigravityTranscriptHistory,
  readAntigravityTurnFailure,
  removeAntigravitySessionFiles,
  resolveAntigravityBinary,
  resolveAntigravityHome,
  selectAntigravityPermissionResponse,
  type AcpConfigOption,
  type AcpMcpServerSpec,
  type AcpPromptBlock,
  type AcpSessionSetupResult,
} from "./antigravityAcp.js";
import {
  RunTimeoutError,
  UnsupportedError,
  type AgentInfo,
  type AgentResponse,
  type CompactResult,
  type HistoryEvent,
  type McpServerStatus,
  type ModelInfo,
  type PlanInfo,
  type Provider,
  type SendAttachment,
  type SendMessageOptions,
  type SessionMode,
  type StatusInfo,
} from "./types.js";

function readPackageVersion(): string {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  for (const relative of ["../../package.json", "../../../package.json"]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.resolve(dir, relative), "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) return parsed.version.trim();
    } catch {
      // Check next candidate layout (src/ vs dist/src/).
    }
  }
  return "0.0.0";
}

const PACKAGE_VERSION = readPackageVersion();

const DEFAULT_ANTIGRAVITY_MODEL = "gemini-4-neon";
const DEFAULT_ANTIGRAVITY_PARTICIPATION_MODEL = "gemini-4-carbon";
export const ANTIGRAVITY_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export type AntigravityEffort = (typeof ANTIGRAVITY_EFFORTS)[number];
const DEFAULT_ANTIGRAVITY_EFFORT: AntigravityEffort = "high";

const MAX_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 50 * 1024 * 1024;

export const ANTIGRAVITY_SHARED_SANDBOX_INSTRUCTIONS = [
  "In this shared session, terminal commands run automatically inside an isolated read-only, offline Linux sandbox that can read workspace files and this session's spilled step outputs, with writable scratch under /tmp.",
  "Never request unsandboxed shell execution, native URL fetches, recursive workspace search, or subagents—those are blocked by shared-mode policy and will abort the turn.",
  "Use host MCP tools for web access, Discord history, attachments, or GitHub contributions, and file editing tools for workspace edits.",
].join(" ");

export const ANTIGRAVITY_SHARED_NO_SHELL_INSTRUCTIONS = [
  "In this shared session, shell execution (run_command), native URL fetches, recursive workspace search, and subagents are disabled and attempting them will abort the turn.",
  "Use read_file (including for spilled step outputs), file editing tools, and host MCP tools instead.",
].join(" ");

/** Appends Antigravity-specific shared-mode tool guidance without modifying unrestricted sessions. */
export function antigravitySharedSystemPrompt(
  basePrompt: string,
  securityMode: SecurityMode,
  sandboxEnabled: boolean,
): string {
  if (securityMode !== "shared") return basePrompt;
  const note = sandboxEnabled
    ? ANTIGRAVITY_SHARED_SANDBOX_INSTRUCTIONS
    : ANTIGRAVITY_SHARED_NO_SHELL_INSTRUCTIONS;
  return basePrompt ? `${basePrompt}\n\n${note}` : note;
}

function configuredAntigravityModel(): string {
  return process.env.ANTIGRAVITY_MODEL?.trim() || DEFAULT_ANTIGRAVITY_MODEL;
}

export function parseAntigravityEffort(value: string): AntigravityEffort {
  const effort = ANTIGRAVITY_EFFORTS.find((level) => level === value.trim().toLowerCase());
  if (!effort) {
    throw new Error(`Invalid Antigravity reasoning effort: ${value} (expected ${ANTIGRAVITY_EFFORTS.join(", ")})`);
  }
  return effort;
}

function configuredAntigravityEffort(): AntigravityEffort {
  const configured = process.env.ANTIGRAVITY_REASONING_EFFORT?.trim();
  return configured ? parseAntigravityEffort(configured) : DEFAULT_ANTIGRAVITY_EFFORT;
}

function imageMimeType(bytes: Buffer, filePath: string): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  switch (path.extname(filePath).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".bmp":
      return "image/bmp";
    default:
      return undefined;
  }
}

function buildPromptBlocks(text: string, attachments: readonly SendAttachment[], supportsImages: boolean): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = [{ type: "text", text }];
  if (!supportsImages) return blocks;

  let totalBytes = 0;
  for (const attachment of attachments) {
    if (attachment.kind !== "image") continue;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(attachment.path);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMAGE_ATTACHMENT_BYTES) continue;
    if (totalBytes + stat.size > MAX_TOTAL_IMAGE_BYTES) continue;
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(attachment.path);
    } catch {
      continue;
    }
    if (bytes.length > MAX_IMAGE_ATTACHMENT_BYTES || totalBytes + bytes.length > MAX_TOTAL_IMAGE_BYTES) continue;
    const mimeType = imageMimeType(bytes, attachment.path);
    if (!mimeType) continue;
    totalBytes += bytes.length;
    blocks.push({ type: "image", data: bytes.toString("base64"), mimeType });
  }
  return blocks;
}

interface AntigravityTurnResult {
  sessionId: string;
  text: string;
}

/**
 * Session manager backed by Google's official Antigravity CLI over the Agent Client Protocol
 * (`antigravity acp --gemini-dir <profile> --app-data-dir antigravity-acp`), matching T3 Code's
 * integration. Each turn runs an ACP session (resuming the persisted native session ID) so
 * host system prompts, rulesets, and per-turn MCP bridges stay fresh and isolated.
 */
export class AntigravityProvider implements Provider {
  readonly name = "antigravity" as const;
  readonly displayName = "Antigravity";

  private readonly artifactTools = new ArtifactToolSessions();
  private readonly rulesetTools = new RulesetToolSessions();
  private readonly githubTools = new GitHubContributionSessions();
  private readonly histories = new Map<string, HistoryEvent[]>();
  private readonly workingDirOverrides = new Map<string, string>();
  private readonly modelOverrides = new Map<string, string>();
  private readonly effortOverrides = new Map<string, AntigravityEffort>();
  private readonly messageQueues = new Map<string, Promise<unknown>>();
  private readonly activeClients = new Set<AntigravityAcpClient>();

  constructor(private readonly store: SessionStore = new SessionStore("antigravity")) {}

  private workingDir(key: string): string {
    return this.workingDirOverrides.get(key) ?? ensureProviderWorkingDirectory();
  }

  private appendHistory(key: string, event: HistoryEvent): void {
    const history = this.histories.get(key) ?? [];
    history.push(event);
    this.histories.set(key, history.slice(-100));
  }

  async sendMessage(
    userId: string,
    prompt: string,
    imagePaths?: SendAttachment[],
    options?: SendMessageOptions,
  ): Promise<AgentResponse> {
    const tail = this.messageQueues.get(userId) ?? Promise.resolve();
    const next = tail.then(() => this.runTurn(userId, prompt, imagePaths, options));
    this.messageQueues.set(userId, next.catch(() => {}));
    return next;
  }

  private async runTurn(
    key: string,
    prompt: string,
    imagePaths: SendAttachment[] | undefined,
    options: SendMessageOptions | undefined,
  ): Promise<AgentResponse> {
    options?.signal?.throwIfAborted();
    const context = resolveSessionContext({
      transportContext: options?.transportContext,
      profile: options?.contextProfile,
      userInstructionContext: options?.userInstructionContext,
      sitesSupported: false,
    });
    const workingDirectory = this.workingDir(key);
    const timeoutMs = providerTimeout("ANTIGRAVITY_TIMEOUT_MS", options);
    this.appendHistory(key, { type: "user.message", data: { content: prompt } });

    const runWithRulesetTools = <T>(action: (rulesetRuntime?: RulesetTools) => Promise<T>) =>
      context.rulesetsEnabled ? this.rulesetTools.run(key, options, (runtime) => action(runtime)) : action();

    const response = await this.githubTools.run(key, options, context.githubContributionsEnabled, (githubRun) =>
      runWithRulesetTools((rulesetRuntime) =>
        captureAgentArtifacts(
          workingDirectory,
          (artifactRun) =>
            this.artifactTools.run(key, artifactRun, imagePaths, options, async (_runtime, staged) => {
              const withEnvelope = (text: string) => {
                const basePrompt = withArtifactOutputPrompt(
                  artifactInputPrompt(
                    withContextTurn(text, { userInstructionContext: options?.userInstructionContext }),
                    staged,
                  ),
                  artifactRun,
                  options?.transportContext,
                );
                return githubContributionPrompt(
                  rulesetRuntime ? rulesetToolPrompt(basePrompt, rulesetRuntime) : basePrompt,
                  githubRun,
                );
              };

              const mcpServers: AcpMcpServerSpec[] = [
                { name: "artifact_tools", config: await this.artifactTools.config(key, options?.transportContext) },
                ...(context.rulesetsEnabled
                  ? [{ name: "ruleset_tools", config: await this.rulesetTools.config(key) }]
                  : []),
                ...(context.githubContributionsEnabled
                  ? [{ name: "github_contributions", config: await this.githubTools.config(key) }]
                  : []),
              ];

              const turnParams = {
                workingDirectory,
                model: this.modelOverrides.get(key) ?? configuredAntigravityModel(),
                effort: this.effortOverrides.get(key) ?? configuredAntigravityEffort(),
                systemPrompt: context.systemPrompt,
                mcpServers,
                attachments: staged,
                githubEnabled: context.githubContributionsEnabled,
              };

              const stopProgress = startProgressUpdates(options);
              try {
                const resume = this.store.get(key);
                let turn: AntigravityTurnResult;
                try {
                  turn = await this.executeAcpTurn(withEnvelope(prompt), { ...turnParams, resume }, timeoutMs, options?.signal);
                } catch (error) {
                  if (!resume || !isAntigravityMissingOrBrokenSessionError(error)) throw error;
                  console.warn(`[AntigravityProvider] Session ${resume} for ${key} is unavailable; starting a new one.`);
                  this.store.delete(key);
                  turn = await this.executeAcpTurn(
                    withEnvelope(options?.onSessionRecovery?.() ?? prompt),
                    turnParams,
                    timeoutMs,
                    options?.signal,
                  );
                }
                options?.signal?.throwIfAborted();
                this.store.set(key, turn.sessionId, context.applied);
                return turn.text || (options?.transportContext?.attachments ? "" : "(no response)");
              } finally {
                stopProgress();
              }
            }),
          Boolean(options?.transportContext?.attachments),
        ),
      ),
    );

    this.appendHistory(key, { type: "assistant.message", data: { content: response.content } });
    return response;
  }

  private async applyModelAndEffort(
    client: AntigravityAcpClient,
    sessionId: string,
    setup: AcpSessionSetupResult,
    requestedModel: string,
    requestedEffort: AntigravityEffort,
    observedOptions: () => AcpConfigOption[],
  ): Promise<void> {
    let configOptions = normalizeAcpConfigOptions(setup.configOptions);
    if (configOptions.length === 0) configOptions = observedOptions();

    const modelOption = configOptions.find((opt) => opt.id === "model" || opt.category === "model");
    const availableModels = extractAntigravityModelOptions(configOptions, setup.models);
    const currentModel =
      typeof modelOption?.currentValue === "string" ? modelOption.currentValue : setup.models?.currentModelId;

    if (requestedModel && requestedModel !== "antigravity-default" && requestedModel !== currentModel) {
      if (availableModels.length > 0 && !availableModels.some((item) => item.id === requestedModel)) {
        const legacyFamily = availableModels
          .map((item) => item.id)
          .filter((family) => requestedModel.startsWith(`${family}-`))
          .sort((a, b) => b.length - a.length)[0];
        if (!legacyFamily) {
          throw new Error(
            `Antigravity model '${requestedModel}' is unavailable for this account. Available: ${availableModels.map((m) => m.id).join(", ")}`,
          );
        }
      }
      if (modelOption) {
        const updated = await client.setConfigOption(sessionId, modelOption.id, requestedModel);
        if (updated.length > 0) configOptions = updated;
      } else {
        await client.setModel(sessionId, requestedModel);
      }
    }

    const latestOptions = observedOptions().length > 0 ? observedOptions() : configOptions;
    const thinking = extractAntigravityThinkingConfig(latestOptions);
    if (thinking && thinking.currentValue !== requestedEffort) {
      const allowed = flattenSelectOptionItems(thinking).map((item) => item.value);
      if (allowed.includes(requestedEffort)) {
        await client.setConfigOption(sessionId, thinking.id, requestedEffort);
      }
    }
  }

  private async executeAcpTurn(
    promptText: string,
    params: {
      workingDirectory: string;
      model: string;
      effort: AntigravityEffort;
      systemPrompt: string;
      mcpServers: readonly AcpMcpServerSpec[];
      attachments: readonly SendAttachment[];
      githubEnabled: boolean;
      resume?: string;
    },
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<AntigravityTurnResult> {
    return withSharedWorkspaceLane(
      "antigravity",
      params.workingDirectory,
      () => this.executeAcpTurnInLane(promptText, params, timeoutMs, signal),
      signal,
    );
  }

  private async executeAcpTurnInLane(
    promptText: string,
    params: {
      workingDirectory: string;
      model: string;
      effort: AntigravityEffort;
      systemPrompt: string;
      mcpServers: readonly AcpMcpServerSpec[];
      attachments: readonly SendAttachment[];
      githubEnabled: boolean;
      resume?: string;
    },
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<AntigravityTurnResult> {
    signal?.throwIfAborted();
    const auth = configuredAntigravityAuth();
    const configIssue = antigravityAuthConfigIssue(auth);
    if (configIssue) throw new Error(configIssue);

    const securityMode = configuredSecurityMode();
    assertAntigravityWorkspaceSafeForSharedMode(params.workingDirectory);
    const profile = prepareAntigravityProfile(process.env, auth);
    const sandboxMasks = profile.sandboxEnabled
      ? collectAntigravitySandboxMasks(params.workingDirectory)
      : undefined;
    const env = antigravityEnvironment(profile, process.env, auth);
    const binary = resolveAntigravityBinary();
    const effectiveSystemPrompt = antigravitySharedSystemPrompt(
      params.systemPrompt,
      securityMode,
      profile.sandboxEnabled,
    );

    let sessionId = params.resume;
    let outputText = "";
    let latestConfigOptions: AcpConfigOption[] = [];
    let lastDeniedReason: string | undefined;

    const client = new AntigravityAcpClient({
      binary,
      profile,
      auth,
      cwd: params.workingDirectory,
      env,
      sandbox: profile.sandboxEnabled,
      sandboxMasks,
      clientVersion: PACKAGE_VERSION,
      onPermissionRequest: (request) => {
        if (securityMode === "unrestricted") {
          return selectAntigravityPermissionResponse(request, true);
        }
        const decision = antigravityPermissionDecision(
          params.workingDirectory,
          request,
          params.githubEnabled,
          { acpDirectory: profile.acpDirectory, sessionId, sandboxEnabled: profile.sandboxEnabled },
        );
        if (!decision.allow) {
          lastDeniedReason = decision.reason ?? "This capability is not enabled for shared sessions.";
          console.warn(
            `[AntigravityProvider] Denied shared-mode permission (${request.toolCall.kind ?? "unknown"} / ${request.toolCall.title ?? "untitled"}): ${lastDeniedReason}`,
          );
        }
        return selectAntigravityPermissionResponse(request, decision.allow);
      },
      onSessionUpdate: (notification) => {
        if (sessionId && notification.sessionId && notification.sessionId !== sessionId) return;
        const { update } = notification;
        if (update.sessionUpdate === "config_option_update") {
          latestConfigOptions = normalizeAcpConfigOptions(update.configOptions);
          return;
        }
        if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
          outputText += update.content.text;
        }
      },
    });

    this.activeClients.add(client);
    const cancellationGraceMs = configuredMilliseconds("AI_CANCELLATION_GRACE_MS", 5_000);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onAbort = () => {
      if (sessionId) client.cancel(sessionId);
      void client.close();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const runWork = async (): Promise<AntigravityTurnResult> => {
      const init = await client.initialize();
      await client.authenticate();

      let setup: AcpSessionSetupResult;
      if (params.resume) {
        setup = await client.resumeSession({
          sessionId: params.resume,
          cwd: params.workingDirectory,
          mcpServers: params.mcpServers,
          systemPrompt: effectiveSystemPrompt,
          init,
        });
        sessionId = params.resume;
      } else {
        const created = await client.createSession({
          cwd: params.workingDirectory,
          mcpServers: params.mcpServers,
          systemPrompt: effectiveSystemPrompt,
          init,
        });
        setup = created;
        sessionId = created.sessionId;
      }

      await client.setMode(sessionId, "default");
      await this.applyModelAndEffort(client, sessionId, setup, params.model, params.effort, () => latestConfigOptions);

      const finalText =
        effectiveSystemPrompt && !antigravityAppendsSystemPrompt(init)
          ? `${effectiveSystemPrompt}\n\n${promptText}`
          : promptText;
      const blocks = buildPromptBlocks(
        finalText,
        params.attachments,
        init.agentCapabilities?.promptCapabilities?.image === true,
      );

      const startStepIndex = readAntigravityLastStepIndex(profile.geminiHome, sessionId);
      const promptResult = await client.prompt(sessionId, blocks);
      if (promptResult.stopReason === "cancelled") {
        throw signal?.aborted ? (signal.reason ?? new Error("Antigravity turn was cancelled.")) : new Error("Antigravity turn was cancelled.");
      }
      const turnFailure = readAntigravityTurnFailure(profile.geminiHome, sessionId, startStepIndex, promptResult.stopReason);
      if (turnFailure) throw turnFailure;
      const text = outputText.trim();
      if (!text && lastDeniedReason) {
        return {
          sessionId,
          text: `Stopped because a requested action was blocked by shared-mode security policy: ${lastDeniedReason}`,
        };
      }
      return { sessionId, text };
    };

    const running = runWork();
    running.catch(() => {});

    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve("timeout");
      }, timeoutMs);
    });

    try {
      const outcome = await Promise.race([running, timeoutPromise]);
      if (outcome !== "timeout") return outcome;
      if (sessionId) client.cancel(sessionId);
      const settled = running.then(
        () => true,
        () => true,
      );
      const cancelled = await Promise.race([
        settled,
        new Promise<false>((resolve) => setTimeout(() => resolve(false), cancellationGraceMs)),
      ]);
      throw new RunTimeoutError(this.displayName, timeoutMs, cancelled);
    } catch (error) {
      if (signal?.aborted && !timedOut && !(error instanceof RunTimeoutError)) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Antigravity turn was cancelled.");
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      this.activeClients.delete(client);
      await client.close();
    }
  }

  /** Isolated classification: no tools, no MCP servers, no persisted session, temporary workspace. */
  async evaluateParticipation(
    prompt: string,
    options: { model?: string; effort: "none" | "low"; timeoutMs: number },
  ): Promise<string> {
    const auth = configuredAntigravityAuth();
    const configIssue = antigravityAuthConfigIssue(auth);
    if (configIssue) throw new Error(configIssue);

    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-assistant-agy-classify-"));
    const explicitHome = process.env.ANTIGRAVITY_HOME?.trim();
    const sharedSource = {
      ...process.env,
      AI_ASSISTANT_SECURITY_MODE: "shared",
      AI_ASSISTANT_WORKSPACE_ROOT: cwd,
      ...(explicitHome ? { ANTIGRAVITY_HOME: path.resolve(explicitHome) } : {}),
    };

    let profile: ReturnType<typeof prepareAntigravityProfile> | undefined;
    let client: AntigravityAcpClient | undefined;
    let sessionId: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      profile = prepareAntigravityProfile(sharedSource, auth);
      const env = antigravityEnvironment(profile, sharedSource, auth);
      const binary = resolveAntigravityBinary();

      let outputText = "";
      let latestConfigOptions: AcpConfigOption[] = [];
      let rejectTool!: (error: Error) => void;
      const toolRejected = new Promise<never>((_resolve, reject) => {
        rejectTool = reject;
      });

      const acpClient = new AntigravityAcpClient({
        binary,
        profile,
        auth,
        cwd,
        env,
        clientVersion: PACKAGE_VERSION,
        onPermissionRequest: () => {
          rejectTool(new Error("Antigravity participation evaluator requested tool permission."));
          return { outcome: { outcome: "cancelled" } };
        },
        onSessionUpdate: (notification) => {
          if (sessionId && notification.sessionId && notification.sessionId !== sessionId) return;
          const { update } = notification;
          if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
            rejectTool(new Error("Antigravity participation evaluator attempted tool work."));
            return;
          }
          if (update.sessionUpdate === "config_option_update") {
            latestConfigOptions = normalizeAcpConfigOptions(update.configOptions);
            return;
          }
          if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
            outputText += update.content.text;
          }
        },
      });
      client = acpClient;
      this.activeClients.add(acpClient);

      const timedOut = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Participation evaluator timed out.")), options.timeoutMs);
      });

      const run = async (): Promise<string> => {
        const init = await acpClient.initialize();
        await acpClient.authenticate();
        const systemPrompt =
          "Classify the supplied conversation using the supplied policy. Do not use tools, read or write files, run commands, or ask questions. Return only the decision JSON.";
        const created = await acpClient.createSession({ cwd, mcpServers: [], systemPrompt, init });
        sessionId = created.sessionId;
        await acpClient.setMode(sessionId, "default");

        const requestedModel =
          options.model ?? process.env.ANTIGRAVITY_PARTICIPATION_MODEL?.trim() ?? DEFAULT_ANTIGRAVITY_PARTICIPATION_MODEL;
        const availableModels = extractAntigravityModelOptions(
          normalizeAcpConfigOptions(created.configOptions),
          created.models,
        );
        const selectedModel =
          availableModels.length === 0 || availableModels.some((item) => item.id === requestedModel)
            ? requestedModel
            : configuredAntigravityModel();
        await this.applyModelAndEffort(acpClient, sessionId, created, selectedModel, "low", () => latestConfigOptions);

        const finalPrompt = antigravityAppendsSystemPrompt(init) ? prompt : `${systemPrompt}\n\n${prompt}`;
        const result = await acpClient.prompt(sessionId, [{ type: "text", text: finalPrompt }]);
        if (result.stopReason === "cancelled" || result.stopReason === "refusal") {
          throw new Error(`Antigravity participation evaluator stopped (${result.stopReason}).`);
        }
        return outputText.trim();
      };

      const running = run();
      running.catch(() => {});
      return await Promise.race([running, toolRejected, timedOut]);
    } finally {
      clearTimeout(timer);
      if (client) {
        if (sessionId) client.cancel(sessionId);
        this.activeClients.delete(client);
        await client.close();
      }
      if (profile) removeAntigravitySessionFiles(profile.geminiHome, sessionId);
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }

  async getStatus(): Promise<StatusInfo> {
    let auth;
    try {
      auth = configuredAntigravityAuth();
    } catch (error) {
      return {
        status: {},
        authStatus: {
          isAuthenticated: false,
          statusMessage: error instanceof Error ? error.message : String(error),
        },
      };
    }

    const configIssue = antigravityAuthConfigIssue(auth);
    const binary = resolveAntigravityBinary();
    const profile = prepareAntigravityProfile(process.env, auth);
    const env = antigravityEnvironment(profile, process.env, auth);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-assistant-agy-status-"));
    const loginHint =
      auth.authMethod === "oauth-personal" || auth.authMethod === "oauth-business"
        ? `Run \`antigravity acp --gemini-dir ${profile.geminiHome} --app-data-dir antigravity-acp --login\` to sign in.`
        : configIssue ?? "Check Antigravity authentication environment variables.";

    const client = new AntigravityAcpClient({
      binary,
      profile,
      auth,
      cwd,
      env,
      clientVersion: PACKAGE_VERSION,
      onPermissionRequest: () => ({ outcome: { outcome: "cancelled" } }),
    });
    this.activeClients.add(client);
    try {
      const init = await client.initialize();
      const version = `Antigravity ${init.agentInfo?.version ?? "unknown"}`;
      if (configIssue) {
        return {
          status: { version },
          authStatus: { isAuthenticated: false, authType: auth.authMethod, host: "local", statusMessage: configIssue },
        };
      }
      if ((auth.authMethod === "oauth-personal" || auth.authMethod === "oauth-business") && !fs.existsSync(profile.tokenPath)) {
        return {
          status: { version },
          authStatus: { isAuthenticated: false, authType: auth.authMethod, host: "local", statusMessage: loginHint },
        };
      }
      try {
        await client.authenticate();
        return {
          status: { version },
          authStatus: { isAuthenticated: true, authType: auth.authMethod, host: "local" },
        };
      } catch (error) {
        return {
          status: { version },
          authStatus: {
            isAuthenticated: false,
            authType: auth.authMethod,
            host: "local",
            statusMessage: isAntigravitySignInRequiredError(error)
              ? loginHint
              : error instanceof Error
                ? error.message
                : String(error),
          },
        };
      }
    } catch (error) {
      return {
        status: {},
        authStatus: {
          isAuthenticated: false,
          authType: auth.authMethod,
          host: "local",
          statusMessage: `Antigravity ACP is unavailable: ${error instanceof Error ? error.message : String(error)}`,
        },
      };
    } finally {
      this.activeClients.delete(client);
      await client.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }

  async getHistory(userId: string): Promise<HistoryEvent[] | null> {
    const sessionId = this.store.get(userId);
    if (!sessionId) return null;
    const nativeHistory = readAntigravityTranscriptHistory(resolveAntigravityHome(), sessionId);
    if (nativeHistory && nativeHistory.length > 0) return nativeHistory;
    return this.histories.get(userId) ?? [];
  }

  async listModels(): Promise<ModelInfo[]> {
    const auth = configuredAntigravityAuth();
    const configIssue = antigravityAuthConfigIssue(auth);
    if (configIssue) throw new Error(configIssue);

    const profile = prepareAntigravityProfile(process.env, auth);
    const env = antigravityEnvironment(profile, process.env, auth);
    const binary = resolveAntigravityBinary();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-assistant-agy-models-"));

    let sessionId: string | undefined;
    let observedOptions: AcpConfigOption[] = [];
    const client = new AntigravityAcpClient({
      binary,
      profile,
      auth,
      cwd,
      env,
      clientVersion: PACKAGE_VERSION,
      onPermissionRequest: () => ({ outcome: { outcome: "cancelled" } }),
      onSessionUpdate: (notification) => {
        if (notification.update.sessionUpdate === "config_option_update") {
          observedOptions = normalizeAcpConfigOptions(notification.update.configOptions);
        }
      },
    });
    this.activeClients.add(client);
    try {
      const init = await client.initialize();
      await client.authenticate();
      const created = await client.createSession({ cwd, mcpServers: [], init });
      sessionId = created.sessionId;
      const configOptions = normalizeAcpConfigOptions(created.configOptions);
      return extractAntigravityModelOptions(
        configOptions.length > 0 ? configOptions : observedOptions,
        created.models,
      );
    } finally {
      this.activeClients.delete(client);
      await client.close();
      removeAntigravitySessionFiles(profile.geminiHome, sessionId);
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }

  async setModel(userId: string, model: string): Promise<void> {
    this.modelOverrides.set(userId, model);
  }

  async getCurrentModel(key: string): Promise<string | undefined> {
    return this.modelOverrides.get(key) ?? configuredAntigravityModel();
  }

  async listReasoningEfforts(): Promise<string[]> {
    return [...ANTIGRAVITY_EFFORTS];
  }

  async setReasoningEffort(key: string, effort: string): Promise<void> {
    this.effortOverrides.set(key, parseAntigravityEffort(effort));
  }

  async getCurrentReasoningEffort(key: string): Promise<string> {
    return this.effortOverrides.get(key) ?? configuredAntigravityEffort();
  }

  async listAgents(): Promise<AgentInfo[]> {
    throw new UnsupportedError(this.displayName, "custom agent listing");
  }

  async getCurrentAgent(): Promise<AgentInfo | null> {
    throw new UnsupportedError(this.displayName, "custom agent selection");
  }

  async selectAgent(): Promise<AgentInfo> {
    throw new UnsupportedError(this.displayName, "custom agent selection");
  }

  async deselectAgent(): Promise<void> {
    throw new UnsupportedError(this.displayName, "custom agent selection");
  }

  async getMode(): Promise<SessionMode> {
    throw new UnsupportedError(this.displayName, "session mode switching");
  }

  async setMode(): Promise<void> {
    throw new UnsupportedError(this.displayName, "session mode switching");
  }

  async compact(): Promise<CompactResult> {
    throw new UnsupportedError(this.displayName, "history compaction");
  }

  async startFleet(): Promise<boolean> {
    throw new UnsupportedError(this.displayName, "fleet mode");
  }

  async readPlan(): Promise<PlanInfo> {
    throw new UnsupportedError(this.displayName, "plan management");
  }

  async updatePlan(): Promise<void> {
    throw new UnsupportedError(this.displayName, "plan management");
  }

  async deletePlan(): Promise<void> {
    throw new UnsupportedError(this.displayName, "plan management");
  }

  async listWorkspaceFiles(): Promise<string[]> {
    throw new UnsupportedError(this.displayName, "workspace file listing");
  }

  async readWorkspaceFile(): Promise<string> {
    throw new UnsupportedError(this.displayName, "workspace file reading");
  }

  async createWorkspaceFile(): Promise<void> {
    throw new UnsupportedError(this.displayName, "workspace file creation");
  }

  async forgetSession(key: string): Promise<void> {
    await this.resetSession(key);
    this.workingDirOverrides.delete(key);
    this.modelOverrides.delete(key);
    this.effortOverrides.delete(key);
  }

  async resetSession(key: string): Promise<void> {
    await this.artifactTools.reset(key);
    await this.rulesetTools.reset(key);
    await this.githubTools.reset(key);
    const sessionId = this.store.get(key);
    this.store.delete(key);
    this.histories.delete(key);
    this.messageQueues.delete(key);
    if (sessionId) {
      removeAntigravitySessionFiles(resolveAntigravityHome(), sessionId);
    }
  }

  setSessionWorkingDir(key: string, dir: string): void {
    const canonical = resolveConfiguredWorkspace(dir);
    if (this.workingDir(key) !== canonical) this.store.delete(key);
    this.workingDirOverrides.set(key, canonical);
  }

  getSessionWorkingDir(key: string): string | undefined {
    return this.workingDirOverrides.get(key);
  }

  setSessionMcpEnabled(): void {
    throw new UnsupportedError(this.displayName, "MCP server toggling");
  }

  getMcpStatus(): McpServerStatus[] {
    return [];
  }

  async shutdown(): Promise<void> {
    const clients = [...this.activeClients];
    this.activeClients.clear();
    await Promise.all(clients.map((client) => client.close()));
    await this.artifactTools.shutdown();
    await this.rulesetTools.shutdown();
    await this.githubTools.shutdown();
    this.messageQueues.clear();
  }
}
