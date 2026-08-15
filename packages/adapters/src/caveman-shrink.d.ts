declare module "caveman-shrink" {
  export interface CompressResult {
    compressed: string
    before: number
    after: number
  }

  export function compress(text: string, opts?: Record<string, unknown>): CompressResult
  export function compressDescriptionsInPlace(
    obj: Record<string, unknown>,
    fieldNames?: string[],
  ): void
  export function withProtectedSegments(
    text: string,
    transform: (s: string) => string,
  ): string
}