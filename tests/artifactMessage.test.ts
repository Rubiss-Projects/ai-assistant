import assert from "node:assert/strict";
import test from "node:test";
import { ChannelType, PermissionFlagsBits, ReactionType } from "discord.js";
import { artifactMessageResolver, messageReactionsResolver } from "../src/utils/artifactMessage.js";
import { resolveMessageLinks } from "../src/utils/resolveMessageLinks.js";

function mockClient(allowed = true, type = ChannelType.GuildText) {
  let reads = 0;
  const client = {
    user: { id: "bot" },
    channels: { fetch: async () => ({
      guildId: "1", type, isDMBased: () => type === ChannelType.DM, recipientId: "requester",
      guild: { members: { fetch: async () => ({ id: "requester" }) } },
      permissionsFor: () => ({ has: (permissions: unknown) => permissions === PermissionFlagsBits.ManageThreads ? false : allowed }),
      members: { fetch: async () => { throw new Error("Not a member"); } },
      messages: { fetch: async () => { reads++; return {
        author: { id: "author" }, content: "Try https://example.com/video.mp4",
        attachments: new Map([["a", { url: "https://cdn.discordapp.com/image.png", name: "image.png", size: 100, contentType: "image/png" }]]),
        embeds: [{ video: { url: "https://example.com/video.mp4" }, image: { url: "https://example.com/preview.png" }, fields: [] }],
      }; } },
    }) },
  };
  return { client, reads: () => reads };
}

test("Discord lookup extracts uploads, message URLs, and embed media without duplicates", async () => {
  const { client } = mockClient();
  const result = await artifactMessageResolver(client as never, "requester")("https://discord.com/channels/1/2/3");
  assert.equal(result.candidates.length, 3);
  assert.equal(result.candidates[0].name, "image.png");
  assert.ok(result.candidates.every((candidate) => candidate.sourceMessage === "https://discord.com/channels/1/2/3"));
});

test("Discord lookup rejects inaccessible channels, private threads, mismatched servers, and excluded authors", async () => {
  const denied = mockClient(false);
  await assert.rejects(artifactMessageResolver(denied.client as never, "requester")("https://discord.com/channels/1/2/3"), /permission/);
  assert.equal(denied.reads(), 0);
  const privateThread = mockClient(true, ChannelType.PrivateThread);
  await assert.rejects(artifactMessageResolver(privateThread.client as never, "requester")("https://discord.com/channels/1/2/3"), /member/);
  assert.equal(privateThread.reads(), 0);
  const mismatch = mockClient();
  await assert.rejects(artifactMessageResolver(mismatch.client as never, "requester")("https://discord.com/channels/9/2/3"), /server/);
  assert.equal(mismatch.reads(), 0);
  await assert.rejects(artifactMessageResolver(mismatch.client as never, "requester", () => false)("https://discord.com/channels/1/2/3"), /context policy/);
});

test("Discord DM lookup is limited to the requester's own bot conversation", async () => {
  const { client } = mockClient(true, ChannelType.DM);
  const url = "https://discord.com/channels/@me/2/3";
  assert.equal((await artifactMessageResolver(client as never, "requester")(url)).candidates.length, 3);
  await assert.rejects(artifactMessageResolver(client as never, "another-user")(url), /cannot read/);
});

test("messageReactionsResolver reads bot messages, reaction counts, normal/burst reactors, and degrades cleanly", async () => {
  const fetchedTypes: ReactionType[] = [];
  const pizzaReaction = {
    emoji: { id: "1539008323129704500", name: "pepepizza" },
    count: 2,
    countDetails: { normal: 1, burst: 1 },
    users: {
      fetch: async ({ type }: { type: ReactionType }) => {
        fetchedTypes.push(type);
        if (type === ReactionType.Normal) {
          return new Map([["10", { id: "10", username: "rubiss.", globalName: "Rubiss", bot: false }]]);
        }
        return new Map([
          ["10", { id: "10", username: "rubiss.", globalName: "Rubiss", bot: false }],
          ["20", { id: "20", username: "eddie_u", globalName: "Eddie", bot: false }],
        ]);
      },
    },
  };
  const thumbsDownReaction = {
    emoji: { id: null, name: "👎" },
    count: 1,
    countDetails: { normal: 1, burst: 0 },
    users: {
      fetch: async () => { throw new Error("reaction removed"); },
    },
  };
  const channel = {
    name: "nintendo",
    guildId: "1",
    type: ChannelType.GuildText,
    isDMBased: () => false,
    guild: {
      members: {
        fetch: async () => ({ id: "requester" }),
        cache: new Map([["20", { displayName: "Server Eddie" }]]),
      },
    },
    permissionsFor: () => ({ has: () => true }),
    messages: {
      fetch: async () => ({
        author: { id: "bot", username: "AI Assistant", globalName: null, bot: true },
        member: null,
        channel: { name: "nintendo" },
        content: "<@&911> tomorrow?",
        createdAt: new Date("2026-12-28T16:00:00Z"),
        embeds: [],
        attachments: new Map(),
        guild: { members: { cache: new Map([["20", { displayName: "Server Eddie" }]]) } },
        reactions: { cache: new Map([["pizza", pizzaReaction], ["down", thumbsDownReaction]]) },
      }),
    },
  };
  const client = { user: { id: "bot" }, channels: { fetch: async () => channel } };
  // Even when canIncludeAuthor only allowlists humans, bot messages remain readable.
  const canInclude = (id: string) => id === "requester";
  const result = await messageReactionsResolver(client as never, "requester", canInclude)("https://discord.com/channels/1/2/3");

  assert.equal(result.bot, true);
  assert.equal(result.author, "AI Assistant");
  assert.equal(result.text, "<@&911> tomorrow?");
  assert.deepEqual(fetchedTypes, [ReactionType.Normal, ReactionType.Burst]);
  assert.deepEqual(result.reactions, [
    {
      emoji: ":pepepizza:",
      id: "1539008323129704500",
      count: 2,
      users: [
        { id: "10", username: "rubiss.", displayName: "Rubiss" },
        { id: "20", username: "eddie_u", displayName: "Server Eddie" },
      ],
    },
    {
      emoji: "👎",
      count: 1,
      users: [],
      truncated: true,
      usersUnavailable: true,
    },
  ]);

  const linked = await resolveMessageLinks(
    "Check https://discord.com/channels/1/2/3",
    client as never,
    "requester",
    [],
    canInclude,
  );
  assert.match(linked, /\[Context from #nintendo by AI Assistant \(2026-12-28\)\]:/);
  assert.match(linked, /:pepepizza: \(2: Rubiss \(rubiss\.\), Server Eddie \(eddie_u\)\)/);
  assert.match(linked, /👎 \(1\)/);
});

test("normal + burst reaction by the same user does not mark truncated or invent voters", async () => {
  const overlapReaction = {
    emoji: { id: "153", name: "pepepizza" },
    count: 2,
    countDetails: { normal: 1, burst: 1 },
    users: {
      fetch: async () => new Map([["10", { id: "10", username: "alice", globalName: "Alice", bot: false }]]),
    },
  };
  const channel = {
    name: "nintendo",
    guildId: "1",
    type: ChannelType.GuildText,
    isDMBased: () => false,
    guild: { members: { fetch: async () => ({ id: "requester" }), cache: new Map() } },
    permissionsFor: () => ({ has: () => true }),
    messages: {
      fetch: async () => ({
        author: { id: "bot", username: "AI Assistant", globalName: null, bot: true },
        member: null,
        channel: { name: "nintendo" },
        content: "poll",
        createdAt: new Date("2026-12-28T16:00:00Z"),
        embeds: [],
        attachments: new Map(),
        guild: { members: { cache: new Map() } },
        reactions: { cache: new Map([["pizza", overlapReaction]]) },
      }),
    },
  };
  const client = { user: { id: "bot" }, channels: { fetch: async () => channel } };
  const result = await messageReactionsResolver(client as never, "requester")("https://discord.com/channels/1/2/3");
  assert.equal(result.reactions[0].count, 2);
  assert.equal(result.reactions[0].users.length, 1);
  assert.equal(result.reactions[0].truncated, undefined);

  const linked = await resolveMessageLinks("https://discord.com/channels/1/2/3", client as never, "requester");
  assert.match(linked, /:pepepizza: \(2 reactions, 1 unique: Alice\)/);
  assert.doesNotMatch(linked, /\+1 more/);
});

test("resolveMessageLinks stops fetching linked reactions when its abort signal fires", async () => {
  const controller = new AbortController();
  let reactionFetches = 0;
  const messageFetchIds: string[] = [];
  const channel = {
    name: "nintendo",
    guildId: "1",
    type: ChannelType.GuildText,
    isDMBased: () => false,
    guild: { members: { fetch: async () => ({ id: "requester" }), cache: new Map() } },
    permissionsFor: () => ({ has: () => true }),
    messages: {
      fetch: async ({ message }: { message: string }) => {
        messageFetchIds.push(message);
        return {
          author: { id: "bot", username: "AI Assistant", globalName: null, bot: true },
          member: null,
          channel: { name: "nintendo" },
          content: "poll",
          createdAt: new Date("2026-12-28T16:00:00Z"),
          embeds: [],
          attachments: new Map(),
          guild: { members: { cache: new Map() } },
          reactions: {
            cache: new Map([
              ["first", {
                emoji: { id: null, name: "👍" },
                count: 1,
                countDetails: { normal: 1, burst: 0 },
                users: {
                  fetch: async () => {
                    reactionFetches++;
                    controller.abort(new Error("cancelled"));
                    return new Map([["10", { id: "10", username: "alice", globalName: "Alice", bot: false }]]);
                  },
                },
              }],
              ["second", {
                emoji: { id: null, name: "👎" },
                count: 1,
                countDetails: { normal: 1, burst: 0 },
                users: { fetch: async () => { reactionFetches++; return new Map(); } },
              }],
            ]),
          },
        };
      },
    },
  };
  const client = { user: { id: "bot" }, channels: { fetch: async () => channel } };
  await assert.rejects(
    resolveMessageLinks(
      "https://discord.com/channels/1/2/3 https://discord.com/channels/1/2/4",
      client as never,
      "requester",
      [],
      () => true,
      undefined,
      controller.signal,
    ),
    /cancelled/,
  );
  assert.deepEqual(messageFetchIds, ["3"]);
  assert.equal(reactionFetches, 1);
});
