//! `waypoint chat`: one prompt, streamed by default.
//!
//! The TypeScript CLI posted `stream: false` and printed the answer once it had all
//! of it, so a 20-second generation showed nothing for 20 seconds. Three rules,
//! each a way this quietly breaks:
//!
//! - **Nothing is buffered.** The writer flushes per delta; an accumulator printed
//!   at the end passes every "content is right" assertion and is indistinguishable
//!   from `stream: false` until the reply is long.
//! - **`[DONE]` is the terminator**, not the end of the socket: a proxy can hold the
//!   socket open, and waiting for EOF hangs the command on a finished answer.
//! - **A partial frame is not a frame.** A chunk boundary lands anywhere, including
//!   mid-JSON, so the buffer is only consumed at `\n\n`.
//!
//! Reasoning deltas go to the second sink (stderr), so `waypoint chat ... >
//! answer.txt` captures the answer and not the model's scratchpad.

use std::io::Write;

use anyhow::{anyhow, Result};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use wp_types::{ChatRequest, Message, MessageContent, MessageRole};

use crate::cli::ChatArgs;
use crate::client::Client;
use crate::http::{HttpRequest, SseStream};
use crate::commands::failure_message;
use crate::output::Output;

/// The gateway's OpenAI surface.
pub const CHAT_PATH: &str = "/v1/chat/completions";

/// The terminal frame, byte for byte.
pub const DONE: &str = "[DONE]";

/// What a streamed reply produced.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Summary {
    /// Characters of answer text written.
    pub content_chars: usize,
    /// Characters of reasoning written to the secondary sink.
    pub reasoning_chars: usize,
    /// Whether `[DONE]` was seen. False means the stream was cut short.
    pub done: bool,
}

/// The request body, built from the shared [`ChatRequest`], so a wire name that
/// changes changes here too. Only `model`, `messages` and `stream` are set.
pub fn request_body(args: &ChatArgs, stream: bool) -> serde_json::Value {
    let request = ChatRequest {
        model: args.model.clone(),
        messages: vec![Message {
            role: MessageRole::User,
            content: MessageContent::Text(args.prompt.clone()),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        }],
        stream: Some(stream),
        ..ChatRequest::default()
    };
    serde_json::to_value(request).unwrap_or_else(|_| serde_json::json!({}))
}

#[derive(Debug, Deserialize)]
struct StreamFrame {
    #[serde(default)]
    choices: Vec<StreamChoice>,
    #[serde(default)]
    error: Option<StreamError>,
}

#[derive(Debug, Default, Deserialize)]
struct StreamChoice {
    #[serde(default)]
    delta: Delta,
}

#[derive(Debug, Default, Deserialize)]
struct Delta {
    #[serde(default)]
    content: Option<String>,
    /// DeepSeek spelling, which every compatible client ignores if it did not ask.
    #[serde(default)]
    reasoning_content: Option<String>,
}

#[derive(Debug, Deserialize)]
struct StreamError {
    #[serde(default)]
    message: String,
}

/// Run `waypoint chat`.
pub async fn run(client: &Client, args: &ChatArgs, out: Output) -> Result<()> {
    // Without a session this otherwise answers 401 `INVALID_TOKEN`, i.e. "broken token"
    // rather than "you never signed in".
    if !client.has_session() {
        return Err(anyhow!("not signed in; run `waypoint login` first"));
    }
    // A JSON document cannot be emitted incrementally, so `--json` forces the buffered path.
    if out.is_json() || args.no_stream {
        let answer = complete(client, args).await?;
        if out.is_json() {
            let document = serde_json::json!({ "model": args.model, "content": answer });
            println!("{}", out.json_value(&document)?);
        } else {
            println!("\n{answer}\n");
        }
        return Ok(());
    }

    let start = client
        .stream(HttpRequest::post(CHAT_PATH).with_body(request_body(args, true)))
        .await?;
    if !(200..300).contains(&start.status) {
        let body = drain(start.frames).await;
        return Err(anyhow!("{}", failure_message(start.status, &body, None)));
    }

    let mut stdout = std::io::stdout();
    let mut stderr = std::io::stderr();
    let summary = render_stream(start.frames, &mut stdout, &mut stderr).await?;
    println!();
    if !summary.done {
        eprintln!("note: the stream ended without [DONE]; the reply may be truncated.");
    }
    Ok(())
}

/// Post with `stream: false` and return the answer.
pub async fn complete(client: &Client, args: &ChatArgs) -> Result<String> {
    let response = client
        .send(HttpRequest::post(CHAT_PATH).with_body(request_body(args, false)))
        .await?;
    if !response.is_success() {
        return Err(anyhow!("{}", failure_message(response.status, &response.body, None)));
    }
    let completion: serde_json::Value = decode(&response.body)?;
    // The same lookup the TS CLI made: `data.choices?.[0]?.message?.content`.
    let answer = completion
        .pointer("/choices/0/message/content")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_owned();
    if answer.trim().is_empty() {
        return Err(anyhow!("No response received"));
    }
    Ok(answer)
}

/// Write deltas as they arrive; stop at `[DONE]`. Two sinks, so reasoning cannot be
/// mistaken for the answer and a test can assert on each separately.
pub async fn render_stream(
    mut frames: SseStream,
    sink: &mut impl Write,
    think: &mut impl Write,
) -> Result<Summary> {
    let mut buffer = String::new();
    let mut summary = Summary::default();
    while let Some(chunk) = frames.recv().await {
        // A carriage return is never part of an SSE frame this gateway sends, and
        // stripping it makes `\r\n\r\n` and a chunk boundary between `\r` and `\n`
        // both split correctly.
        buffer.push_str(&chunk.replace('\r', ""));
        while let Some(payload) = take_event(&mut buffer) {
            if payload.trim() == DONE {
                summary.done = true;
                return Ok(summary);
            }
            let frame: StreamFrame = decode(&payload)?;
            if let Some(error) = frame.error {
                return Err(anyhow!("stream failed: {}", error.message));
            }
            for choice in frame.choices {
                summary.reasoning_chars += write_delta(think, choice.delta.reasoning_content)?;
                summary.content_chars += write_delta(sink, choice.delta.content)?;
            }
        }
    }
    Ok(summary)
}

/// Write one delta and flush it. Returns the number of characters written.
fn write_delta(sink: &mut impl Write, delta: Option<String>) -> Result<usize> {
    let Some(delta) = delta.filter(|d| !d.is_empty()) else {
        return Ok(0);
    };
    sink.write_all(delta.as_bytes())?;
    sink.flush()?;
    Ok(delta.chars().count())
}

/// One complete SSE event's `data:` payload, removed from `buffer`. `None` while the
/// event is incomplete, and the caller waits for the next chunk.
fn take_event(buffer: &mut String) -> Option<String> {
    let end = buffer.find("\n\n")?;
    let event: String = buffer.drain(..end + 2).collect();
    event
        .lines()
        .find_map(|line| line.strip_prefix("data:").map(|payload| payload.trim().to_owned()))
}

/// Decode one JSON frame, reporting one this client cannot read rather than
/// silently dropping half a sentence.
fn decode<T: DeserializeOwned>(payload: &str) -> Result<T> {
    serde_json::from_str(payload)
        .map_err(|err| anyhow!("the gateway sent a frame this client cannot read: {err}"))
}

/// Read what a refused or failed stream already sent, so the error can quote it.
async fn drain(mut frames: SseStream) -> String {
    let mut body = String::new();
    while let Some(chunk) = frames.recv().await {
        body.push_str(&chunk);
    }
    body
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Collects each `write_all` call separately, which distinguishes streaming
    /// from buffering: one call means the answer was printed at the end.
    #[derive(Default)]
    struct Recorder {
        writes: Vec<String>,
    }

    impl Write for Recorder {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.writes.push(String::from_utf8_lossy(buf).into_owned());
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn args() -> ChatArgs {
        ChatArgs { prompt: "hello".to_owned(), model: "gpt-4o".to_owned(), no_stream: false }
    }

    fn text_frame(delta: &str) -> String {
        format!("data: {{\"choices\":[{{\"delta\":{{\"content\":\"{delta}\"}}}}]}}\n\n")
    }

    fn done() -> String {
        "data: [DONE]\n\n".to_owned()
    }

    /// Feed `chunks` through the stream and collect both sinks and the outcome.
    async fn drive(chunks: Vec<String>) -> (Recorder, Recorder, Result<Summary>) {
        let (sender, frames) = tokio::sync::mpsc::channel(8);
        for chunk in chunks {
            sender.send(chunk).await.expect("send");
        }
        drop(sender);
        let (mut sink, mut think) = (Recorder::default(), Recorder::default());
        let outcome = render_stream(frames, &mut sink, &mut think).await;
        (sink, think, outcome)
    }

    /// Each delta reaches the writer in its own call, before the next frame exists.
    #[tokio::test]
    async fn deltas_are_written_as_they_arrive() {
        let (sink, think, summary) =
            drive(vec![text_frame("Hel"), text_frame("lo"), done()]).await;
        let summary = summary.expect("stream");
        assert_eq!(sink.writes, vec!["Hel".to_owned(), "lo".to_owned()]);
        assert_eq!(summary.content_chars, 5);
        assert!(summary.done);
        assert!(think.writes.is_empty());
    }

    /// `[DONE]` ends the read: nothing after it is printed, and the socket is not
    /// waited on for EOF.
    #[tokio::test]
    async fn done_terminates_the_stream() {
        let chunks = vec![text_frame("Hello"), done(), text_frame(" MUST NOT PRINT")];
        let (sink, _think, summary) = drive(chunks).await;
        assert_eq!(sink.writes.concat(), "Hello");
        assert!(summary.expect("stream").done);
    }

    /// A frame split across chunks is held, not decoded and not dropped.
    #[tokio::test]
    async fn a_partial_frame_is_held_until_it_completes() {
        let halves = vec![
            "data: {\"choices\":[{\"delta\":{\"cont".to_owned(),
            "ent\":\"Hi\"}}]}\n\n".to_owned(),
        ];
        let (sink, _think, summary) = drive(halves).await;
        assert_eq!(sink.writes, vec!["Hi".to_owned()]);
        assert!(!summary.expect("stream").done, "no terminator was sent");
    }

    /// Reasoning must not be appended to the answer, or `> answer.txt` is useless.
    #[tokio::test]
    async fn reasoning_goes_to_the_secondary_sink() {
        let thinking = "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"think\"}}]}\n\n";
        let chunks = vec![thinking.to_owned(), text_frame("answer"), done()];
        let (sink, think, summary) = drive(chunks).await;
        assert_eq!(sink.writes.concat(), "answer");
        assert_eq!(think.writes.concat(), "think");
        assert_eq!(summary.expect("stream").reasoning_chars, 5);
    }

    /// An error frame mid-stream is reported, not printed as answer text.
    #[tokio::test]
    async fn an_error_frame_is_a_failure() {
        let chunks = vec!["data: {\"error\":{\"message\":\"upstream exploded\"}}\n\n".to_owned()];
        let (sink, _think, outcome) = drive(chunks).await;
        let error = outcome.expect_err("must fail");
        assert!(format!("{error}").contains("upstream exploded"));
        assert!(sink.writes.is_empty());
    }

    /// The body is the gateway's own `ChatRequest`, so the wire names are the
    /// server's and `stream` is a real boolean rather than a string.
    #[test]
    fn the_body_is_the_shared_chat_request() {
        let body = request_body(&args(), true);
        assert_eq!(body["model"], "gpt-4o");
        assert_eq!(body["stream"], true);
        assert_eq!(body["messages"][0]["role"], "user");
        assert_eq!(body["messages"][0]["content"], "hello");
        assert_eq!(request_body(&args(), false)["stream"], false);
    }
}
