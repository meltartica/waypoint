//! A person-shaped block must reach the **provider request**, not merely the assembler.
//!
//! The seam that reads the rows was a stub answering the empty context, and every test still
//! passed: the route called `personal_prompt`, the assembler produced nothing, and nothing
//! downstream could tell "this person stored no facts" from "nobody ever read the table". These
//! tests close that by asserting on what the adapter was handed — the one observable that
//! separates a wired path from a decorative one.

use std::sync::Arc;

use axum::http::StatusCode;
use wp_features::person::{
    PersonContext, PersonalizationBlock, PersonalizationState, QuickAnswer, SkillEntry,
};

use crate::routes::public::harness::{
    app, bearer, chat_body, post, seams_with_person, send, state_with, RecordingAdapter, Rows,
    StubPerson,
};

fn model() -> &'static str {
    "gpt-4o"
}

/// The stored fact arrives as a leading system message, and the user's own turn is untouched.
///
/// A memory is context, not a reply: nothing in the response body shows it, which is exactly
/// why the assertion has to be on the request.
#[tokio::test]
async fn a_stored_memory_travels_to_the_provider_request() {
    let adapter = RecordingAdapter::answering("fine");
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter.clone(), rows.clone(), model()));
    let token = bearer(&state);
    let person = StubPerson::with_memory("prefers rust");

    let response = send(
        &app(state, seams_with_person(person.clone())),
        post(
            "/v1/chat/completions",
            &chat_body(model(), false),
            Some(&token),
        ),
    )
    .await;

    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(adapter.buffered_calls(), 1, "one provider call");
    let seen = adapter.requests();
    assert_eq!(seen.len(), 1, "one request reached the provider");
    let messages = &seen[0].messages;
    let system = messages.first().expect("a first message");
    assert_eq!(system.role, wp_types::MessageRole::System, "the block leads");
    let text = match &system.content {
        wp_types::MessageContent::Text(text) => text.clone(),
        wp_types::MessageContent::Parts(_) => panic!("the person block is plain text"),
    };
    assert!(text.contains("prefers rust"), "the fact travelled: {text}");
    assert!(
        messages.iter().skip(1).all(|message| !matches!(
            &message.content,
            wp_types::MessageContent::Text(text) if text.contains("prefers rust")
        )),
        "the fact must not be duplicated into the user turn"
    );
    // The context was asked about **this** caller, not about nobody.
    assert_eq!(
        person.asked.lock().expect("lock").as_slice(),
        ["user-1".to_owned()],
        "the seam was asked about the caller"
    );
}

/// `personalize: false` must suppress the block even when the person has one.
#[tokio::test]
async fn personalize_false_keeps_the_memory_out_of_the_request() {
    let adapter = RecordingAdapter::answering("fine");
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter.clone(), rows.clone(), model()));
    let token = bearer(&state);

    let mut body = chat_body(model(), false);
    body["personalize"] = serde_json::json!(false);
    let response = send(
        &app(state, seams_with_person(StubPerson::with_memory("prefers rust"))),
        post("/v1/chat/completions", &body, Some(&token)),
    )
    .await;

    assert_eq!(response.status, StatusCode::OK);
    let seen = adapter.requests();
    assert_eq!(seen.len(), 1);
    let rendered = format!("{:?}", seen[0].messages);
    assert!(
        !rendered.contains("prefers rust"),
        "the switch must reach the assembly: {rendered}"
    );
}

fn person_with_memory_skill_and_direct() -> Arc<StubPerson> {
    StubPerson::holding(PersonContext {
        personalization: PersonalizationState::Present(PersonalizationBlock {
            enabled: true,
            ..PersonalizationBlock::default()
        }),
        memories: vec!["prefers rust".to_owned()],
        skills: vec![SkillEntry {
            slug: "deploy".to_owned(),
            name: "Deploy".to_owned(),
            description: "ship it".to_owned(),
            content: "deploy the service carefully".to_owned(),
            active: true,
        }],
        quick_answers: vec![QuickAnswer {
            id: "qa-1".to_owned(),
            title: "Greeting".to_owned(),
            body: "canned answer".to_owned(),
            triggers: vec!["hello".to_owned()],
            direct: true,
            command: None,
        }],
        ..PersonContext::default()
    })
}

async fn ask_with_person(
    question: &str,
    personalize: Option<bool>,
    person: &Arc<StubPerson>,
) -> (StatusCode, String, Vec<Option<bool>>, usize) {
    let adapter = RecordingAdapter::answering("fine");
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter.clone(), rows, model()));
    let token = bearer(&state);
    let mut body = chat_body(model(), false);
    body["messages"] = serde_json::json!([{ "role": "user", "content": question }]);
    if let Some(value) = personalize {
        body["personalize"] = serde_json::json!(value);
    }
    let response = send(
        &app(state, seams_with_person(person.clone())),
        post("/v1/chat/completions", &body, Some(&token)),
    )
    .await;
    let asked = person
        .asked_personalize
        .lock()
        .expect("lock")
        .clone();
    let rendered = adapter
        .requests()
        .iter()
        .map(|seen| format!("{:?}", seen.messages))
        .collect::<Vec<_>>()
        .join("\n");
    (response.status, rendered, asked, adapter.buffered_calls())
}

/// `personalize: false` tells the seam to load skills only, and the route keeps skills while
/// suppressing the person blocks and direct quick answers.
#[tokio::test]
async fn personalize_false_asks_skills_only_and_keeps_the_skill() {
    let person = person_with_memory_skill_and_direct();
    let (status, rendered, asked, buffered) =
        ask_with_person("hello /skill deploy", Some(false), &person).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(asked, [Some(false)], "the seam was asked for skills only");
    assert_eq!(buffered, 1, "a direct quick answer must not short-circuit");
    assert!(rendered.contains("deploy the service carefully"), "{rendered}");
    assert!(!rendered.contains("prefers rust"), "{rendered}");
    assert!(!rendered.contains("canned answer"), "{rendered}");
}

/// `personalize` absent or true preserves the full context load.
#[tokio::test]
async fn personalize_none_and_true_ask_for_the_full_context() {
    for (personalize, expected) in [(None, None), (Some(true), Some(true))] {
        let person = person_with_memory_skill_and_direct();
        let (status, rendered, asked, buffered) =
            ask_with_person("rust /skill deploy", personalize, &person).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(asked, [expected]);
        assert_eq!(buffered, 1);
        assert!(rendered.contains("prefers rust"), "{rendered}");
        assert!(rendered.contains("deploy the service carefully"), "{rendered}");
    }
}
