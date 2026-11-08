/**
 * A refusal caused by GATEWAY POLICY, not by a provider.
 *
 * The distinction matters for two reasons, and both were wrong before:
 *
 *  - **The status.** A provider failure is a 5xx; a policy refusal is a 4xx. The
 *    routing layer used to throw a bare `Error`, so a key restricted away from a
 *    model was answered as "All providers in fallback chain exhausted" with a
 *    502 — which reads as an outage and tells the caller to retry something that
 *    will never succeed.
 *  - **The request log.** A policy refusal never reached a provider, so it bills
 *    nothing and must not be recorded as a provider failure. Counting it would
 *    inflate the failure rate that the account-health and routing decisions are
 *    made from.
 *
 * Thrown where the policy is evaluated (the routing pool) and mapped to the
 * caller's own protocol envelope at the route, which is the only layer that knows
 * which envelope to use.
 */
export class GatewayPolicyError extends Error {
  /** HTTP status the route should answer with. */
  readonly status: number;
  /** Stable machine-readable code for the protocol envelope. */
  readonly code: string;

  constructor(message: string, code = "policy_denied", status = 403) {
    super(message);
    this.name = "GatewayPolicyError";
    this.status = status;
    this.code = code;
  }
}

export function isGatewayPolicyError(err: unknown): err is GatewayPolicyError {
  return err instanceof GatewayPolicyError;
}
