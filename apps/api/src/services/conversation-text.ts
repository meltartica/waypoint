/**
 * Turning conversation text into the fragments the UI shows: a title, a search snippet.
 *
 * Pure and shared, so the route that lists conversations does not also have to own the rules about
 * what makes a title - and so a later surface (an export, a webhook payload) can reuse them instead
 * of writing a second, slightly different headline.
 */
/**
 * Questions that cannot title anything on their own.
 *
 * "hi" and "why?" are the whole message, so a title made from them says nothing
 * about the thread. They are the cases where the model's own first line is the
 * only text in the conversation that identifies it.
 */
export const BARE_QUESTION = /^(hi|hey|hello|yo|sup|thanks|thank you|ok|okay|cool|help|test|why|what|how|who|when|where|\?+)[!.?\s]*$/i;

/**
 * Reduce a reply to the one line that can serve as a title.
 *
 * Markdown is stripped rather than escaped: a title reading "**Here** is the
 * `answer`" is worse than the same words without the dressing, and the sidebar
 * has no renderer for it. The gateway's own `[1]` citation chips go too, because
 * a link number in a title is noise.
 */
export function headline(text: string): string {
  const flat = String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[\d+\]/g, " ")
    .replace(/^[#>\-*+\d.\s]+/gm, " ")
    .replace(/[*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!flat) return "";

  /* The first sentence, when it ends early enough to be a title. Otherwise the
   * whole first block, which the length cut below trims properly. */
  const stop = flat.search(/[.!?](\s|$)/);
  if (stop > 0 && stop <= 60) return flat.slice(0, stop);
  return flat;
}

/**
 * Derive a title from the first turn: what the person asked, and what came back.
 *
 * The question is preferred, because it is the words the person will recognise in
 * the sidebar. The reply is used only when the question cannot stand as a title —
 * under three words, under a dozen characters, or a bare greeting — in which case
 * the opening of the answer is the only text that names the topic.
 *
 * Trimmed at a word boundary rather than mid-word: a title ending "explain how
 * the gatewa" reads like a bug. Newlines collapse first, because a pasted
 * multi-line message would otherwise put a line break in the sidebar.
 */
export function titleFrom(userText: string, answerText?: string): string {
  const asked = String(userText ?? "").replace(/\s+/g, " ").trim();
  const words = asked.split(" ").filter(Boolean);
  const thin = words.length < 3 || asked.length < 12 || BARE_QUESTION.test(asked);

  const flat = (thin ? headline(answerText ?? "") || asked : asked).trim();
  if (!flat) return "New chat";
  if (flat.length <= 60) return flat;

  const cut = flat.slice(0, 60);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 30 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/** Shape a conversation row for the list, without loading its messages. */
