import { ReactionType } from "discord.js";
const MAX_REACTIONS = 20;
const MAX_REACTION_USERS = 100;
const MAX_INLINE_USERS = 20;
function sanitizeLabel(value, fallback) {
    const cleaned = (value ?? "").replace(/[\r\n\0]+/g, " ").trim().slice(0, 100);
    return cleaned || fallback;
}
/** Formats a Discord reaction emoji as `:name:` for custom emojis or the unicode glyph. */
export function formatReactionEmoji(emoji) {
    if (emoji.id) {
        const name = sanitizeLabel(emoji.name, emoji.id);
        return `:${name}:`;
    }
    return sanitizeLabel(emoji.name, "?");
}
/** Summarizes reaction counts from a REST API message without extra requests. */
export function summarizeApiReactions(reactions) {
    if (!reactions?.length)
        return [];
    return reactions.slice(0, MAX_REACTIONS).map((reaction) => ({
        emoji: formatReactionEmoji(reaction.emoji),
        ...(reaction.emoji.id ? { id: reaction.emoji.id } : {}),
        count: reaction.count,
    }));
}
/** Summarizes reaction counts already cached on a discord.js Message. */
export function summarizeCachedReactions(message) {
    const cached = message.reactions?.cache;
    if (!cached?.size)
        return [];
    return [...cached.values()].slice(0, MAX_REACTIONS).map((reaction) => ({
        emoji: formatReactionEmoji(reaction.emoji),
        ...(reaction.emoji.id ? { id: reaction.emoji.id } : {}),
        count: reaction.count,
    }));
}
function withAbort(operation, signal) {
    if (!signal)
        return operation;
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason ?? new Error("Reaction fetch cancelled."));
        if (signal.aborted) {
            abort();
            return;
        }
        signal.addEventListener("abort", abort, { once: true });
        operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
}
/**
 * Fetches reaction counts and participating users (normal and super reactions)
 * for a Discord message, bounded to Discord's 20-reaction and 100-user page limits.
 */
export async function fetchMessageReactions(message, signal) {
    const cached = message.reactions?.cache;
    if (!cached?.size)
        return { reactions: [], truncated: false };
    const allReactions = [...cached.values()];
    const selected = allReactions.slice(0, MAX_REACTIONS);
    const results = [];
    for (const reaction of selected) {
        signal?.throwIfAborted();
        const emoji = formatReactionEmoji(reaction.emoji);
        const id = reaction.emoji.id ?? undefined;
        const count = reaction.count;
        const users = new Map();
        let usersUnavailable = false;
        const typesToFetch = [];
        const normalCount = reaction.countDetails?.normal;
        const burstCount = reaction.countDetails?.burst ?? 0;
        if (normalCount === undefined || normalCount > 0 || burstCount === 0) {
            typesToFetch.push({ type: ReactionType.Normal, expected: normalCount });
        }
        if (burstCount > 0) {
            typesToFetch.push({ type: ReactionType.Burst, expected: burstCount });
        }
        let truncated = false;
        if (typeof reaction.users?.fetch === "function") {
            for (const { type, expected } of typesToFetch) {
                signal?.throwIfAborted();
                if (users.size >= MAX_REACTION_USERS) {
                    truncated = true;
                    break;
                }
                try {
                    const fetched = await withAbort(reaction.users.fetch({ limit: MAX_REACTION_USERS, type }), signal);
                    const expectedCount = expected ?? count;
                    if (fetched.size < expectedCount) {
                        truncated = true;
                    }
                    for (const user of fetched.values()) {
                        if (users.has(user.id))
                            continue;
                        if (users.size >= MAX_REACTION_USERS) {
                            truncated = true;
                            break;
                        }
                        const memberName = message.guild?.members?.cache?.get(user.id)?.displayName;
                        const username = sanitizeLabel(user.username, user.id);
                        const displayName = sanitizeLabel(memberName ?? user.globalName ?? user.username, username);
                        users.set(user.id, {
                            id: user.id,
                            username,
                            displayName,
                            ...(user.bot ? { bot: true } : {}),
                        });
                    }
                }
                catch (error) {
                    if (signal?.aborted)
                        throw error;
                    usersUnavailable = true;
                    truncated = true;
                }
            }
        }
        else if (count > 0) {
            usersUnavailable = true;
            truncated = true;
        }
        const userList = [...users.values()];
        results.push({
            emoji,
            ...(id ? { id } : {}),
            count,
            users: userList,
            ...(truncated ? { truncated: true } : {}),
            ...(usersUnavailable ? { usersUnavailable: true } : {}),
        });
    }
    return { reactions: results, truncated: allReactions.length > MAX_REACTIONS };
}
function formatUserLabel(user) {
    const base = user.displayName.toLowerCase() === user.username.toLowerCase()
        ? user.displayName
        : `${user.displayName} (${user.username})`;
    return user.bot ? `${base} [bot]` : base;
}
/** Formats reactions with counts and reactors for inline linked-message context. */
export function formatReactionsInline(reactions, truncated = false) {
    if (!reactions.length)
        return "";
    const parts = reactions.map((reaction) => {
        if (!reaction.users.length) {
            return `${reaction.emoji} (${reaction.count})`;
        }
        const visible = reaction.users.slice(0, MAX_INLINE_USERS).map(formatUserLabel);
        const hiddenFetched = Math.max(0, reaction.users.length - visible.length);
        const suffix = reaction.truncated
            ? hiddenFetched > 0 ? `, +${hiddenFetched}+ more` : ", +more"
            : hiddenFetched > 0 ? `, +${hiddenFetched} more` : "";
        const countLabel = !reaction.truncated && reaction.users.length !== reaction.count
            ? `${reaction.count} reactions, ${reaction.users.length} unique`
            : String(reaction.count);
        return `${reaction.emoji} (${countLabel}: ${visible.join(", ")}${suffix})`;
    });
    return `[Reactions: ${parts.join("; ")}${truncated ? "; ..." : ""}]`;
}
/** Formats reaction counts only for compact ambient/reply context without extra fetches. */
export function formatReactionCountsInline(reactions) {
    if (!reactions.length)
        return "";
    return `[Reactions: ${reactions.map((reaction) => `${reaction.emoji} (${reaction.count})`).join(", ")}]`;
}
