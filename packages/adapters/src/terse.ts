/// <reference path="./caveman-shrink.d.ts" />

/**
 * Terse Compressor — prose compression backed by the real caveman-shrink
 * library (https://github.com/juliusbrussee/caveman → npm caveman-shrink).
 *
 * "why use many token when few token do trick"
 *
 * The library cuts filler/hedging/articles while preserving code blocks, URLs,
 * paths, and identifiers. This module keeps the compressor API stable for the
 * pipeline/API layers, adds a short-text + auto-clarity bypass guard, and
 * implements the intensity ladder on top of the library's single-mode engine
 * (merging the former ponytail wordy-phrase rules into the ladder):
 *
 * - lite: drop filler/hedging/pleasantries only. Articles and conjunctions stay.
 * - full: the library's default pass + wordy phrases (in order to → to).
 * - ultra: full + strip sentence-initial conjunctions. One word when one is enough.
 */

import { compress as shrinkCompress, withProtectedSegments } from "caveman-shrink";

// Auto-Clarity patterns — bypass compression for safety
const CLARITY_PATTERNS = [
  /\b(warning|caution|danger|critical|urgent|important)\b.*[!?.]/gi,
  /\b(will permanently|cannot be undone|irreversible|destructive)\b/gi,
  /\b(drop table|delete all|truncate|rm -rf|format)\b/gi,
  /\b(are you sure|confirm|proceed\?|continue\?)\b/gi,
];

// Word-level rules the library applies to unprotected prose. Re-declared here
// (the package does not export partial rule sets) so lite/ultra can vary the
// mix; full uses the library's own compress() wholesale.
const FILLERS = /\b(?:just|really|basically|actually|simply|quite|very|essentially|literally)\b/gi;
const PLEASANTRIES = /\b(?:please|kindly|thank you|thanks|sure|certainly|of course|happy to)\b[,.]?\s*/gi;
const HEDGES = /\b(?:perhaps|maybe|might|could potentially|would like to|i think|in my opinion|it seems|it appears)\b\s*/gi;
const LEADERS = /^(?:i'?ll|i will|i can|i'?d|you can|we will|we can|let me|let'?s)\s+/gim;
const ARTICLES = /\b(?:a|an|the)\s+(?=[a-z])/gi;
const CONJUNCTIONS = /(^|[.!?]\s+)(?:and|but|so|then|also|however|therefore|thus)\s+/gi;

// Wordy phrases → short equivalents. Applied at full and above.
const WORDY_PHRASES: [RegExp, string][] = [
  [/\bin order to\b/gi, "to"],
  [/\bin the event that\b/gi, "if"],
  [/\bfor the purpose of\b/gi, "for"],
  [/\bwith regard to\b/gi, "about"],
  [/\bdue to the fact that\b/gi, "because"],
  [/\bat this point in time\b/gi, "now"],
  [/\bin the near future\b/gi, "soon"],
  [/\bit is important to note that\b/gi, ""],
  [/\bas a matter of fact\b/gi, ""],
  [/\bthe majority of\b/gi, "most"],
  [/\ba large number of\b/gi, "many"],
];

// Redundant word pairs → single word. Applied at full and above.
const REDUNDANT_PAIRS: [RegExp, string][] = [
  [/\beach and every\b/gi, "each"],
  [/\bfirst and foremost\b/gi, "first"],
  [/\bend result\b/gi, "result"],
  [/\bpast history\b/gi, "history"],
  [/\bbasic fundamentals\b/gi, "fundamentals"],
];

function stripProse(
  text: string,
  opts: { articles: boolean; conjunctions: boolean; phrases: boolean },
): string {
  let s = text;
  if (opts.phrases) {
    for (const [re, repl] of [...WORDY_PHRASES, ...REDUNDANT_PAIRS]) s = s.replace(re, repl);
  }
  s = s.replace(LEADERS, "");
  s = s.replace(PLEASANTRIES, "");
  s = s.replace(HEDGES, "");
  s = s.replace(FILLERS, "");
  if (opts.articles) s = s.replace(ARTICLES, "");
  if (opts.conjunctions) s = s.replace(CONJUNCTIONS, "$1");
  s = s.replace(/[ \t]{2,}/g, " ");
  s = s.replace(/\s+([,.;:!?])/g, "$1");
  return s.trim();
}

export type CompressionLevel = "lite" | "full" | "ultra";

export interface CompressionResult {
  compressed: string;
  saved: number;
  bypassed: boolean;
  bypassReason?: string;
}

export function checkBypass(text: string): { bypass: boolean; reason?: string } {
  for (const pattern of CLARITY_PATTERNS) {
    if (pattern.test(text)) {
      return { bypass: true, reason: "Security/irreversible action detected" };
    }
  }
  // Bypass if text is very short (already concise)
  if (text.length < 30) {
    return { bypass: true, reason: "Content already concise" };
  }
  return { bypass: false };
}

export class TerseCompressor {
  private level: CompressionLevel;

  constructor(level: CompressionLevel = "full") {
    this.level = level;
  }

  setLevel(level: CompressionLevel): void {
    this.level = level;
  }

  /**
   * Check if content should bypass compression (Auto-Clarity).
   */
  shouldBypass(text: string): { bypass: boolean; reason?: string } {
    return checkBypass(text);
  }

  /**
   * Compress prose. Levels differ: lite keeps articles, ultra also drops
   * sentence-initial conjunctions, full is the library's default pass.
   */
  compress(text: string): CompressionResult {
    const bypass = checkBypass(text);
    if (bypass.bypass) {
      return { compressed: text, saved: 0, bypassed: true, bypassReason: bypass.reason };
    }

    let out: string;
    if (this.level === "lite") {
      // Keep articles, keep conjunctions. Same protected-segment boundary logic
      // as the library, lighter rule mix.
      out = withProtectedSegments(text, (s) => stripProse(s, { articles: false, conjunctions: false, phrases: false }));
    } else if (this.level === "ultra") {
      const base = shrinkCompress(text).compressed;
      out = withProtectedSegments(base, (s) => stripProse(s, { articles: false, conjunctions: true, phrases: true }));
    } else {
      const base = shrinkCompress(text).compressed;
      out = withProtectedSegments(base, (s) => stripProse(s, { articles: false, conjunctions: false, phrases: true }));
    }

    return {
      compressed: out,
      saved: text.length - out.length,
      bypassed: false,
    };
  }

  /**
   * Calculate savings percentage.
   */
  savingsPercent(original: string, compressed: string): number {
    if (original.length === 0) return 0;
    return Math.round((1 - compressed.length / original.length) * 100);
  }
}
