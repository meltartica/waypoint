import { cn } from "@/lib/utils"

/**
 * Marks for the projects that credit this build but ship no icon in
 * `@lobehub/icons`.
 *
 * Each is a single-color drawing in `currentColor`, so it follows the theme the
 * way that icon set does. The outlines were lifted from each project's own
 * favicon: models.dev draws a black tile with a white "M.", OmniRoute a red
 * tile with a white node graph, and only the letterforms are kept here.
 */
type MarkProps = {
  size?: number
  className?: string
}

export function GithubMark({ size = 16, className }: MarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden
      className={cn("shrink-0", className)}
    >
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  )
}

export function ModelsDevMark({ size = 16, className }: MarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="165 197 270 204"
      fill="currentColor"
      aria-hidden
      className={cn("shrink-0", className)}
    >
      <path d="M176.04 397C174.162 397 172.473 396.347 170.971 395.04C169.657 393.733 169 392.053 169 390V208C169 205.947 169.657 204.267 170.971 202.96C172.473 201.653 174.162 201 176.04 201H202.228C205.044 201 207.109 201.747 208.423 203.24C209.924 204.733 210.957 205.853 211.52 206.6L263.333 301.52L315.709 206.6C316.084 205.853 316.929 204.733 318.243 203.24C319.745 201.747 321.904 201 324.719 201H350.907C352.972 201 354.662 201.653 355.976 202.96C357.29 204.267 357.947 205.947 357.947 208V390C357.947 392.053 357.29 393.733 355.976 395.04C354.662 396.347 352.972 397 350.907 397H322.185C320.308 397 318.712 396.347 317.398 395.04C316.084 393.733 315.427 392.053 315.427 390V276.88L279.665 343.52C278.726 345.2 277.506 346.693 276.004 348C274.503 349.307 272.531 349.96 270.091 349.96H256.856C254.416 349.96 252.445 349.307 250.943 348C249.441 346.693 248.221 345.2 247.282 343.52L211.52 276.88V390C211.52 392.053 210.863 393.733 209.549 395.04C208.235 396.347 206.639 397 204.762 397H176.04Z" />
      <path d="M392.422 397C390.357 397 388.668 396.347 387.354 395.04C386.039 393.733 385.382 392.053 385.382 390V358.64C385.382 356.587 386.039 354.907 387.354 353.6C388.668 352.293 390.357 351.64 392.422 351.64H423.96C426.025 351.64 427.715 352.293 429.029 353.6C430.343 354.907 431 356.587 431 358.64V390C431 392.053 430.343 393.733 429.029 395.04C427.715 396.347 426.025 397 423.96 397H392.422Z" />
    </svg>
  )
}

export function OmniRouteMark({ size = 16, className }: MarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden
      className={cn("shrink-0", className)}
    >
      <g stroke="currentColor" strokeWidth={1.7} strokeLinecap="round">
        <line x1="16" y1="13" x2="8" y2="8" />
        <line x1="16" y1="13" x2="24" y2="8" />
        <line x1="16" y1="19" x2="8" y2="24" />
        <line x1="16" y1="19" x2="24" y2="24" />
        <line x1="16" y1="13" x2="16" y2="5" />
        <line x1="16" y1="19" x2="16" y2="27" />
      </g>
      <g fill="currentColor">
        <circle cx="16" cy="16" r="3.6" />
        <circle cx="8" cy="8" r="2.8" />
        <circle cx="24" cy="8" r="2.8" />
        <circle cx="8" cy="24" r="2.8" />
        <circle cx="24" cy="24" r="2.8" />
        <circle cx="16" cy="5" r="2.3" />
        <circle cx="16" cy="27" r="2.3" />
      </g>
    </svg>
  )
}
