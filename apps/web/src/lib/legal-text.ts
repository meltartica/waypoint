/**
 * Turn the stored footer sentence into the pieces the login form renders.
 *
 * The footer is an editable sentence, and the two links have to stay links, so the sentence
 * carries two markers where they belong: `{terms}` and `{privacy}`. Splitting on those
 * markers rather than appending the links afterwards is what lets an operator move them,
 * reorder the clause, or translate it, without losing the ability to open either document.
 *
 * A marker with no matching document label would render as a link with no text, so the
 * caller passes the titles it intends to use; an empty title falls back to the marker's own
 * name rather than producing a blank button that only a screen reader could announce.
 */

export type FooterPart =
  | { kind: "text"; text: string }
  | { kind: "terms" }
  | { kind: "privacy" }

/**
 * `split` with a capture group keeps the markers in the output, which is exactly the
 * shape needed: alternating text and markers, in the order the operator wrote them.
 */
export function footerParts(text: string): FooterPart[] {
  const parts: FooterPart[] = []
  for (const chunk of text.split(/(\{terms\}|\{privacy\})/)) {
    if (chunk === "") continue
    if (chunk === "{terms}") parts.push({ kind: "terms" })
    else if (chunk === "{privacy}") parts.push({ kind: "privacy" })
    else parts.push({ kind: "text", text: chunk })
  }
  return parts
}

interface FooterLabels {
  terms: string
  privacy: string
}

/**
 * The label for a marker, for a caller that has the document titles.
 *
 * `docs` is optional because the footer renders before (or without) the legal content when
 * the request has not landed: showing the marker's own name is a readable sentence, while
 * showing nothing would silently delete part of the operator's sentence.
 */
export function footerLabel(part: "terms" | "privacy", docs?: FooterLabels): string {
  const title = docs?.[part]?.trim()
  return title || (part === "terms" ? "Terms of Service" : "Privacy Policy")
}
