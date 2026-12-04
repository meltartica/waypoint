//! RFC 6238 vectors, the window, and the base32 rules.

use super::*;

/// The RFC 6238 SHA-1 secret, ASCII `12345678901234567890`.
const RFC_SECRET: &str = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

/// The counter, not the timestamp: the published vectors name counters, and the
/// code at T=59s must be the code for counter 1.
#[test]
fn the_code_hashes_the_counter_and_not_the_timestamp() {
    let secret = base32_decode(RFC_SECRET).expect("base32");
    assert_eq!(code_for_counter(&secret, 1), "287082");
    assert_eq!(code_for_counter(&secret, 37_037_036), "081804");
    assert_eq!(counter_at(1_111_111_109_000), 37_037_036);
    assert_eq!(counter_at(59_000), 1);
    assert_eq!(counter_at(60_000), 2);
    assert_eq!(current_code(RFC_SECRET, 59_000).as_deref(), Some("287082"));
    // Any moment inside a step yields that step's code, and the next step differs.
    assert_eq!(current_code(RFC_SECRET, 30_000), current_code(RFC_SECRET, 59_999));
    assert_ne!(current_code(RFC_SECRET, 59_999), current_code(RFC_SECRET, 60_000));
}

/// The previous and next steps are accepted, so clock drift does not reject a
/// correct code; two steps away is a guess and is refused.
#[test]
fn the_window_accepts_the_previous_and_next_step() {
    let now = 1_700_000_000_000;
    let secret = base32_decode(RFC_SECRET).expect("base32");
    let counter = counter_at(now);
    for offset in [-1i64, 0, 1] {
        let code = code_for_counter(&secret, (counter as i64 + offset) as u64);
        assert!(verify_code(RFC_SECRET, &code, now), "offset {offset} must be accepted");
    }
    let far = code_for_counter(&secret, counter + 2);
    assert!(!verify_code(RFC_SECRET, &far, now));
    let behind = code_for_counter(&secret, counter - 2);
    assert!(!verify_code(RFC_SECRET, &behind, now));
    // A widened window still refuses beyond itself.
    assert!(verify_code_with_window(RFC_SECRET, &far, now, 2));
    assert!(!verify_code_with_window(RFC_SECRET, &far, now, 1));
}

/// No early exit: every candidate is compared whether or not one matched, so the
/// loop's cost cannot depend on where in the window the hit was.
#[test]
fn every_window_candidate_is_compared_even_after_a_match() {
    let secret = base32_decode(RFC_SECRET).expect("base32");
    let counter = counter_at(1_700_000_000_000);
    let earlier = code_for_counter(&secret, counter - 1);
    let first = scan_window(&secret, &earlier, counter, 1);
    assert!(first.matched);
    assert_eq!(first.compared, 3, "a hit at the first candidate must not shorten the loop");
    let last = scan_window(&secret, &code_for_counter(&secret, counter + 1), counter, 1);
    assert!(last.matched);
    assert_eq!(last.compared, 3);
    let none = scan_window(&secret, "000000", counter, 1);
    assert!(!none.matched);
    assert_eq!(none.compared, 3);
}

/// Base32 is unpadded both ways round: an emitted secret has no `=`, and a value a
/// user pasted with one still decodes, because that `=` is what turns into
/// "invalid secret".
#[test]
fn base32_is_unpadded_and_lenient_about_what_a_human_pastes() {
    let raw = b"12345678901234567890";
    let encoded = base32_encode(raw);
    assert!(!encoded.contains('='));
    assert_eq!(base32_decode(&encoded).as_deref(), Some(raw.as_slice()));
    for variant in [
        encoded.to_lowercase(),
        format!("{encoded}===="),
        encoded.as_bytes()
            .chunks(4)
            .map(|c| std::str::from_utf8(c).expect("ascii"))
            .collect::<Vec<_>>()
            .join(" "),
    ] {
        assert_eq!(base32_decode(&variant).as_deref(), Some(raw.as_slice()), "{variant}");
    }
    assert_eq!(base32_decode(""), None);
    assert_eq!(base32_decode("0189"), None, "0, 1, 8 and 9 are not base32");
    assert_eq!(generate_secret(SECRET_BYTES).len(), 32);
}

/// The URI carries the secret unescaped and the issuer twice, and no `=` in the
/// secret parameter.
#[test]
fn the_otpauth_url_carries_an_unpadded_secret_and_the_issuer_twice() {
    let secret = generate_secret(SECRET_BYTES);
    let url = otpauth_url(&secret, "a@b.co", "Waypoint");
    assert!(url.starts_with("otpauth://totp/Waypoint%3Aa%40b.co?"));
    assert!(url.contains(&format!("secret={secret}")));
    assert!(url.contains("&issuer=Waypoint"));
    assert!(!url.contains("secret=GEZ="), "a padded secret breaks the widget: {url}");
}

/// Recovery codes are ten, grouped, from the unambiguous alphabet, and match
/// however a person retypes them.
#[test]
fn recovery_codes_are_writable_down_and_match_after_normalisation() {
    let codes = generate_backup_codes(10);
    assert_eq!(codes.len(), 10);
    for code in &codes {
        assert_eq!(code.len(), 11, "{code}");
        assert_eq!(code.as_bytes()[5], b'-');
        assert!(!code.chars().any(|c| "O01IL".contains(c)), "{code}");
    }
    assert_ne!(codes[0], codes[1]);
    let sample = &codes[0];
    assert!(backup_code_matches(sample, sample));
    assert!(backup_code_matches(sample, &sample.to_lowercase()));
    assert!(backup_code_matches(sample, &sample.replace('-', "")));
    assert!(backup_code_matches(sample, &sample.replace('-', " ")));
    assert!(!backup_code_matches(sample, &codes[1]));
    assert!(!backup_code_matches("", ""));
}
