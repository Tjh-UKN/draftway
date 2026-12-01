use super::{now, AgentSession, Message, Result, Run, RunPhase};
use serde_json::{json, Value};
use std::sync::mpsc;

pub(super) struct Pending {
    pub parent_run: String,
    pub next_run: String,
    pub input: String,
    pub message: Message,
    pub reply: mpsc::Sender<Result<()>>,
    pub expired: bool,
}

pub(super) fn user_message(thread: Option<&str>, input: &str, content: Value, steering: bool) -> Value {
    let mut message = json!({"type":"user","uuid":input,"session_id":thread,
        "parent_tool_use_id":null,"message":{"role":"user","content":content}});
    if steering {
        // Let the current tool finish. If Claude reaches idle first, this input opens a new turn.
        message["priority"] = json!("next");
        message["origin"] = json!({"kind":"human"});
        message["client_composed"] = json!(true);
    }
    message
}

pub(super) fn mentions(value: &Value, input: &str) -> bool {
    value["user_message_uuid"].as_str() == Some(input)
        || value["user_message_uuids"].as_array().is_some_and(|ids| ids.iter().any(|id|id.as_str() == Some(input)))
}

pub(super) fn echoed(value: &Value, input: &str) -> bool {
    value["type"] == "user" && value["isReplay"] == true && value["uuid"].as_str() == Some(input)
}

pub(super) fn root(session: &AgentSession, value: &Value) -> bool {
    value["parent_tool_use_id"].is_null()
        && (value["type"] != "result" || value["origin"]["kind"] != "task-notification")
        && value["session_id"].as_str().is_none_or(|incoming| {
            session.source_id.as_deref().is_none_or(|own| own == incoming)
        })
}

pub(super) fn attributable(value: &Value) -> bool {
    matches!(value["type"].as_str(), Some("stream_event" | "assistant" | "result"))
        && (value["user_message_uuid"].is_string() || value["user_message_uuids"].as_array().is_some_and(|ids| !ids.is_empty()))
}

pub(super) fn matches_run(run: &Run, value: &Value) -> bool {
    run.source_turn_id.as_deref().is_some_and(|id|mentions(value,id))
        || run.claude_steers.iter().any(|id|mentions(value,id))
}

pub(super) fn accepts(pending: &Pending, value: &Value) -> bool {
    echoed(value, &pending.input) || (attributable(value) && mentions(value, &pending.input))
}

pub(super) fn can_record(session: &AgentSession, pending: &Pending) -> bool {
    session.runs.last().is_some_and(|run| {
        (run.id == pending.parent_run || run.id == pending.next_run) && !run.cancel_requested
            && (run.is_active() || run.state == "succeeded")
    })
}

pub(super) fn reserve_follow_up(session: &mut AgentSession, pending: &Pending) {
    if !session.runs.last().is_some_and(|run|run.id == pending.parent_run && !run.is_active()) {return;}
    let mut run = Run::start(pending.next_run.clone(), now(), Some(RunPhase::Submitting));
    run.source_turn_id = Some(pending.input.clone());
    session.requests.clear();
    session.error = None;
    session.runs.push(run);
}

pub(super) fn record(session: &mut AgentSession, pending: &Pending) {
    reserve_follow_up(session, pending);
    if let Some(run) = session.runs.last_mut() {
        if run.id == pending.parent_run {run.claude_steers.push(pending.input.clone());}
        run.advance_phase(RunPhase::Executing);
    }
    session.messages.push(pending.message.clone());
}
