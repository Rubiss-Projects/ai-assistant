import { scheduleCommand } from "./scheduling/commands.js";
import { SlashCommandBuilder } from "discord.js";
import { githubCommand } from "./adapters/discord/github.js";

export const commands = [
  new SlashCommandBuilder().setName("fast").setDescription("Manage Codex or Claude fast mode")
    .addSubcommand(sub => sub.setName("current").setDescription("Show fast mode"))
    .addSubcommand(sub => sub.setName("set").setDescription("Set fast mode for the next message")
      .addBooleanOption(opt => opt.setName("enabled").setDescription("Enable fast mode").setRequired(true))),
  githubCommand,
  scheduleCommand,
  new SlashCommandBuilder()
    .setName("ask")
    .setDescription("Ask the AI a one-shot question (no session history)")
    .addStringOption((opt) =>
      opt
        .setName("prompt")
        .setDescription("Your question or prompt")
        .setRequired(true)
    )
    .addStringOption((opt) =>
      opt
        .setName("workspace")
        .setDescription("Path to a workspace directory to load .vscode/mcp.json from (e.g. /mnt/e/Docker)")
        .setRequired(false)
    )
    .addAttachmentOption((opt) =>
      opt
        .setName("image")
        .setDescription("An image for the AI to analyze as context")
        .setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName("chat")
    .setDescription("Chat with the AI using persistent session history")
    .addStringOption((opt) =>
      opt
        .setName("message")
        .setDescription("Your message")
        .setRequired(true)
    )
    .addStringOption((opt) =>
      opt
        .setName("workspace")
        .setDescription("Path to a workspace directory to load .vscode/mcp.json from (e.g. /mnt/e/Docker)")
        .setRequired(false)
    )
    .addAttachmentOption((opt) =>
      opt
        .setName("image")
        .setDescription("An image for the AI to analyze as context")
        .setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName("reset")
    .setDescription("Clear your AI session history"),

  new SlashCommandBuilder()
    .setName("servers")
    .setDescription("List all servers this bot is currently installed in"),

  new SlashCommandBuilder()
    .setName("leave")
    .setDescription("Remove this bot from a server")
    .addStringOption((opt) =>
      opt
        .setName("guild_id")
        .setDescription("The server ID to leave (get IDs from /servers)")
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("model")
    .setDescription("List available models or switch the model for your session")
    .addSubcommand((sub) =>
      sub.setName("list").setDescription("List all available models")
    )
    .addSubcommand((sub) =>
      sub
        .setName("set")
        .setDescription("Switch to a different model (takes effect on your next message)")
        .addStringOption((opt) =>
          opt
            .setName("model_id")
            .setDescription("Model ID to switch to (e.g. claude-opus-4.5)")
            .setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub.setName("current").setDescription("Show the current model for your session")
    ),
  new SlashCommandBuilder()
    .setName("status")
    .setDescription("Show AI auth status and CLI version"),

  new SlashCommandBuilder()
    .setName("history")
    .setDescription("Show your recent conversation history")
    .addIntegerOption((opt) =>
      opt
        .setName("count")
        .setDescription("Number of exchanges to show (default: 5, max: 20)")
        .setMinValue(1)
        .setMaxValue(20)
    ),

  new SlashCommandBuilder()
    .setName("reasoning")
    .setDescription("Manage reasoning effort for your session")
    .addSubcommand((sub) =>
      sub.setName("list").setDescription("List supported reasoning effort levels")
    )
    .addSubcommand((sub) =>
      sub
        .setName("set")
        .setDescription("Set reasoning effort for the next turn")
        .addStringOption((opt) =>
          opt
            .setName("effort")
            .setDescription("Reasoning effort level")
            .setRequired(true)
            .addChoices(
              { name: "Minimal", value: "minimal" },
              { name: "Low", value: "low" },
              { name: "Medium", value: "medium" },
              { name: "High", value: "high" },
              { name: "X-High", value: "xhigh" },
              { name: "Max", value: "max" },
              { name: "Ultra", value: "ultra" }
            )
        )
    )
    .addSubcommand((sub) =>
      sub.setName("current").setDescription("Show the current reasoning effort")
    ),

  new SlashCommandBuilder()
    .setName("provider")
    .setDescription("List, switch, or show the active AI provider for your session")
    .addSubcommand((sub) =>
      sub.setName("list").setDescription("List all available providers")
    )
    .addSubcommand((sub) =>
      sub
        .setName("set")
        .setDescription("Switch the active provider for this session")
        .addStringOption((opt) =>
          opt
            .setName("provider")
            .setDescription("Provider name (copilot | codex | opencode | claude | antigravity)")
            .setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub.setName("current").setDescription("Show the active provider for this session")
    ),

  new SlashCommandBuilder()
    .setName("agent")
    .setDescription("Manage custom agents for your session")
    .addSubcommand((sub) =>
      sub.setName("list").setDescription("List available custom agents")
    )
    .addSubcommand((sub) =>
      sub.setName("current").setDescription("Show the currently active agent")
    )
    .addSubcommand((sub) =>
      sub
        .setName("select")
        .setDescription("Switch to a custom agent")
        .addStringOption((opt) =>
          opt.setName("name").setDescription("Agent name").setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub.setName("deselect").setDescription("Return to the default agent")
    ),

  new SlashCommandBuilder()
    .setName("mode")
    .setDescription("Manage session mode")
    .addSubcommand((sub) =>
      sub.setName("get").setDescription("Show the current session mode")
    )
    .addSubcommand((sub) =>
      sub
        .setName("set")
        .setDescription("Switch session mode")
        .addStringOption((opt) =>
          opt
            .setName("mode")
            .setDescription("Session mode to switch to")
            .setRequired(true)
            .addChoices(
              { name: "Interactive", value: "interactive" },
              { name: "Plan", value: "plan" },
              { name: "Autopilot", value: "autopilot" }
            )
        )
    ),

  new SlashCommandBuilder()
    .setName("compact")
    .setDescription("Compact session context to free up token space"),

  new SlashCommandBuilder()
    .setName("fleet")
    .setDescription("Start fleet mode for the session")
    .addStringOption((opt) =>
      opt
        .setName("prompt")
        .setDescription("Optional prompt to combine with fleet instructions")
    ),

  new SlashCommandBuilder()
    .setName("plan")
    .setDescription("Manage the session plan")
    .addSubcommand((sub) =>
      sub.setName("read").setDescription("Show the current session plan")
    )
    .addSubcommand((sub) =>
      sub
        .setName("update")
        .setDescription("Update the session plan")
        .addStringOption((opt) =>
          opt.setName("content").setDescription("New plan content").setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub.setName("delete").setDescription("Delete the session plan")
    ),

  new SlashCommandBuilder()
    .setName("mcp")
    .setDescription("Manage MCP servers for your session")
    .addSubcommand((sub) =>
      sub.setName("list").setDescription("List all MCP servers")
    )
    .addSubcommand((sub) =>
      sub
        .setName("enable")
        .setDescription("Enable an MCP server")
        .addStringOption((opt) =>
          opt.setName("server").setDescription("Server name to enable").setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName("disable")
        .setDescription("Disable an MCP server")
        .addStringOption((opt) =>
          opt.setName("server").setDescription("Server name to disable").setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName("workspace")
        .setDescription("Set the workspace directory to load .vscode/mcp.json from")
        .addStringOption((opt) =>
          opt
            .setName("path")
            .setDescription("Workspace directory path, e.g. /mnt/e/Docker")
            .setRequired(true)
        )
    ),

  new SlashCommandBuilder()
    .setName("workspace")
    .setDescription("Manage workspace files")
    .addSubcommand((sub) =>
      sub.setName("list").setDescription("List files in the session workspace")
    )
    .addSubcommand((sub) =>
      sub
        .setName("read")
        .setDescription("Read a file from the session workspace")
        .addStringOption((opt) =>
          opt.setName("path").setDescription("Relative file path").setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName("create")
        .setDescription("Create or overwrite a file in the session workspace")
        .addStringOption((opt) =>
          opt.setName("path").setDescription("Relative file path").setRequired(true)
        )
        .addStringOption((opt) =>
          opt.setName("content").setDescription("File content").setRequired(true)
        )
    ),

  new SlashCommandBuilder()
    .setName("ruleset")
    .setDescription("Manage Discord user instruction rulesets")
    .addSubcommand((sub) =>
      sub
        .setName("list")
        .setDescription("List rulesets for a user")
        .addUserOption((opt) => opt.setName("user").setDescription("Discord user").setRequired(true))
        .addBooleanOption((opt) => opt.setName("include_disabled").setDescription("Include disabled rulesets"))
    )
    .addSubcommand((sub) =>
      sub
        .setName("get")
        .setDescription("Show a named ruleset for a user")
        .addUserOption((opt) => opt.setName("user").setDescription("Discord user").setRequired(true))
        .addStringOption((opt) => opt.setName("name").setDescription("Ruleset name").setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName("set")
        .setDescription("Create or replace a ruleset for a user")
        .addUserOption((opt) => opt.setName("user").setDescription("Discord user").setRequired(true))
        .addStringOption((opt) => opt.setName("instructions").setDescription("Ruleset instructions").setRequired(true))
        .addStringOption((opt) => opt.setName("name").setDescription("Ruleset name"))
        .addIntegerOption((opt) => opt.setName("priority").setDescription("Priority, lower applies first"))
    )
    .addSubcommand((sub) =>
      sub
        .setName("append")
        .setDescription("Append to an existing ruleset")
        .addUserOption((opt) => opt.setName("user").setDescription("Discord user").setRequired(true))
        .addStringOption((opt) => opt.setName("name").setDescription("Ruleset name").setRequired(true))
        .addStringOption((opt) => opt.setName("instructions").setDescription("Instructions to append").setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName("delete")
        .setDescription("Delete a named ruleset")
        .addUserOption((opt) => opt.setName("user").setDescription("Discord user").setRequired(true))
        .addStringOption((opt) => opt.setName("name").setDescription("Ruleset name").setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName("clear")
        .setDescription("Delete all rulesets for a user")
        .addUserOption((opt) => opt.setName("user").setDescription("Discord user").setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName("enable")
        .setDescription("Enable a named ruleset")
        .addUserOption((opt) => opt.setName("user").setDescription("Discord user").setRequired(true))
        .addStringOption((opt) => opt.setName("name").setDescription("Ruleset name").setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName("disable")
        .setDescription("Disable a named ruleset")
        .addUserOption((opt) => opt.setName("user").setDescription("Discord user").setRequired(true))
        .addStringOption((opt) => opt.setName("name").setDescription("Ruleset name").setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName("preview")
        .setDescription("Preview the injected instruction block")
        .addUserOption((opt) => opt.setName("user").setDescription("Discord user").setRequired(true))
        .addBooleanOption((opt) => opt.setName("include_disabled").setDescription("Include disabled rulesets"))
    ),
];

export type CommandName =
  | "schedule"
  | "ask"
  | "chat"
  | "reset"
  | "servers"
  | "leave"
  | "model"
  | "fast"
  | "reasoning"
  | "status"
  | "history"
  | "provider"
  | "agent"
  | "mode"
  | "compact"
  | "fleet"
  | "plan"
  | "workspace"
  | "mcp"
  | "ruleset";
