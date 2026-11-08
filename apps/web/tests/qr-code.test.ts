/*
 * The QR encoder is checked by DECODING what it produces, not by comparing grids
 * against a golden file.
 *
 * A golden file would have locked in four real bugs. Each of them still produced
 * a grid that looked like a QR code, and the first two were invisible to every
 * small symbol:
 *
 *  1. Alignment patterns were stamped from coordinates read out of an empty
 *     table for version 1, so a version-1 symbol got a finder-sized blob at its
 *     corner.
 *  2. The second copy of the format information read its bits from the wrong
 *     end, so a reader that checked the first copy and fell back to the second
 *     got a word it could not trust.
 *  3. Data and error codewords were interleaved in one pass instead of two,
 *     which is wrong from version 4 up.
 *  4. Version information (versions 7 and up) was never written at all.
 *
 * So the assertions here run a real decoder over the rendered bitmap, and the
 * payloads cover every version the encoder claims to support plus the boundary
 * lengths where the block layout changes.
 */
import { describe, expect, test } from "bun:test";
import jsQR from "jsqr";
import { encodeQr, qrVersionFor } from "../src/components/qr-code";
/**
 * Paint the module grid into an RGBA bitmap with a quiet zone and run jsQR over
 * it. The quiet zone is not optional: a scanner needs the margin to find the
 * symbol at all.
 *
 * The scale is retried across a small range because jsQR's grid sampling is not
 * perfectly scale-stable: a 49-module symbol at 5 px per module came back null
 * for every mask while the same grid decoded at 4 and 6. Retrying keeps the
 * assertion about the ENCODER rather than about one lucky raster size, and the
 * scale that works is not the same for every version.
 */
function decode(modules: boolean[][], quiet = 4): string | null {
  for (const scale of [4, 6, 3, 8, 10, 5]) {
    const text = decodeAtScale(modules, scale, quiet);
    if (text !== null) return text;
  }
  return null;
}

/** One raster attempt at a fixed number of pixels per module. */
function decodeAtScale(modules: boolean[][], scale: number, quiet = 4): string | null {
  const size = modules.length;
  const edge = (size + quiet * 2) * scale;
  const data = new Uint8ClampedArray(edge * edge * 4).fill(255);
  for (let y = 0; y < edge; y++) {
    for (let x = 0; x < edge; x++) {
      const col = Math.floor(x / scale) - quiet;
      const row = Math.floor(y / scale) - quiet;
      const dark =
        row >= 0 && col >= 0 && row < size && col < size && modules[row][col];
      const at = (y * edge + x) * 4;
      const value = dark ? 0 : 255;
      data[at] = value;
      data[at + 1] = value;
      data[at + 2] = value;
      data[at + 3] = 255;
    }
  }
  return jsQR(data, edge, edge)?.data ?? null;
}

describe("QR encoder round-trips through a decoder", () => {
  test("every payload length up to the version-10 capacity decodes", () => {
    // 213 bytes is the largest payload version 10 holds at level M, so this walks
    // every version boundary the encoder can reach.
    const failures: number[] = [];
    for (let length = 1; length <= 213; length++) {
      const text = "A".repeat(length);
      if (decode(encodeQr(text)) !== text) failures.push(length);
    }
    expect(failures).toEqual([]);
  });

  test("the grid size follows the version, and the version follows the length", () => {
    expect(encodeQr("A".repeat(14)).length).toBe(21); // version 1
    expect(encodeQr("A".repeat(15)).length).toBe(25); // version 2
    expect(encodeQr("A".repeat(213)).length).toBe(57); // version 10
    expect(qrVersionFor(213)).toBe(10);
    // One byte past the largest version this encoder implements must fail loudly
    // rather than silently produce a truncated symbol.
    expect(() => qrVersionFor(214)).toThrow();
  });

  test("a real otpauth payload decodes at every mask", () => {
    /*
     * The mask is chosen by the spec's penalty score, and a bad choice is the one
     * failure mode that survives every other check. Pinning each of the eight
     * proves the placement and the format word are right for all of them, not
     * just for whichever one the scorer happens to pick.
     */
    const text =
      "otpauth://totp/Waypoint:user@example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Waypoint&algorithm=SHA1&digits=6&period=30";
    for (let mask = 0; mask < 8; mask++) {
      expect(decode(encodeQr(text, undefined, mask))).toBe(text);
    }
  });

  test("versions 7 and up carry their version information", () => {
    /*
     * Version information exists only from version 7, and it is the one part of
     * the symbol that is nothing but a lookup table. A decoder that trusts the
     * table rejects an all-zero block, so this is the assertion that caught the
     * missing 18-bit word.
     */
    const text = "A".repeat(150);
    const modules = encodeQr(text);
    const size = modules.length;
    expect(size).toBe(49); // version 8
    // The 3x6 block sits at the top right, ending eleven columns from the edge.
    const block: boolean[] = [];
    for (let i = 0; i < 18; i++) {
      block.push(modules[Math.floor(i / 3)][size - 11 + (i % 3)]);
    }
    expect(block.some(Boolean)).toBe(true);
  });

  test("multi-byte text survives the byte-mode encoding", () => {
    const text = "Waypoint - clé de secours - 日本語 - emoji \u{1f512}";
    expect(decode(encodeQr(text))).toBe(text);
  });

  test("the function patterns are where a reader looks for them", () => {
    const modules = encodeQr("https://example.test", 4);
    const size = modules.length;

    // Finders: a 7x7 ring with a 3x3 core, dark on the outer edge.
    for (const [top, left] of [
      [0, 0],
      [0, size - 7],
      [size - 7, 0],
    ]) {
      expect(modules[top][left]).toBe(true);
      expect(modules[top + 1][left + 1]).toBe(false);
      expect(modules[top + 3][left + 3]).toBe(true);
      expect(modules[top + 6][left + 6]).toBe(true);
    }

    // Timing: alternating modules on row 6 and column 6.
    for (let i = 8; i < size - 8; i++) {
      expect(modules[6][i]).toBe(i % 2 === 0);
      expect(modules[i][6]).toBe(i % 2 === 0);
    }

    // The always-dark module, which sits just above the bottom-left finder.
    expect(modules[size - 8][8]).toBe(true);
  });

  test("encoding is deterministic, and a one-character change alters the grid", () => {
    const value =
      "otpauth://totp/Waypoint:user@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Waypoint";
    const flatten = (m: boolean[][]) => m.map((row) => row.join("")).join("|");
    expect(flatten(encodeQr(value))).toBe(flatten(encodeQr(value)));
    expect(flatten(encodeQr("otpauth://totp/A?secret=JBSWY3DPEHPK3PXP"))).not.toBe(
      flatten(encodeQr("otpauth://totp/B?secret=JBSWY3DPEHPK3PXP")),
    );
  });
});
