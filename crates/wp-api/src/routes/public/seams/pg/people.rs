//! The caller's person-shaped context, read from Postgres and decrypted.
//!
//! ## Why this module exists at all
//!
//! Every public surface already calls `personal_prompt`, and the seam it reads from was a
//! stub that answered the empty context. That made personalization a **control with no
//! reader** — the failure mode `AGENTS.md` calls this repository's recurring bug class: the
//! dashboard saved rows, the request path asked for them, and the answer was always `default()`.
//!
//! ## Decryption belongs here, not in `wp-features`
//!
//! Every user-authored column is AES-256-GCM ciphertext (`v1:<iv>:<tag>:<data>`). The assembly
//! in `wp_features::person` documents that its inputs are already plaintext precisely so it
//! cannot match a keyword against an envelope. So the open happens once, here.
//!
//! ## A row that will not open is skipped, never passed on
//!
//! That is `decryptSafe` in the TypeScript source, and the rule is the same one that governs
//! the writes: a value that cannot be authenticated must not be used. Three consequences are
//! deliberate rather than incidental:
//!
//! - a **knowledge entry** or **quick answer** whose body will not open is dropped. A kept row
//!   would be a heading with nothing under it, and a `direct` answer with no body would end the
//!   turn with an empty reply — the worst of both.
//! - a **skill** whose document will not open is dropped, so `/skill <slug>` reports an unknown
//!   skill instead of injecting an empty document. Wrong, and the better of two wrongs.
//! - a **memory** or **profile field** that will not open simply does not contribute.
//!
//! ## No key is not an error here
//!
//! `PERSONALIZATION_KEY` unset is a state, and the write path refuses with 503 while this read
//! path answers whatever the plaintext columns hold. Marking the row `Unreadable` instead would
//! disable personalization on every instance that has not configured a key, which is a stricter
//! answer than "there is nothing to send".

use futures::future::BoxFuture;
use sqlx::PgPool;
use wp_core::PersonalCrypto;
use wp_db::models::knowledge::KnowledgeEntryRow;
use wp_db::models::memory::MemoryRow;
use wp_db::models::personalization::UserPersonalizationRow;
use wp_db::models::quick_answer::QuickAnswerRow;
use wp_db::models::skill::SkillRow;
use wp_features::person::{
    KnowledgeEntry, PersonContext, PersonalizationBlock, PersonalizationState, QuickAnswer,
    SkillEntry,
};

use super::super::People;

/// The stored profile, one row per user.
const PERSONALIZATION: &str = "SELECT * FROM user_personalization WHERE user_id = $1 LIMIT 1";

/// Active memories, newest first.
///
/// The cap is a prompt budget, not a page size: two hundred standing facts is already far past
/// what a model uses well, and an unbounded read would let one account's row count decide how
/// many tokens every request costs.
const MEMORIES: &str =
    "SELECT * FROM memories WHERE user_id = $1 AND active ORDER BY created_at DESC LIMIT 200";

/// Knowledge the viewer may read: their own, or a shared entry.
///
/// `scope = 'shared'` is readable by every account and editable by its author only, which is the
/// same predicate as [`KnowledgeEntryRow::access_for`] — repeated in SQL because filtering after
/// the read would pull another account's private rows into this process for no reason.
const KNOWLEDGE: &str = "SELECT * FROM knowledge_entries \
                         WHERE active AND (user_id = $1 OR scope = 'shared') \
                         ORDER BY created_at DESC LIMIT 200";

/// Skills the viewer may use: their own, or a public one. Same predicate as
/// [`SkillRow::usable_by`].
const SKILLS: &str = "SELECT * FROM skills \
                      WHERE active AND (user_id = $1 OR visibility = 'public') \
                      ORDER BY created_at DESC LIMIT 200";

/// The viewer's own canned answers.
const QUICK_ANSWERS: &str =
    "SELECT * FROM quick_answers WHERE user_id = $1 AND active ORDER BY created_at DESC LIMIT 200";

/// The production person-shaped reader.
#[derive(Clone)]
pub struct PgPeople {
    pool: PgPool,
}

impl PgPeople {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl People for PgPeople {
    fn context(
        &self,
        user_id: String,
        personalize: Option<bool>,
    ) -> BoxFuture<'_, PersonContext> {
        Box::pin(async move {
            let crypto = cipher();
            let pool = &self.pool;
            let user_id = user_id.as_str();
            if personalize == Some(false) {
                return PersonContext {
                    skills: skills_of(pool, user_id, crypto).await,
                    ..PersonContext::default()
                };
            }
            let (personalization, memories, knowledge, skills, quick_answers) = futures::join!(
                personalization_of(pool, user_id, crypto),
                memories_of(pool, user_id, crypto),
                knowledge_of(pool, user_id, crypto),
                skills_of(pool, user_id, crypto),
                answers_of(pool, user_id, crypto),
            );
            PersonContext {
                personalization,
                memories,
                knowledge,
                skills,
                quick_answers,
            }
        })
    }
}

/// The instance key, when there is a usable one.
///
/// A key that is present but too short is an error worth logging once here rather than five
/// times below: every read then behaves exactly like the unconfigured case, which is "the
/// ciphertext columns contribute nothing".
pub(crate) fn cipher() -> Option<&'static PersonalCrypto> {
    match PersonalCrypto::shared() {
        Ok(crypto) if crypto.is_available() => Some(crypto),
        Ok(_) => None,
        Err(err) => {
            tracing::warn!(error = %err, "personalization key is unusable; ciphertext is skipped");
            None
        }
    }
}

/// One stored value opened, or `None` when it is absent, blank or unopenable.
fn open(crypto: Option<&PersonalCrypto>, stored: Option<&str>) -> Option<String> {
    let plain = crypto?.open_safe(stored?)?;
    if plain.trim().is_empty() {
        None
    } else {
        Some(plain)
    }
}

/// A plaintext field, or `None` when it is absent or blank.
fn plain(stored: Option<&str>) -> Option<String> {
    stored
        .filter(|value| !value.trim().is_empty())
        .map(str::to_owned)
}

/// The profile row as the prompt reads it.
fn block_of(row: &UserPersonalizationRow, crypto: Option<&PersonalCrypto>) -> PersonalizationBlock {
    PersonalizationBlock {
        custom_instructions: open(crypto, row.custom_instructions.as_deref()),
        nickname: plain(row.nickname.as_deref()),
        occupation: open(crypto, row.occupation.as_deref()),
        more_info: open(crypto, row.more_info.as_deref()),
        tone: plain(row.tone.as_deref()),
        enabled: row.enabled,
    }
}

/// The state, distinguishing "never configured" from "the read failed".
async fn personalization_of(
    pool: &PgPool,
    user_id: &str,
    crypto: Option<&PersonalCrypto>,
) -> PersonalizationState {
    match sqlx::query_as::<_, UserPersonalizationRow>(PERSONALIZATION)
        .bind(user_id)
        .fetch_optional(pool)
        .await
    {
        // No row means never configured, which is not a refusal (see `PersonalizationState`).
        Ok(None) => PersonalizationState::Absent,
        Ok(Some(row)) => PersonalizationState::Present(block_of(&row, crypto)),
        Err(err) => {
            tracing::warn!(error = %err, user_id, "personalization read failed; sending none");
            PersonalizationState::Unreadable
        }
    }
}

async fn memories_of(pool: &PgPool, user_id: &str, crypto: Option<&PersonalCrypto>) -> Vec<String> {
    let rows = read::<MemoryRow>(pool, MEMORIES, user_id).await;
    memories_from(&rows, crypto)
}

async fn knowledge_of(
    pool: &PgPool,
    user_id: &str,
    crypto: Option<&PersonalCrypto>,
) -> Vec<KnowledgeEntry> {
    let rows = read::<KnowledgeEntryRow>(pool, KNOWLEDGE, user_id).await;
    knowledge_from(&rows, crypto)
}

async fn skills_of(pool: &PgPool, user_id: &str, crypto: Option<&PersonalCrypto>) -> Vec<SkillEntry> {
    let rows = read::<SkillRow>(pool, SKILLS, user_id).await;
    skills_from(&rows, crypto)
}

async fn answers_of(
    pool: &PgPool,
    user_id: &str,
    crypto: Option<&PersonalCrypto>,
) -> Vec<QuickAnswer> {
    let rows = read::<QuickAnswerRow>(pool, QUICK_ANSWERS, user_id).await;
    answers_from(&rows, crypto)
}

/// One statement, or nothing when it failed.
///
/// A failed read answers an empty list, not an error: one unreadable table must not fail a
/// generation request that would otherwise work, and the empty list is exactly "no context".
async fn read<T>(pool: &PgPool, sql: &str, user_id: &str) -> Vec<T>
where
    T: for<'r> sqlx::FromRow<'r, sqlx::postgres::PgRow> + Send + Unpin,
{
    match sqlx::query_as::<_, T>(sql).bind(user_id).fetch_all(pool).await {
        Ok(rows) => rows,
        Err(err) => {
            tracing::warn!(error = %err, user_id, "person-shaped read failed; sending none");
            Vec::new()
        }
    }
}

fn memories_from(rows: &[MemoryRow], crypto: Option<&PersonalCrypto>) -> Vec<String> {
    rows.iter()
        .filter(|row| row.is_injectable())
        .filter_map(|row| open(crypto, Some(row.content.as_str())))
        .collect()
}

fn knowledge_from(
    rows: &[KnowledgeEntryRow],
    crypto: Option<&PersonalCrypto>,
) -> Vec<KnowledgeEntry> {
    rows.iter()
        .filter(|row| row.active)
        // A heading with nothing under it is not knowledge, and a body that will not
        // authenticate is not text: drop the entry rather than inject the emptiness.
        .filter_map(|row| {
            let body = open(crypto, Some(row.body.as_str()))?;
            Some(KnowledgeEntry {
                title: row.title.clone(),
                body,
                keywords: row.keywords.clone(),
                active: row.active,
            })
        })
        .collect()
}

fn skills_from(rows: &[SkillRow], crypto: Option<&PersonalCrypto>) -> Vec<SkillEntry> {
    rows.iter()
        .filter(|row| row.active)
        .filter_map(|row| {
            let content = open(crypto, Some(row.content.as_str()))?;
            Some(SkillEntry {
                slug: row.slug.clone(),
                name: row.name.clone(),
                description: row.description.clone(),
                content,
                active: row.active,
            })
        })
        .collect()
}

fn answers_from(rows: &[QuickAnswerRow], crypto: Option<&PersonalCrypto>) -> Vec<QuickAnswer> {
    rows.iter()
        .filter(|row| row.active)
        .filter_map(|row| {
            let body = open(crypto, Some(row.body.as_str()))?;
            Some(QuickAnswer {
                id: row.id.clone(),
                title: row.title.clone(),
                body,
                triggers: row.trigger_list().into_iter().map(str::to_owned).collect(),
                direct: row.is_direct(),
                command: row.command.clone().filter(|value| !value.trim().is_empty()),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests;
