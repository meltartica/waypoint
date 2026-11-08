/**
 * Every protocol's error envelope, defined ONCE.
 *
 * Four protocol families sit on this gateway and each one's clients parse their
 * own error shape: Waypoint's `{success:false}` would break all of them. Keeping
 * the mapping here rather than at each call site means the shapes cannot drift,
 * and it lets the outermost request boundary (which has no Hono context) produce
 * a protocol-correct error too - see `gateway-limits.ts`.
 */

export type Protocol = "anthropic" | "openai" | "gemini" | "ollama";

export interface ProtocolErrorEnvelope {
  status: number;
  body: unknown;
  headers: Record<string, string>;
}

export interface ProtocolErrorOptions {
  /**
   * Overrides the `code` field on the OpenAI envelope only.
   *
   * Anthropic and Gemini have closed, spec-defined vocabularies for their
   * classification field, so inventing a value there would be worse than reusing
   * the generic one; a specific code is only useful where clients actually read
   * it, which is the OpenAI-compatible surface.
   */
  code?: string;
}

/**
 * Build the envelope for an error.
 *
 * The CLASS follows the status, not a default.
 *
 * This used to hard-code the 401 spellings, so a 429 came back labelled
 * `authentication_error` / `invalid_api_key` - which tells a client to discard
 * its key and stop retrying, exactly backwards for a rate limit - and a 400 or a
 * 502 was labelled `invalid_api_key` too.
 */
export function protocolErrorEnvelope(
  protocol: Protocol,
  message: string,
  status = 401,
  options: ProtocolErrorOptions = {},
): ProtocolErrorEnvelope {
  /*
   * 401 and 403 are different failures and must not share a spelling.
   *
   * 401 means "this credential is not valid"; 403 means "it is valid and does not
   * allow this". Labelling a 403 `authentication_error` / `invalid_api_key` tells
   * a client to discard a working key — which is exactly what the model-policy and
   * MCP-permission gates produce, so the advice was actively wrong.
   */
  const unauthorized = status === 401;
  const forbidden = status === 403;
  const rate = status === 429;
  const upstream = status >= 500;

  let body: unknown;
  switch (protocol) {
    case "anthropic":
      body = {
        type: "error",
        error: {
          type: unauthorized
            ? "authentication_error"
            : forbidden
              ? "permission_error"
              : rate
                ? "rate_limit_error"
                : upstream
                  ? "api_error"
                  : "invalid_request_error",
          message,
        },
      };
      break;
    case "gemini":
      body = {
        error: {
          code: status,
          message,
          status: unauthorized
            ? "UNAUTHENTICATED"
            : forbidden
              ? "PERMISSION_DENIED"
              : rate
                ? "RESOURCE_EXHAUSTED"
                : upstream
                  ? "INTERNAL"
                  : status === 404
                    ? "NOT_FOUND"
                    : "INVALID_ARGUMENT",
        },
      };
      break;
    case "ollama":
      body = { error: message };
      break;
    case "openai":
    default:
      body = {
        error: {
          message,
          type: unauthorized || forbidden ? "invalid_request_error" : rate ? "rate_limit_error" : upstream ? "api_error" : "invalid_request_error",
          param: null,
          code:
            options.code ??
            (unauthorized
              ? "invalid_api_key"
              : forbidden
                ? "permission_denied"
                : rate
                  ? "rate_limit_exceeded"
                  : upstream
                    ? "provider_error"
                    : "invalid_request_error"),
        },
      };
      break;
  }

  return {
    status,
    body,
    headers: { "Content-Type": "application/json" },
  };
}
