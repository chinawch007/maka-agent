/*
 * Licensed to the Apache Software Foundation (ASF) under one
 * or more contributor license agreements.  See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership.  The ASF licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied.  See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */

use super::{Idle, RequestBody, Result};

use maka_agent_facts::model::prompt_source::WireFormat;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

#[derive(Clone, Default)]
pub(super) struct Slot(Arc<Mutex<State>>);
#[derive(Default)]
enum State {
    #[default]
    Fresh,
    Started,
    Held {
        connection: Idle,
        id: String,
        properties: Value,
    },
    Used,
}

pub(super) enum Dispatch {
    Ordinary,
    Parent {
        native: bool,
        properties: Value,
    },
    Replay,
    Steer {
        connection: Idle,
        parent: String,
        input: String,
    },
}

fn invalid(message: &'static str) -> super::super::Error {
    super::super::Error::Invalid(message.into())
}

pub(super) fn report(value: Value) {
    println!("STEER_BENCH {value}");
}

impl Slot {
    pub(super) async fn dispatch(&self, body: &mut RequestBody) -> Result<Dispatch> {
        let Ok(arm) = std::env::var("MAKA_STEER_BENCH") else {
            return Ok(Dispatch::Ordinary);
        };
        let Ok(tag) = std::env::var("MAKA_STEER_BENCH_TAG") else {
            return Ok(Dispatch::Ordinary);
        };
        let Ok(correction) = std::env::var("MAKA_STEER_BENCH_INPUT") else {
            return Ok(Dispatch::Ordinary);
        };
        if !matches!(arm.as_str(), "A" | "B")
            || !tag.starts_with("Synthetic release audit ")
            || tag.len() < 32
            || correction.len() < 16
        {
            return Err(invalid("invalid experiment settings"));
        }
        let properties = &mut body.properties;
        let Some(index) = body.prompt.len().checked_sub(1) else {
            return Ok(Dispatch::Ordinary);
        };
        let Some(wire) = body.prompt.wire(WireFormat::Responses) else {
            return Err(invalid("missing benchmark wire"));
        };
        let mut cursor = wire.open(index);
        let mut bytes = Vec::new();
        while let Some(chunk) = cursor
            .next()
            .await
            .map_err(|_| invalid("benchmark prompt unavailable"))?
        {
            if chunk.message_index != index || bytes.len() + chunk.bytes.len() > 2 * 1024 * 1024 {
                return Err(invalid("unexpected benchmark input"));
            }
            bytes.extend_from_slice(&chunk.bytes);
        }
        let item: Value =
            serde_json::from_slice(&bytes).map_err(|_| invalid("expected one message"))?;
        let Some(parts) = item["content"].as_array() else {
            return Err(invalid("expected message content"));
        };
        if item["role"] != "user" || parts.len() != 1 || parts[0]["type"] != "input_text" {
            return Err(invalid("benchmark requires one text message"));
        }
        let input = parts[0]["text"]
            .as_str()
            .ok_or_else(|| invalid("expected a text input"))?;
        let is_parent = input.contains(&tag);
        let is_child = input.contains(&correction);
        if is_parent == is_child {
            report(json!({"event":"invalid_fixture"}));
            return Err(invalid("unexpected benchmark message"));
        }
        let props = properties
            .as_object_mut()
            .ok_or_else(|| invalid("invalid benchmark envelope"))?;
        let removed = props
            .remove("tools")
            .and_then(|v| v.as_array().map(Vec::len))
            .unwrap_or(0);
        props.remove("tool_choice");
        let tool_count = properties["tools"].as_array().map_or(0, Vec::len);
        report(
            json!({"event":"dispatch","parent":is_parent,"correction":is_child,"tools":tool_count,"removedTools":removed,
            "model":properties["model"],"effort":properties["reasoning"]["effort"],"store":properties["store"]}),
        );
        if tool_count != 0
            || properties["store"] != false
            || !properties["conversation"].is_null()
            || !properties["previous_response_id"].is_null()
            || !properties["context_management"].is_null()
            || properties["model"] != "gpt-6.3-astra"
            || properties["reasoning"]["effort"] != "low"
        {
            return Err(invalid("unsupported steering benchmark settings"));
        }
        let mut slot = self.0.lock().unwrap();
        match (
            std::mem::replace(&mut *slot, State::Used),
            is_parent,
            arm.as_str(),
        ) {
            (State::Fresh, true, _) => {
                *slot = State::Started;
                Ok(Dispatch::Parent {
                    native: arm == "B",
                    properties: properties.clone(),
                })
            }
            (State::Started, false, "A") => Ok(Dispatch::Replay),
            (
                State::Held {
                    connection,
                    id,
                    properties: original,
                },
                false,
                "B",
            ) if original == *properties => Ok(Dispatch::Steer {
                connection,
                parent: id,
                input: input.to_owned(),
            }),
            (state, _, _) => {
                let reason = match state {
                    State::Held { .. } => "different_properties",
                    State::Used => "already_used",
                    State::Fresh => "missing_lane",
                    State::Started => "missing_parent",
                };
                report(json!({"event":"blocked","reason":reason}));
                Err(invalid(
                    "missing, repeated or incompatible benchmark request",
                ))
            }
        }
    }

    pub(super) fn retire(&self) {
        *self.0.lock().unwrap() = State::Used;
    }

    pub(super) fn hold(&self, connection: &Idle, id: &str, properties: Value) {
        *self.0.lock().unwrap() = State::Held {
            connection: Idle {
                socket: connection.socket.clone(),
                url: connection.url.clone(),
                headers: connection.headers.clone(),
                network: connection.network,
                baseline: None,
            },
            id: id.into(),
            properties,
        };
    }
}

pub(super) async fn submit(
    network: &dyn maka_agent_ports::model::Transport,
    connection: &Idle,
    parent: &str,
    input: String,
) -> Result<String> {
    let msg =
        json!({"type":"response.steer","previous_response_id":parent,"input":[{"role":"user","content":input}]}).to_string();
    report(json!({"event":"steer","bytes":msg.len()}));
    network
        .send_text(
            connection.socket.clone(),
            Box::pin(futures_util::stream::once(async move {
                Ok(bytes::Bytes::from(msg))
            })),
        )
        .await
        .map_err(|_| invalid("steering send outcome unknown"))?;
    let mut ack = false;
    let mut ended = false;
    let mut remaining = 16 * 1024 * 1024usize;
    loop {
        let (text, terminal, _, event) = super::receive(connection.socket.as_ref())
            .await
            .map_err(|_| invalid("steering read outcome unknown"))?;
        remaining = remaining
            .checked_sub(text.len())
            .ok_or_else(|| invalid("excessive parent response"))?;
        let response = &event["response"];
        match event["type"].as_str().unwrap_or("") {
            "error" | "response.steer.failed" | "response.failed" | "response.steer.pending" => {
                let err = if event["error"].is_object() {
                    &event["error"]
                } else {
                    &response["error"]
                };
                report(
                    json!({"event":"rejected","kind":event["type"],"code":err["code"],"type":err["type"],
                    "unsupported":err["message"].as_str().is_some_and(|s|s.contains("response.create") || s.contains("not supported") || s.contains("unsupported")), "param":err["param"]}),
                );
                return Err(invalid("rejected or pending native steering"));
            }
            "response.steer.accepted"
                if !ack && event["steer"]["previous_response_id"] == parent =>
            {
                report(json!({"event":"accepted"}));
                ack = true;
            }
            "response.completed" | "response.incomplete" if !ended && response["id"] == parent => {
                let reason = &response["incomplete_details"]["reason"];
                report(
                    json!({"event":"parent_end","kind":event["type"],"reason":reason,"usage":response["usage"]}),
                );
                if event["type"] == "response.incomplete" && reason != "steered" {
                    return Err(invalid("unexpected parent termination"));
                }
                ended = true;
            }
            "response.created"
                if ack
                    && ended
                    && response["id"]
                        .as_str()
                        .is_some_and(|id| !id.is_empty() && id != parent)
                    && (response["previous_response_id"].is_null()
                        || response["previous_response_id"] == parent) =>
            {
                report(json!({"event":"successor","model":response["model"]}));
                return Ok(text);
            }
            kind if terminal
                || ended
                || kind.starts_with("response.steer")
                || kind == "response.created" =>
            {
                report(json!({"event":"unexpected","kind":kind}));
                return Err(invalid("unexpected steering event order"));
            }
            _ => {}
        }
    }
}
