import { ChannelType, PermissionFlagsBits, type Client, type Embed, type GuildChannel, type ThreadChannel } from "discord.js";
import type { ArtifactCandidate, ArtifactMessage, DiscordMessageReactionsResult } from "../providers/types.js";
import { fetchMessageReactions } from "./discordReactions.js";

export function discordMessageLocation(value: string): { guild: string; channel: string; message: string } | undefined {
  try {
    const url = new URL(value);
    if (!/^(?:(?:ptb|canary)\.)?discord(?:app)?\.com$/i.test(url.hostname) || url.protocol !== "https:") return;
    const match = url.pathname.match(/^\/channels\/(\d+|@me)\/(\d+)\/(\d+)\/?$/);
    if (match) return { guild: match[1], channel: match[2], message: match[3] };
  } catch { /* Not a Discord message link. */ }
}

export function urlsInText(content: string): string[] {
  return [...new Set((content.match(/https?:\/\/[^\s<>"\]]+/g) ?? []).map((url) => url.replace(/[),.!?;]+$/, "")))].slice(0, 20);
}

/** Capture the actual requester in a host callback, never a tool argument. */
export function artifactMessageResolver(
  client: Client,
  requester: string,
  canIncludeAuthor: (author: string) => boolean = () => true,
): (url: string) => Promise<ArtifactMessage> {
  return async (url) => {
    const message = await readArtifactMessage(client, requester, url, canIncludeAuthor);
    const location = discordMessageLocation(url)!;
    const sourceMessage = `https://discord.com/channels/${location.guild}/${location.channel}/${location.message}`;
    const candidates: ArtifactCandidate[] = [...message.attachments.values()].map((file) => ({
      attachmentId: file.id, url: file.url, name: file.name, contentType: file.contentType, size: file.size, sourceMessage,
    }));
    const links = urlsInText(message.content);
    for (const embed of message.embeds) {
      for (const link of [embed.url, embed.image?.url, embed.video?.url, embed.thumbnail?.url]) {
        if (link) links.push(link);
      }
      links.push(...urlsInText([embed.description, ...embed.fields.map((field) => field.value)].filter(Boolean).join("\n")));
    }
    for (const link of links) {
      if (!candidates.some((candidate) => candidate.url === link)) candidates.push({ url: link, sourceMessage });
    }
    return { candidates: candidates.slice(0, 20) };
  };
}

function summarizeEmbeds(embeds: readonly Embed[]): string[] {
  return embeds.slice(0, 10).flatMap((embed) => {
    const lines: string[] = [];
    if (embed.author?.name) lines.push(`Author: ${embed.author.name}`);
    if (embed.title) lines.push(`Title: ${embed.title}`);
    if (embed.description) lines.push(embed.description);
    for (const field of embed.fields) lines.push(`${field.name}: ${field.value}`);
    if (embed.footer?.text) lines.push(`Footer: ${embed.footer.text}`);
    const summary = lines.join("\n").trim();
    return summary ? [summary.slice(0, 1500)] : [];
  });
}

/** Host-bound Discord message & reaction reader; permissions stay in the host callback. */
export function messageReactionsResolver(
  client: Client,
  requester: string,
  canIncludeAuthor: (author: string) => boolean = () => true,
): (url: string, signal?: AbortSignal) => Promise<DiscordMessageReactionsResult> {
  return async (url, signal) => {
    signal?.throwIfAborted();
    const message = await readArtifactMessage(client, requester, url, canIncludeAuthor);
    signal?.throwIfAborted();
    const location = discordMessageLocation(url)!;
    const { reactions, truncated } = await fetchMessageReactions(message, signal);
    const embeds = summarizeEmbeds(message.embeds ?? []);
    const author = message.member?.displayName ?? message.author.globalName ?? message.author.username;
    return {
      url: `https://discord.com/channels/${location.guild}/${location.channel}/${location.message}`,
      channelId: location.channel,
      messageId: location.message,
      author,
      authorId: message.author.id,
      ...(message.author.bot ? { bot: true } : {}),
      timestamp: message.createdAt.toISOString(),
      text: (message.content ?? "").slice(0, 4000),
      ...(embeds.length ? { embeds } : {}),
      attachments: message.attachments?.size ?? 0,
      reactions,
      ...(truncated ? { reactionsTruncated: true } : {}),
    };
  };
}

export async function readArtifactMessage(client: Client, requester: string, url: string,
  canIncludeAuthor: (author: string) => boolean = () => true) {
  const location = discordMessageLocation(url);
  if (!location) throw new Error("Invalid Discord message URL.");
  const channel = await client.channels.fetch(location.channel);
  if (!channel || !("messages" in channel)) throw new Error("Discord channel is unavailable.");
  if (channel.isDMBased()) {
    if (location.guild !== "@me" || channel.type !== ChannelType.DM || channel.recipientId !== requester) {
      throw new Error("You cannot read this Discord conversation.");
    }
  } else {
    const guildChannel = channel as GuildChannel | ThreadChannel;
    if (guildChannel.guildId !== location.guild) throw new Error("Discord message server does not match its channel.");
    const member = await guildChannel.guild.members.fetch(requester);
    const permissions = guildChannel.permissionsFor(member);
    const required = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
    if (!permissions?.has(required) || !client.user || !guildChannel.permissionsFor(client.user.id)?.has(required)) {
      throw new Error("You or the bot lack permission to read this Discord channel.");
    }
    if (channel.type === ChannelType.PrivateThread && !permissions.has(PermissionFlagsBits.ManageThreads)) {
      if (!await channel.members.fetch(requester).catch(() => null)) {
        throw new Error("You are not a member of this private thread.");
      }
    }
  }
  const message = await channel.messages.fetch({ message: location.message, force: true });
  if (!message.author.bot && !canIncludeAuthor(message.author.id)) throw new Error("This message is excluded by the bot's context policy.");
  return message;
}
