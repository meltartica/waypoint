/**
 * Caveman-style token compression.
 * Strips filler words, shortens prose, preserves code blocks, URLs, JSON.
 * Target: 20-65% token savings on eligible content.
 */
export class CavemanCompressor {
  // Patterns to preserve verbatim (code, URLs, JSON)
  private preservePatterns = [
    /```[\s\S]*?```/g,          // Fenced code blocks
    /`[^`]+`/g,                 // Inline code
    /https?:\/\/[^\s]+/g,       // URLs
    /\{[\s\S]*?\}/g,            // JSON-like blocks
  ];

  // Filler words/phrases to remove
  private fillerPatterns = [
    /\b(please|kindly|just|actually|basically|literally|really|very|quite|rather|somewhat|perhaps|maybe)\b/gi,
    /\b(I think|I believe|in my opinion|it seems|as far as I know)\b/gi,
    /\b(you know|I mean|sort of|kind of|like,)\b/gi,
    /\bin order to\b/gi,
    /\bdue to the fact that\b/gi,
    /\bat this point in time\b/gi,
    /\bfor the purpose of\b/gi,
  ];

  /**
   * Compress a prompt while preserving semantic meaning.
   */
  compress(text: string): string {
    // 1. Extract preserved segments
    const preserved: string[] = [];
    let workText = text;
    for (const pattern of this.preservePatterns) {
      workText = workText.replace(pattern, (match) => {
        const placeholder = `__PRESERVED_${preserved.length}__`;
        preserved.push(match);
        return placeholder;
      });
    }

    // 2. Remove filler words
    for (const pattern of this.fillerPatterns) {
      workText = workText.replace(pattern, "");
    }

    // 3. Collapse whitespace
    workText = workText.replace(/\s+/g, " ").trim();

    // 4. Restore preserved segments
    for (let i = 0; i < preserved.length; i++) {
      workText = workText.replace(`__PRESERVED_${i}__`, preserved[i]);
    }

    return workText;
  }

  /**
   * Calculate the savings percentage.
   */
  savingsPercent(original: string, compressed: string): number {
    if (original.length === 0) return 0;
    return Math.round((1 - compressed.length / original.length) * 100);
  }
}
