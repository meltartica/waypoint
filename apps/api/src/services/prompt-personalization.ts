import { loadPersonalizationBlock, personalizationEnabled } from "../routes/personalization.js";
import { loadMemoryBlock } from "../routes/memories.js";
import { loadKnowledgeBlock } from "../routes/knowledge.js";
import { matchQuickAnswer } from "../routes/quick-answers.js";
import { loadSkillIndex, loadSkill } from "../routes/skills.js";
import { SCHEDULE_SKILL } from "../routes/scheduled-tasks.js";

/**
 * What the gateway knows about the caller, assembled as prompt text.
 *
 * This lives outside the routes because the gateway speaks four chat protocols
 * and the person behind the request is the same person whichever one their tool
 * chose. Injection used to exist only in `/v1/chat/completions`, so a Claude Code
 * or Codex session silently ignored instructions the dashboard had accepted —
 * which reads as the setting being broken, not as the protocol being different.
 *
 * What stays in the routes is the ENVELOPE: each protocol answers a direct quick
 * answer in its own shape. The blocks, the matching and the decision to skip the
 * model are the same everywhere.
 */

/**
 * The caller's personalization, as system blocks, for one turn.
 *
 * These are PREPENDED, ahead of the client's own messages: they describe the
 * person, while a client's system prompt describes the task. Interleaving the two
 * would let a client's wording be read as part of the persona.
 *
 * Every loader returns null when it has nothing to say and swallows its own
 * errors, so an account that has never opened the personalization pages pays for
 * a few indexed lookups and injects nothing — the cost of the feature scales with
 * how much of it is actually used. Each one failing soft is deliberate: losing an
 * answer because a nickname went unreadable is the worse outcome.
 */
export async function personalBlocks(
  userId: string,
  question: string,
): Promise<{ blocks: string[]; direct: { id: string; title: string; body: string } | null }> {
  /*
   * The master switch first. "Turn personalization off" means all of it, so
   * memory, knowledge, skills and quick answers must not creep back in through
   * their own loaders after the profile block has been suppressed.
   */
  if (!(await personalizationEnabled(userId).catch(() => false))) {
    return { blocks: [], direct: null };
  }

  const [profile, memory, knowledge, skills] = await Promise.all([
    loadPersonalizationBlock(userId).catch(() => null),
    loadMemoryBlock(userId).catch(() => null),
    loadKnowledgeBlock(userId, question).catch(() => null),
    loadSkillIndex(userId).catch(() => null),
  ]);

  const quick = await matchQuickAnswer(userId, question).catch(() => null);

  const blocks = [profile, memory, knowledge, skills].filter((b): b is string => !!b);

  /*
   * A stored answer with `direct` off is context, not a reply: the person wrote
   * what they want said but still wants the model to phrase it against the
   * question actually asked.
   */
  if (quick && !quick.direct) {
    blocks.push(
      [
        "This person has a saved answer for this request. Use it as the substance of your reply:",
        `### ${quick.title}`,
        quick.body,
      ].join("\n"),
    );
  }

  return {
    blocks,
    direct: quick?.direct ? { id: quick.id, title: quick.title, body: quick.body } : null,
  };
}

/** The question a request is asking, for keyword matching. The last user turn. */
export function lastUserText(messages: { role: string; content?: unknown }[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    /* Content parts: the text parts are the question; images are handled by
     * `buildMessages`, and a question of only images matches no keyword. */
    if (Array.isArray(m.content)) {
      return (m.content as { type: string; text?: string }[])
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text as string)
        .join("\n");
    }
    return "";
  }
  return "";
}

/**
 * Skills that ship with the gateway rather than living in someone's account.
 *
 * They are matched on the QUESTION, not offered in every prompt: a skill document
 * is long, and paying for its tokens on every unrelated request is exactly the
 * cost the personalization features exist to avoid. The pattern is the trigger,
 * the same way a knowledge entry's keywords are.
 */
const BUILTIN_SKILLS: { id: string; label: string; pattern: RegExp; content: string }[] = [
  {
    id: "scheduled-tasks",
    label: "creating and editing scheduled tasks",
    pattern:
      /\b(schedul|cron|recurring|daily|weekly|monthly|hourly|every\s+(day|morning|evening|night|week|month|hour|minute|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|remind\s+me|set\s+up\s+a\s+(daily|weekly|recurring|regular))\b/i,
    content: SCHEDULE_SKILL,
  },
];

/**
 * Any skill the request explicitly asks for by name, plus a built-in whose
 * trigger the question matches.
 *
 * `/skill <slug>` is the mechanism the skill index tells the model to use, so it
 * has to be honoured here or the index is a promise nothing keeps. An explicit
 * request is respected even when personalization is switched off: the person
 * named the skill, which is not the same as the gateway volunteering it.
 */
export async function skillBlocks(userId: string, question: string): Promise<string[]> {
  const blocks: string[] = [];

  const explicit = question.match(/(?:^|\s)\/skill\s+([a-z0-9._-]+)/i)?.[1]?.toLowerCase();
  if (explicit) {
    const builtin = BUILTIN_SKILLS.find((s) => s.id === explicit);
    const content = builtin ? builtin.content : await loadSkill(userId, explicit).catch(() => null);
    blocks.push(
      content
        ? `The request below asked for a skill, so the whole document is included.\n\n${content}`
        : `The request below asked for the skill "${explicit}", which does not exist or is not available to this account. Say so rather than inventing what it contained.`,
    );
    return blocks;
  }

  for (const skill of BUILTIN_SKILLS) {
    if (skill.pattern.test(question)) blocks.push(skill.content);
  }
  return blocks;
}

/** The resolved personalization for one turn, ready for every protocol to use. */
export interface PersonalPrompt {
  /**
   * ONE joined system message, or null when there is nothing to say.
   *
   * One message rather than four, and a fixed order, because providers cache on
   * the request prefix: the same account asking two different questions should
   * present the same bytes up to the question, which is what makes the injected
   * context cost a cached read rather than fresh input tokens.
   */
  system: string | null;
  /** A stored answer that replaces the model entirely. */
  direct: { id: string; title: string; body: string } | null;
}

/**
 * Assemble the caller's personalization for one turn.
 *
 * `personalize: false` is a gateway extension every protocol accepts, because a
 * caller that wants one stateless request should not have to edit their settings
 * to get it. It suppresses the person-shaped blocks only: skills stay, since
 * naming a skill is a request made in this message rather than the gateway
 * volunteering stored context.
 */
export async function personalPrompt(
  userId: string,
  question: string,
  options: { personalize?: boolean } = {},
): Promise<PersonalPrompt> {
  const personal =
    options.personalize === false
      ? { blocks: [] as string[], direct: null as { id: string; title: string; body: string } | null }
      : await personalBlocks(userId, question);

  /*
   * Skills go last in the block list: they are instructions for a task, while
   * the blocks above are context about a person, and the task-facing text
   * belongs nearest the task.
   */
  personal.blocks.push(...(await skillBlocks(userId, question).catch(() => [] as string[])));

  return {
    system: personal.blocks.length ? personal.blocks.join("\n\n") : null,
    direct: personal.direct,
  };
}
