/**
 * Turn the stored footer sentence into the pieces the login form renders.
 *
 * The footer is an editable sentence, and the documents it names have to stay links, so the
 * sentence carries a marker where each one belongs: `{terms}`, `{privacy}`, and whatever key
 * the operator gave a document they added. Splitting on those markers rather than appending
 * the links afterwards is what lets an operator move them, reorder the clause, or translate
 * it, without losing the ability to open any document.
 *
 * The marker is the document's own key, so this file needs no list of known documents: an
 * unknown marker is reported as such and the caller decides what to do with it. That is what
 * makes the number of documents the operator's decision rather than this module's.
 */

export type FooterPart =
  | { kind: "text"; text: string }
  | { kind: "document"; id: string }

/** A document as the footer needs it: a key to match and a title to render. */
export interface FooterDocument {
  id: string
  title: string
  /** Set when the document points at a page elsewhere and has no text of its own. */
  link?: string | null
  /** How many rendered sections the document has. */
  sections?: { heading: string; paragraphs: string[] }[]
}

/**
 * `split` with a capture group keeps the markers in the output, which is exactly the shape
 * needed: alternating text and markers, in the order the operator wrote them. `matchAll` is
 * used instead because it also reports the index, so a marker at either end does not produce
 * an empty text part.
 */
export function footerParts(text: string): FooterPart[] {
  const parts: FooterPart[] = []
  const pattern = /\{([a-z0-9][a-z0-9-]*)\}/gi
  let last = 0

  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0
    if (index > last) parts.push({ kind: "text", text: text.slice(last, index) })
    parts.push({ kind: "document", id: match[1]!.toLowerCase() })
    last = index + match[0].length
  }
  if (last < text.length) parts.push({ kind: "text", text: text.slice(last) })
  return parts
}

/**
 * Whether the marker is a link to a page elsewhere rather than something to open in a dialog.
 *
 * A document that is only a URL has no text to show, so opening a dialog for it would present
 * an empty box with a button in it. The caller renders an anchor instead. A document with
 * text AND a link keeps the dialog, because the text is the reason it exists; the link is
 * offered from inside it.
 */
export function opensExternally(document: FooterDocument | undefined): document is FooterDocument & { link: string } {
  if (!document?.link) return false
  return (document.sections?.length ?? 0) === 0
}
