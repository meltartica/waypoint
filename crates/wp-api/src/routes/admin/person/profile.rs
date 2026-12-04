//! `/personalization` — what the assistant knows about one person, and how it should talk to
//! them.
//!
//! One row per user, upserted on write, created lazily on first save rather than at signup: an
//! account that never opens this page has no row and no key material.
//!
//! ## The tone is a preset **id**, not a sentence
//!
//! A preset is a promise the app can keep: the sentence can be reworded or improved without
//! rewriting what every person already saved, and switching preset is one value rather than a
//! text edit they have to perform. [`tones`] therefore serves the ids **the prompt renderer can
//! turn into words** — `every_preset_this_api_serves_renders_a_sentence` fails the moment the
//! list and the renderer drift, which is exactly how a stored `professional` would silently
//! stop doing anything.
//!
//! ## `undefined` leaves a field alone; `null` clears it
//!
//! Collapsing the two would make it impossible to remove a nickname without rewriting the other
//! four fields. The upsert below therefore encrypts only the fields the body mentions, and the
//! `INSERT` path supplies the defaults for a row that does not exist yet.
//!
//! ## A failed decrypt reads as unset
//!
//! One row written under a key that has since been rotated must not take down the page that
//! exists to fix it: it reads as empty, the person retypes it, and the next save rewrites it.

use std::sync::Arc;

use axum::extract::State;
use axum::Json;
use serde_json::{json, Value};
use wp_db::models::personalization::UserPersonalizationRow;

use crate::routes::admin::gate::Who;
use crate::routes::admin::respond::{iso_opt, ok, ok_list, plain, Reply};
use crate::state::AppState;

use super::cipher;

/// One preset: the id stored, the label rendered, and the sentence it stands for.
pub(crate) struct TonePreset {
    /// Stored in `user_personalization.tone`.
    pub id: &'static str,
    /// What the settings page shows.
    pub label: &'static str,
    /// One line of help under the label.
    pub hint: &'static str,
}

/// The presets the prompt renderer knows, in the order the UI lists them.
///
/// `default` is the absence of a sentence rather than a sentence, which is why it has no
/// `tone_sentence` behind it.
pub(crate) const TONES: &[TonePreset] = &[
    TonePreset { id: "default", label: "Default", hint: "No tone instruction" },
    TonePreset { id: "friendly", label: "Friendly", hint: "Warm and conversational" },
    TonePreset { id: "concise", label: "Concise", hint: "Short sentences, no preamble" },
    TonePreset { id: "formal", label: "Formal", hint: "Formal and impersonal" },
    TonePreset { id: "playful", label: "Playful", hint: "Light humour where it fits" },
];

/// `GET /personalization/tones` — the server's vocabulary, so the client never hardcodes it.
///
/// `Who` is unread and still load-bearing: a tones list is personal-context vocabulary, and
/// every surface under this prefix is a signed-in surface (the coverage sweep fires each of
/// them with no credential and expects a 401).
pub(crate) async fn tones(_: Who) -> Reply {
    Ok(ok_list(
        TONES
            .iter()
            .map(|preset| json!({"id": preset.id, "label": preset.label, "hint": preset.hint}))
            .collect::<Vec<Value>>(),
    ))
}

/// One row as the page reads it. No row at all is the documented default: tone `default`,
/// `enabled: true`, nothing filled in.
pub(crate) fn row_json(row: Option<&UserPersonalizationRow>) -> Value {
    let available = cipher().is_ok();
    let open = |stored: Option<&String>| {
        stored.and_then(|value| cipher().ok().and_then(|crypto| crypto.open_safe(value)))
    };
    match row {
        None => json!({
            "customInstructions": Value::Null,
            "nickname": Value::Null,
            "occupation": Value::Null,
            "moreInfo": Value::Null,
            "tone": "default",
            "enabled": true,
            "updatedAt": Value::Null,
            "encryptionAvailable": available,
        }),
        Some(row) => json!({
            "customInstructions": open(row.custom_instructions.as_ref()),
            "nickname": open(row.nickname.as_ref()),
            "occupation": open(row.occupation.as_ref()),
            "moreInfo": open(row.more_info.as_ref()),
            "tone": row.tone_or_default(),
            "enabled": row.enabled,
            "updatedAt": iso_opt(Some(row.updated_at)),
            "encryptionAvailable": available,
        }),
    }
}

const SELECT: &str = "SELECT * FROM user_personalization WHERE user_id = $1";

pub(crate) async fn read(who: Who, State(state): State<Arc<AppState>>) -> Reply {
    let row = sqlx::query_as::<_, UserPersonalizationRow>(SELECT)
        .bind(who.user_id())
        .fetch_optional(&state.infra.pool)
        .await?;
    Ok(ok(row_json(row.as_ref())))
}

/// Upsert the row. `undefined` leaves a field alone, `null` clears it.
pub(crate) async fn save(
    who: Who,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let crypto = cipher()?;
    // `None` = not mentioned (leave alone); `Some(None)` = cleared; `Some(Some(text))` = set.
    let field = |name: &str| -> Result<Option<Option<String>>, crate::error::ApiError> {
        match body.get(name) {
            None => Ok(None),
            Some(Value::Null) => Ok(Some(None)),
            Some(Value::String(text)) if text.trim().is_empty() => Ok(Some(None)),
            Some(Value::String(text)) => Ok(Some(Some(
                crypto
                    .seal(text.trim())
                    .map_err(crate::error::ApiError::from)?,
            ))),
            Some(_) => Ok(Some(None)),
        }
    };
    let instructions = field("customInstructions")?;
    let nickname = field("nickname")?;
    let occupation = field("occupation")?;
    let more_info = field("moreInfo")?;
    let tone = body
        .get("tone")
        .and_then(Value::as_str)
        .map(|raw| if TONES.iter().any(|preset| preset.id == raw) { raw } else { "default" });
    let enabled = body.get("enabled").and_then(Value::as_bool);

    let row = sqlx::query_as::<_, UserPersonalizationRow>(
        "INSERT INTO user_personalization (id, user_id, custom_instructions, nickname, occupation, \
         more_info, tone, enabled, created_at, updated_at) \
         VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7,'default'),COALESCE($8,true), now(), now()) \
         ON CONFLICT (user_id) DO UPDATE SET \
         custom_instructions = CASE WHEN $9 THEN $3 ELSE user_personalization.custom_instructions END, \
         nickname = CASE WHEN $10 THEN $4 ELSE user_personalization.nickname END, \
         occupation = CASE WHEN $11 THEN $5 ELSE user_personalization.occupation END, \
         more_info = CASE WHEN $12 THEN $6 ELSE user_personalization.more_info END, \
         tone = COALESCE($7, user_personalization.tone), \
         enabled = COALESCE($8, user_personalization.enabled), \
         updated_at = now() RETURNING *",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(who.user_id())
    .bind(instructions.clone().flatten())
    .bind(nickname.clone().flatten())
    .bind(occupation.clone().flatten())
    .bind(more_info.clone().flatten())
    .bind(tone.map(str::to_owned))
    .bind(enabled)
    .bind(instructions.is_some())
    .bind(nickname.is_some())
    .bind(occupation.is_some())
    .bind(more_info.is_some())
    .fetch_one(&state.infra.pool)
    .await?;
    Ok(who.acted(ok(row_json(Some(&row)))))
}

/// Delete the row. The next read answers the defaults, which is what "reset" means here.
pub(crate) async fn clear(who: Who, State(state): State<Arc<AppState>>) -> Reply {
    sqlx::query("DELETE FROM user_personalization WHERE user_id = $1")
        .bind(who.user_id())
        .execute(&state.infra.pool)
        .await?;
    Ok(who.acted(plain()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **Every preset this API serves renders a sentence.** The list is the server's
    /// vocabulary and the sentence lives in the prompt renderer; a preset the renderer does not
    /// know would be stored, returned, and then contribute nothing to the prompt — a setting
    /// that saves successfully and does nothing, which is this repository's recurring bug.
    #[test]
    fn every_preset_this_api_serves_renders_a_sentence() {
        for preset in TONES {
            if preset.id == "default" {
                // The default is the absence of an instruction, and it must stay absent: a
                // sentence here would change every existing request's prefix.
                assert_eq!(
                    wp_features::person::prompt::tone_sentence(preset.id),
                    None
                );
                continue;
            }
            assert!(
                wp_features::person::prompt::tone_sentence(preset.id).is_some(),
                "{} is offered but the prompt renderer has no sentence for it",
                preset.id
            );
        }
    }

    /// No row at all is the documented default, not a 404: tone `default`, on, and nothing
    /// filled in. An absent row means ON — a fresh account has configured nothing, which is
    /// not a refusal.
    #[test]
    fn an_absent_row_reads_as_the_documented_default() {
        let view = row_json(None);
        assert_eq!(view["tone"], json!("default"));
        assert_eq!(view["enabled"], json!(true));
        assert_eq!(view["nickname"], Value::Null);
    }
}
