//! Invariant 1: every error uses its own protocol's envelope, labelled by STATUS.
//!
//! The scar this encodes: the envelope used to hard-code the 401 spellings, so a
//! 429 came back as `authentication_error` / `invalid_api_key` — which tells a
//! client to discard a working key and stop retrying, exactly backwards for a rate
//! limit — and a 400 or 502 was labelled `invalid_api_key` too.

use serde_json::{json, Value};
use wp_proto::error::{self, ErrorOptions};
use wp_proto::Protocol;

/// Every status the gateway answers with, and the class a client reads it as.
const STATUSES: [(u16, &str); 9] = [
    (400, "invalid"),
    (401, "auth"),
    (403, "permission"),
    (404, "not_found"),
    (413, "too_large"),
    (429, "rate"),
    (500, "upstream"),
    (502, "upstream"),
    (503, "upstream"),
];

fn expected_type(p: Protocol, class: &str) -> &'static str {
    match p.error_family() {
        Protocol::Anthropic => match class {
            "auth" => "authentication_error",
            "permission" => "permission_error",
            "rate" => "rate_limit_error",
            "upstream" => "api_error",
            _ => "invalid_request_error",
        },
        Protocol::Gemini => match class {
            "auth" => "UNAUTHENTICATED",
            "permission" => "PERMISSION_DENIED",
            "rate" => "RESOURCE_EXHAUSTED",
            "upstream" => "INTERNAL",
            "not_found" => "NOT_FOUND",
            _ => "INVALID_ARGUMENT",
        },
        Protocol::OpenAi => match class {
            "rate" => "rate_limit_error",
            "upstream" => "api_error",
            _ => "invalid_request_error",
        },
        _ => "",
    }
}

fn expected_openai_code(class: &str) -> &'static str {
    match class {
        "auth" => "invalid_api_key",
        "permission" => "permission_denied",
        "rate" => "rate_limit_exceeded",
        "too_large" => "request_too_large",
        "upstream" => "provider_error",
        _ => "invalid_request_error",
    }
}

fn classification(body: &Value, p: Protocol) -> String {
    match p.error_family() {
        Protocol::Anthropic | Protocol::OpenAi => {
            body["error"]["type"].as_str().unwrap_or_default().to_owned()
        }
        Protocol::Gemini => body["error"]["status"].as_str().unwrap_or_default().to_owned(),
        _ => String::new(),
    }
}

fn envelope(p: Protocol, status: u16) -> Value {
    error::error_body(p, status, "m", ErrorOptions::new())
}

#[test]
fn every_protocol_status_pair_carries_its_own_label() {
    for p in Protocol::ALL {
        for (status, class) in STATUSES {
            let body = envelope(p, status);
            if let Protocol::Ollama = p.error_family() {
                // No classification field at all: a client cannot misread a label it
                // is never given.
                assert_eq!(body, json!({"error": "m"}), "ollama/{status}");
                continue;
            }
            assert_eq!(
                classification(&body, p),
                expected_type(p, class),
                "{p:?}/{status}"
            );
            if p.error_family() == Protocol::OpenAi {
                assert_eq!(body["error"]["code"], expected_openai_code(class), "{p:?}/{status}");
                assert!(body["error"]["param"].is_null());
            }
            if p.error_family() == Protocol::Gemini {
                // Gemini echoes the numeric status as well as the string one.
                assert_eq!(body["error"]["code"], status);
            }
        }
    }
}

#[test]
fn no_status_but_401_may_name_authentication() {
    let auth_spellings = ["invalid_api_key", "authentication_error", "UNAUTHENTICATED"];
    for p in Protocol::ALL {
        for (status, _) in STATUSES {
            if status == 401 {
                continue;
            }
            let text = envelope(p, status).to_string();
            for spelling in auth_spellings {
                assert!(!text.contains(spelling), "{p:?}/{status} leaked {spelling}: {text}");
            }
        }
    }
}

#[test]
fn every_envelope_has_its_own_shape() {
    assert_eq!(
        envelope(Protocol::Anthropic, 429),
        json!({"type": "error", "error": {"type": "rate_limit_error", "message": "m"}})
    );
    assert_eq!(
        envelope(Protocol::Gemini, 429),
        json!({"error": {"code": 429, "message": "m", "status": "RESOURCE_EXHAUSTED"}})
    );
    assert_eq!(
        envelope(Protocol::OpenAi, 429),
        json!({"error": {
            "message": "m",
            "type": "rate_limit_error",
            "param": null,
            "code": "rate_limit_exceeded",
        }})
    );
    assert_eq!(envelope(Protocol::Ollama, 429), json!({"error": "m"}));
    // Responses answers in the OpenAI envelope, byte for byte, because Codex parses
    // the same shape.
    assert_eq!(envelope(Protocol::Responses, 429), envelope(Protocol::OpenAi, 429));
}

#[test]
fn the_gemini_404_is_not_found_rather_than_invalid_argument() {
    assert_eq!(envelope(Protocol::Gemini, 404)["error"]["status"], "NOT_FOUND");
    assert_eq!(envelope(Protocol::Gemini, 500)["error"]["status"], "INTERNAL");
}

#[test]
fn a_body_over_the_cap_is_labeled_request_too_large() {
    assert_eq!(envelope(Protocol::OpenAi, 413)["error"]["code"], "request_too_large");
    assert_eq!(envelope(Protocol::Responses, 413)["error"]["code"], "request_too_large");
    // Anthropic and Gemini vocabularies are closed; the generic member is used
    // rather than inventing one, and neither calls it an authentication failure.
    assert_eq!(envelope(Protocol::Anthropic, 413)["error"]["type"], "invalid_request_error");
    assert_eq!(envelope(Protocol::Gemini, 413)["error"]["status"], "INVALID_ARGUMENT");
}

#[test]
fn a_model_refusal_is_403_permission_denied_carrying_its_own_code() {
    let model = error::error_body(
        Protocol::OpenAi,
        403,
        "not permitted",
        ErrorOptions::new().code(error::CODE_MODEL_NOT_ALLOWED),
    );
    assert_eq!(model["error"]["code"], "model_not_allowed");
    // The TYPE stays a request error: a permission failure must never tell the
    // client its key is bad.
    assert_eq!(model["error"]["type"], "invalid_request_error");
    let resp = error::error_body(Protocol::Responses, 403, "not permitted", ErrorOptions::new());
    assert_eq!(resp["error"]["code"], "permission_denied");
}

#[test]
fn a_param_override_names_the_offending_member() {
    let body = error::error_body(
        Protocol::OpenAi,
        400,
        "bad",
        ErrorOptions::new().param("messages[0].role"),
    );
    assert_eq!(body["error"]["param"], "messages[0].role");
}

#[test]
fn the_error_response_is_json_and_never_carries_connection() {
    let headers = error::error_headers();
    assert_eq!(headers, vec![("Content-Type", "application/json")]);
    assert!(headers.iter().all(|(k, _)| !k.eq_ignore_ascii_case("connection")));
}

#[test]
fn mid_stream_errors_use_each_protocol_s_own_in_band_frame() {
    let text = |p: Protocol| String::from_utf8_lossy(&error::stream_error(p, "boom")).to_string();
    assert_eq!(text(Protocol::OpenAi), "data: {\"error\":{\"message\":\"boom\"}}\n\n");
    assert_eq!(text(Protocol::Ollama), "{\"error\":\"boom\"}\n");
    assert!(text(Protocol::Anthropic).starts_with("event: error\ndata: {"));
    assert!(text(Protocol::Anthropic).contains("\"api_error\""));
    assert!(text(Protocol::Responses).starts_with("event: error\ndata: {"));
    assert!(text(Protocol::Gemini).contains("\"code\":502"));
    // The OpenAI in-band frame deliberately carries no classification: a client
    // that saw a type mid-stream would act on it.
    assert!(!text(Protocol::OpenAi).contains("invalid"));
}
