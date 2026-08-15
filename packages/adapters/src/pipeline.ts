/**
 * Compression Pipeline — Terse compression for token savings.
 *
 * Strategy (from OmniRoute):
 * 1. Compress prose into terse, high-density output
 * 2. Result: Up to 65% token savings on eligible content
 */

import { TerseCompressor, type CompressionLevel } from "./terse.js";

export type PipelineMode = "off" | "on";

export interface CompressionResult {
  original: string;
  compressed: string;
  savedTokens: number;
  savingPercent: number;
  mode: PipelineMode;
  techniquesUsed?: string[];
  rulesApplied?: string[];
}

export class CompressionPipeline {
  private terse: TerseCompressor;
  private mode: PipelineMode;

  constructor(mode: PipelineMode = "on", level: CompressionLevel = "full") {
    this.mode = mode;
    this.terse = new TerseCompressor(level);
  }

  setMode(mode: PipelineMode): void {
    this.mode = mode;
  }

  setLevel(level: CompressionLevel): void {
    this.terse.setLevel(level);
  }

  compress(text: string): CompressionResult {
    if (this.mode === "off" || text.length < 50) {
      return {
        original: text,
        compressed: text,
        savedTokens: 0,
        savingPercent: 0,
        mode: this.mode,
      };
    }

    const result = this.terse.compress(text);

    const savedTokens = Math.round((text.length - result.compressed.length) / 4);
    const savingPercent = text.length > 0
      ? Math.round((1 - result.compressed.length / text.length) * 100)
      : 0;

    return {
      original: text,
      compressed: result.compressed,
      savedTokens,
      savingPercent,
      mode: this.mode,
      techniquesUsed: result.bypassed ? [] : ["terse"],
      rulesApplied: result.bypassed ? [] : ["terse:compress"],
    };
  }

  compressMessages(messages: { role: string; content: string }[]): {
    messages: { role: string; content: string }[];
    totalSaved: number;
    totalPercent: number;
  } {
    if (this.mode === "off") {
      return { messages, totalSaved: 0, totalPercent: 0 };
    }

    let totalOriginal = 0;
    let totalCompressed = 0;

    const compressed = messages.map((msg) => {
      const result = this.compress(msg.content);
      totalOriginal += msg.content.length;
      totalCompressed += result.compressed.length;
      return { ...msg, content: result.compressed };
    });

    const totalSaved = Math.round((totalOriginal - totalCompressed) / 4);
    const totalPercent = totalOriginal > 0
      ? Math.round((1 - totalCompressed / totalOriginal) * 100)
      : 0;

    return { messages: compressed, totalSaved, totalPercent };
  }
}
