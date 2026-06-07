import type { Context } from "hono";

export class WaypointHttpError extends Error {
  statusCode: number;
  code: string;
  retryable: boolean;

  constructor(
    message: string,
    statusCode = 500,
    code = "INTERNAL_ERROR",
    retryable = false,
  ) {
    super(message);
    this.name = "WaypointHttpError";
    this.statusCode = statusCode;
    this.code = code;
    this.retryable = retryable;
  }
}

/** Hono-compatible global error handler middleware */
export function errorHandler(err: Error, c: Context) {
  if (err instanceof WaypointHttpError) {
    return c.json(
      {
        success: false,
        error: {
          code: err.code,
          message: err.message,
          retryable: err.retryable,
        },
      },
      err.statusCode as any,
    );
  }

  console.error("Unhandled error:", err);
  return c.json(
    {
      success: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "An unexpected error occurred",
        retryable: false,
      },
    },
    500,
  );
}
