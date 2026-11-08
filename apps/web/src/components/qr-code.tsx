import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * A QR code, drawn without a rendering library.
 *
 * Two-factor setup needs a scannable code, and the alternative to this file is a
 * dependency that ships an encoder plus a canvas renderer. The encoder is the
 * only hard part, and it is a few hundred lines of well-specified bit fiddling:
 * this implements the byte-mode path with Reed-Solomon error correction, and
 * picks the smallest of the standard versions that fits.
 *
 * Scope is deliberately narrow, and every limit is safe here because the value
 * is our OWN `otpauth://` URL (about 120 bytes), never arbitrary user text:
 *   - byte mode only (no numeric/alphanumeric/kanji packing)
 *   - error correction level M
 *   - versions 1 to 10 (up to 213 bytes; 10 keeps the module count at 57)
 *
 * A version is not "the grid size"; it is an index into a table of capacities,
 * block layouts and alignment-pattern positions, which is why those tables are
 * here rather than computed. Getting one entry wrong produces a code that looks
 * plausible and never scans, so `qr.test.ts` checks the encoder against the
 * published reference vector for "HELLO WORLD" in byte mode.
 */

/** Total codewords (data + error correction) per version, index 0 = version 1. */
const TOTAL_CODEWORDS = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346]

/** Error-correction codewords per BLOCK, at level M. */
const ECC_PER_BLOCK_M = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26]

/** Number of error-correction blocks, at level M. */
const ECC_BLOCKS_M = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5]

/**
 * Row/column centres of the alignment patterns, per version. Version 1 has none
 * (its three finder patterns already cover the corners), so it is empty.
 */
const ALIGNMENT_CENTRES: number[][] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
]

/**
 * Alignment patterns exist only from version 2. Version 1 has no coordinate
 * table: an empty array here would be read as "centres at 0", which would stamp
 * a finder-sized pattern over the corner. That mistake is not cosmetic, it made
 * version 1 grids wrong while every higher version looked fine.
 */
function alignmentCentres(version: number): number[] {
  return version < 2 ? [] : ALIGNMENT_CENTRES[version - 1]
}

/* -------------------------------------------------------------- GF(256) math */

/*
 * Reed-Solomon works over GF(256) with the QR polynomial 0x11D. The log/exp
 * tables turn multiplication into addition of exponents, which is what makes the
 * encoder loop short enough to read.
 */
const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
;(() => {
  let x = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = x
    LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]
})()

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return EXP[LOG[a] + LOG[b]]
}

/** The generator polynomial of the given degree: (x - a^0)(x - a^1)... */
function generatorPoly(degree: number): number[] {
  let poly = [1]
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0)
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], EXP[i])
    }
    poly = next
  }
  return poly
}

/**
 * The error-correction codewords for one block: the remainder of the data
 * polynomial divided by the generator, which is what polynomial long division
 * over this field reduces to.
 */
function eccCodewords(data: number[], eccCount: number): number[] {
  const generator = generatorPoly(eccCount)
  const remainder = new Array<number>(eccCount).fill(0)

  for (const byte of data) {
    const factor = byte ^ remainder[0]
    remainder.shift()
    remainder.push(0)
    for (let i = 0; i < eccCount; i++) remainder[i] ^= gfMul(generator[i + 1], factor)
  }

  return remainder
}

/**
 * The 18-bit version-information word for versions 7 and up: the 6-bit version
 * behind a BCH(18,6) code with generator 0x1F25. The residual is computed by
 * long division over GF(2), the same shape as the format-information code above
 * but with a different generator and a different payload width.
 */
function versionBits(version: number): number {
  const data = version << 12
  let residual = data
  for (let i = 17; i >= 12; i--) {
    if ((residual >> i) & 1) residual ^= 0x1f25 << (i - 12)
  }
  return data | residual
}

/**
 * The 30 modules that carry format information: 15 around the top-left finder and
 * 15 mirrored around the other two. `drawFormat` writes them; this list exists so
 * the data placement can skip them before the mask is even chosen.
 */
function formatStripPositions(size: number): [number, number][] {
  const positions: [number, number][] = []
  for (let i = 0; i < 15; i++) {
    if (i < 6) positions.push([i, 8])
    else if (i < 8) positions.push([i + 1, 8])
    else positions.push([size - 15 + i, 8])

    if (i < 8) positions.push([8, size - 1 - i])
    else positions.push([8, size - 15 + i])
  }
  positions.push([size - 8, 8]) // the always-dark module
  return positions
}

/* ------------------------------------------------------------------- encoder */

/** The smallest version 1-10 that holds `byteLength` bytes at level M. */
export function qrVersionFor(byteLength: number): number {
  for (let version = 1; version <= 10; version++) {
    // 4 bits of mode indicator, then the character count, then the payload.
    const countBits = version <= 9 ? 8 : 16
    const capacity = TOTAL_CODEWORDS[version - 1] - ECC_PER_BLOCK_M[version - 1] * ECC_BLOCKS_M[version - 1]
    const needed = 4 + countBits + byteLength * 8
    if (needed <= capacity * 8) return version
  }
  throw new Error(`A QR code cannot hold ${byteLength} bytes at error-correction level M.`)
}

/**
 * The finished module grid: `true` is a dark module. No quiet zone is added
 * here; the caller draws a margin so the code keeps its required white border on
 * any background.
 *
 * `version` and `mask` exist for TESTS, not for callers: pinning them is how the
 * suite reaches a specific block layout or proves all eight masks place their
 * format word correctly. Production code passes only the text.
 */
export function encodeQr(text: string, version?: number, mask?: number): boolean[][] {
  const bytes = Array.from(new TextEncoder().encode(text))
  const chosen = version ?? qrVersionFor(bytes.length)
  if (chosen < 1 || chosen > 10) throw new Error(`Unsupported QR version ${chosen}.`)
  if (mask !== undefined && (mask < 0 || mask > 7)) throw new Error(`Unsupported QR mask ${mask}.`)

  const totalCodewords = TOTAL_CODEWORDS[chosen - 1]
  const eccCount = ECC_PER_BLOCK_M[chosen - 1]
  const blockCount = ECC_BLOCKS_M[chosen - 1]
  const dataCodewords = totalCodewords - eccCount * blockCount

  /* ---------------------------------------------------------- data bit stream */
  const bits: number[] = []
  const push = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >> i) & 1)
  }

  push(0b0100, 4) // byte mode
  push(bytes.length, chosen <= 9 ? 8 : 16)
  for (const byte of bytes) push(byte, 8)

  // Terminator, then pad to a byte boundary, then the two alternating pad bytes.
  const capacityBits = dataCodewords * 8
  for (let i = 0; i < 4 && bits.length < capacityBits; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const data: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j]
    data.push(byte)
  }
  for (let i = 0; data.length < dataCodewords; i++) data.push(i % 2 === 0 ? 0xec : 0x11)

  /* ------------------------------------------------------------- block split */
  // Data is interleaved across the blocks in round-robin order, and the error
  // codewords are interleaved the same way afterwards.
  const shortBlockLength = Math.floor(dataCodewords / blockCount)
  const longBlockCount = dataCodewords % blockCount
  const dataBlocks: number[][] = []
  const eccBlocks: number[][] = []
  let cursor = 0

  for (let block = 0; block < blockCount; block++) {
    const length = shortBlockLength + (block >= blockCount - longBlockCount ? 1 : 0)
    const slice = data.slice(cursor, cursor + length)
    cursor += length
    dataBlocks.push(slice)
    eccBlocks.push(eccCodewords(slice, eccCount))
  }

  /*
   * Interleaving, which is where a block layout earns its keep: the data
   * codewords are taken from the blocks in round-robin order, so a burst of
   * damage spread across the symbol hits different blocks. Error codewords are
   * interleaved the same way, in a second pass.
   *
   * The two loops cannot be merged. They walk different sets of blocks with
   * different lengths, and the spec emits ALL data codewords before ANY error
   * codeword. Interleaving them together produces a grid that still looks like a
   * QR code, decodes under a tolerant reader on small versions, and fails on
   * anything from version 4 up.
   */
  const final: number[] = []
  const longest = Math.max(...dataBlocks.map((b) => b.length))
  for (let i = 0; i < longest; i++) {
    for (const block of dataBlocks) if (i < block.length) final.push(block[i])
  }
  for (let i = 0; i < eccCount; i++) {
    for (const block of eccBlocks) final.push(block[i])
  }

  /* ----------------------------------------------------------- matrix layout */
  const size = chosen * 4 + 17
  const modules: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  /** Modules that belong to a function pattern, so data must skip them. */
  const reserved: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))

  const setFunction = (row: number, col: number, dark: boolean) => {
    if (row < 0 || col < 0 || row >= size || col >= size) return
    modules[row][col] = dark
    reserved[row][col] = true
  }

  // Finder patterns (three corners) with their separators.
  const finder = (row: number, col: number) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const inside = r >= 0 && r <= 6 && c >= 0 && c <= 6
        const ring = r === 0 || r === 6 || c === 0 || c === 6
        const core = r >= 2 && r <= 4 && c >= 2 && c <= 4
        setFunction(row + r, col + c, inside && (ring || core))
      }
    }
  }
  finder(0, 0)
  finder(0, size - 7)
  finder(size - 7, 0)

  /*
   * Version information, needed from version 7 up. A reader can otherwise only
   * infer the version from the symbol size, and that inference is not always
   * safe: the same grid size can carry different block layouts at a different
   * error level. The 6-bit version is encoded with a BCH(18,6) code and written
   * TWICE, as a 3x6 block above the bottom-left finder and a 6x3 block left of
   * the top-right one.
   *
   * The tables below are the only version tables a symbol needs when the version
   * word is written out, which is why the encoder can stay small.
   */
  if (chosen >= 7) {
    const versionInfo = versionBits(chosen)
    for (let i = 0; i < 18; i++) {
      const dark = ((versionInfo >> i) & 1) === 1
      const row = Math.floor(i / 3)
      const col = i % 3
      // Top-right block: 6 rows of 3, ending 11 columns from the right edge.
      setFunction(row, size - 11 + col, dark)
      // Bottom-left block: the transpose, ending 11 rows from the bottom.
      setFunction(size - 11 + col, row, dark)
    }
  }

  // Timing patterns: alternating modules on row 6 and column 6.
  for (let i = 8; i < size - 8; i++) {
    setFunction(6, i, i % 2 === 0)
    setFunction(i, 6, i % 2 === 0)
  }

  /*
   * Reserve the two format-information strips NOW, before any data is placed.
   *
   * This is not cosmetic. `placeData` skips reserved cells, and the strips are
   * only marked reserved when `drawFormat` runs. During mask scoring `drawFormat`
   * runs for every candidate, so by the time the winning mask is placed the
   * strips are already reserved and the data flows around them. A caller that
   * pins a mask skips that scoring loop, so the strips were NOT reserved, the
   * data stream ran straight through all 15 positions, and every data module
   * after that point sat one bit late. Both grids still looked like QR codes.
   *
   * Marking the strip here, mask-independently, is what makes the two paths
   * identical.
   */
  for (const [row, col] of formatStripPositions(size)) reserved[row][col] = true

  // Alignment patterns, skipping the three corners the finders occupy.
  const centres = alignmentCentres(chosen)
  for (const row of centres) {
    for (const col of centres) {
      const onFinder =
        (row <= 8 && col <= 8) || (row <= 8 && col >= size - 9) || (row >= size - 9 && col <= 8)
      if (onFinder) continue
      for (let r = -2; r <= 2; r++) {
        for (let c = -2; c <= 2; c++) {
          const ring = Math.max(Math.abs(r), Math.abs(c))
          setFunction(row + r, col + c, ring !== 1)
        }
      }
    }
  }

  /*
   * Format information. Five bits of it (two of error level, three of mask) are
   * repeated around both finder patterns behind a fixed BCH(15,5) code, XORed
   * with 0x5412 so an all-zero format is never a valid-looking code.
   *
   * The two copies place the SAME 15-bit word in opposite traversal orders, so
   * `bit` below is indexed by placement slot, not by bit significance: the first
   * copy walks the word from its least significant bit, the second from its most
   * significant. Getting that backwards still produces a grid that looks right,
   * which is why the encoder is checked against a decoder and not by eye.
   */
  const FORMAT_LEVEL_M = 0b00
  /**
   * One bit of the format word, by PLACEMENT slot. The two copies place the same
   * 15-bit word in opposite traversal orders: the first copy walks it from its
   * least significant bit, the second from its most significant. Getting that
   * backwards still produces a grid that looks right, which is why the encoder is
   * checked against a decoder rather than by eye.
   */
  const formatBit = (format: number, slot: number, reversed: boolean) => {
    return ((format >> (reversed ? 14 - slot : slot)) & 1) === 1
  }
  const drawFormat = (mask: number) => {
    const data = (FORMAT_LEVEL_M << 3) | mask
    let value = data << 10
    for (let i = 14; i >= 10; i--) {
      if ((value >> i) & 1) value ^= 0b10100110111 << (i - 10)
    }
    const format = ((data << 10) | value) ^ 0b101010000010010

    for (let i = 0; i < 15; i++) {
      /*
       * First copy: up column 8 beside the top-left finder, then along row 8
       * beneath it and out to the bottom-left corner. The timing row and column
       * (both index 6) are skipped, which is why bit 6 jumps to row 7 and bit 8
       * leaves row 8 for `size - 7`.
       */
      const bit = formatBit(format, i, false)
      if (i < 6) setFunction(i, 8, bit)
      else if (i < 8) setFunction(i + 1, 8, bit)
      else setFunction(size - 15 + i, 8, bit)

      /*
       * Second copy: the same word read from its most significant bit, running
       * right to left along row 8 for the first eight slots and then bottom to
       * top up column 8, stopping one row short of the always-dark module.
       *
       * Both copies are checked by a reader, and a version-1 symbol is the only
       * one that can get away with neither.
       */
      if (i < 8) setFunction(8, size - 1 - i, formatBit(format, i, true))
      else setFunction(8, size - 15 + i, formatBit(format, i, true))
    }
    // The one module that is always dark, at the end of the second copy's run.
    setFunction(size - 8, 8, true)
  }

  const maskFn = (mask: number, row: number, col: number): boolean => {
    switch (mask) {
      case 0:
        return (row + col) % 2 === 0
      case 1:
        return row % 2 === 0
      case 2:
        return col % 3 === 0
      case 3:
        return (row + col) % 3 === 0
      case 4:
        return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0
      case 5:
        return ((row * col) % 2) + ((row * col) % 3) === 0
      case 6:
        return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0
      default:
        return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0
    }
  }

  /**
   * Walk the data modules: two columns at a time from the right edge, upwards
   * then downwards, skipping the vertical timing column.
   */
  const placeData = (mask: number) => {
    let bitIndex = 0
    let upward = true

    for (let right = size - 1; right > 0; right -= 2) {
      if (right === 6) right = 5 // column 6 is the timing pattern
      for (let step = 0; step < size; step++) {
        const row = upward ? size - 1 - step : step
        for (const col of [right, right - 1]) {
          if (reserved[row][col]) continue
          const byte = final[bitIndex >> 3]
          const bit = bitIndex < final.length * 8 ? ((byte >> (7 - (bitIndex & 7))) & 1) === 1 : false
          bitIndex++
          modules[row][col] = maskFn(mask, row, col) ? !bit : bit
        }
      }
      upward = !upward
    }
  }

  /*
   * Choose the mask the spec scores best. The score rewards long runs, large
   * same-colour blocks and finder-like patterns, so a poorly masked code can be
   * measurably harder for a scanner to lock onto.
   *
   * Each candidate is written onto the SAME grid and then undone, rather than
   * built on a copy: a fresh size x size array per mask per symbol is a lot of
   * churn for a control that is redrawn on every keystroke in the setup flow.
   * `reserved` is untouched by placement, so only `modules` needs restoring.
   */
  let bestMask = mask ?? 0
  let bestScore = Number.POSITIVE_INFINITY
  const beforePlacement = modules.map((row) => [...row])
  if (mask === undefined) {
    for (let candidate = 0; candidate < 8; candidate++) {
      placeData(candidate)
      // Format info is part of the grid, so it has to be in place before scoring.
      drawFormat(candidate)
      const score = penalty(modules, size)
      if (score < bestScore) {
        bestScore = score
        bestMask = candidate
      }
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) modules[r][c] = beforePlacement[r][c]
      }
    }
  } else {
    // Pinned for a test: the grid is still clean at this point, so there is
    // nothing to undo.
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) modules[r][c] = beforePlacement[r][c]
    }
  }

  placeData(bestMask)
  drawFormat(bestMask)

  return modules
}

/**
 * The spec's penalty score for a masked grid: runs of five or more, 2x2 blocks
 * of one colour, finder-like 1:1:3:1:1 patterns, and deviation from half dark.
 * Lower is better; the encoder picks the mask that minimises it.
 */
function penalty(modules: boolean[][], size: number): number {
  let score = 0

  // Rule 1: runs, in both directions.
  const runScore = (line: boolean[]) => {
    let total = 0
    let run = 1
    for (let i = 1; i < line.length; i++) {
      if (line[i] === line[i - 1]) run++
      else {
        if (run >= 5) total += 3 + (run - 5)
        run = 1
      }
    }
    if (run >= 5) total += 3 + (run - 5)
    return total
  }
  for (let r = 0; r < size; r++) score += runScore(modules[r])
  for (let c = 0; c < size; c++) score += runScore(modules.map((row) => row[c]))

  // Rule 2: 2x2 blocks of a single colour.
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c]
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) score += 3
    }
  }

  // Rule 3: the 1:1:3:1:1 finder ratio with four light modules on either side.
  const pattern = [true, false, true, true, true, false, true, false, false, false, false]
  const matches = (line: boolean[], start: number, seq: boolean[]) => {
    for (let i = 0; i < seq.length; i++) if (line[start + i] !== seq[i]) return false
    return true
  }
  for (let r = 0; r < size; r++) {
    for (let c = 0; c + 11 <= size; c++) {
      if (matches(modules[r], c, pattern)) score += 40
      if (matches(modules[r], c, [...pattern].reverse())) score += 40
    }
  }
  for (let c = 0; c < size; c++) {
    const column = modules.map((row) => row[c])
    for (let r = 0; r + 11 <= size; r++) {
      if (matches(column, r, pattern)) score += 40
      if (matches(column, r, [...pattern].reverse())) score += 40
    }
  }

  // Rule 4: how far the dark proportion is from 50%, in 5% steps.
  let dark = 0
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (modules[r][c]) dark++
  const percent = (dark * 100) / (size * size)
  score += Math.floor(Math.abs(percent - 50) / 5) * 10

  return score
}

/**
 * The code as an inline SVG.
 *
 * One `<path>` of horizontal runs rather than one `<rect>` per module: a version
 * 6 code is 41x41, and 1681 elements is a lot of DOM for a decoration. The dark
 * modules are drawn in `currentColor` so the code inherits the surface it sits
 * on, and the quiet zone is a real margin, not the SVG's own box.
 */
export function QrCode({
  value,
  className,
  size = 176,
  margin = 2,
}: {
  value: string
  className?: string
  /** Rendered edge length in pixels, quiet zone included. */
  size?: number
  /** Quiet zone in modules; the spec asks for at least 4. */
  margin?: number
}) {
  const modules = React.useMemo(() => {
    try {
      return encodeQr(value)
    } catch {
      return null
    }
  }, [value])

  if (!modules) return null

  const count = modules.length + margin * 2
  const runs: string[] = []
  for (let row = 0; row < modules.length; row++) {
    let start = -1
    for (let col = 0; col <= modules.length; col++) {
      const dark = col < modules.length && modules[row][col]
      if (dark && start < 0) start = col
      if (!dark && start >= 0) {
        runs.push(`M${start + margin} ${row + margin}h${col - start}v1h-${col - start}z`)
        start = -1
      }
    }
  }

  return (
    <svg
      role="img"
      aria-label="QR code for this authenticator link"
      viewBox={`0 0 ${count} ${count}`}
      width={size}
      height={size}
      className={cn("shrink-0 rounded-lg bg-white p-2 text-black", className)}
      shapeRendering="crispEdges"
    >
      <path d={runs.join("")} fill="currentColor" />
    </svg>
  )
}
