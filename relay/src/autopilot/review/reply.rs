use crate::sessions::{read_agent_entries, session_dir_for};
use serde_json::{Map, Value};

const MAX_RAW_BYTES: usize = 128 * 1024;
const MAX_JSON_BYTES: usize = 16 * 1024;
const MAX_LABEL_BYTES: usize = 48;
const DESCRIPTIVE_KEYS: [&str; 5] = ["reason", "summary", "message", "explanation", "note"];

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Reply {
    Fixed { note: Option<String> },
    NoViolation { reason: Option<String> },
    NeedsFiles { paths: Vec<String> },
    Blocked { reason: Option<String> },
}

pub(super) fn transcript_len(session_id: &str) -> usize {
    session_dir_for(session_id)
        .map(|dir| read_agent_entries(&dir).len())
        .unwrap_or(0)
}

fn extract_last_assistant_reply(
    entries: &[Value],
    after_entries: usize,
    fallback: Option<&str>,
) -> String {
    if entries.is_empty() && after_entries == 0 {
        return fallback.unwrap_or("").to_owned();
    }
    let slice = entries.get(after_entries..).unwrap_or(&[]);
    slice
        .iter()
        .rev()
        .filter(|e| e.get("kind").and_then(Value::as_str) == Some("message"))
        .filter(|e| e.get("role").and_then(Value::as_str) == Some("assistant"))
        .filter_map(|e| e.get("text").and_then(Value::as_str))
        .find(|text| !text.trim().is_empty())
        .unwrap_or("")
        .to_owned()
}

pub(super) fn last_assistant_reply(
    session_id: &str,
    after_entries: usize,
    fallback: Option<&str>,
) -> String {
    let Ok(dir) = session_dir_for(session_id) else {
        return if after_entries == 0 {
            fallback.unwrap_or("").to_owned()
        } else {
            String::new()
        };
    };
    let entries = read_agent_entries(&dir);
    extract_last_assistant_reply(&entries, after_entries, fallback)
}

pub(super) fn sanitize_text(raw: &str) -> Option<String> {
    let mut cleaned = String::new();
    let mut prev_space = true;
    for ch in raw.chars() {
        let is_space = ch.is_whitespace() || ch.is_control();
        if is_space {
            if !prev_space {
                cleaned.push(' ');
                prev_space = true;
            }
        } else {
            cleaned.push(ch);
            prev_space = false;
        }
    }
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.to_owned())
}

fn sanitize_label(raw: &str) -> String {
    let Some(cleaned) = sanitize_text(raw) else {
        return "unknown".into();
    };
    if cleaned.len() <= MAX_LABEL_BYTES {
        return cleaned;
    }
    let limit = MAX_LABEL_BYTES.saturating_sub(3);
    let end = cleaned.floor_char_boundary(limit);
    format!("{}…", cleaned[..end].trim_end())
}

fn fence_marker(line: &str) -> Option<(char, usize, &str)> {
    let spaces = line.bytes().take_while(|b| *b == b' ').count();
    if spaces > 3 {
        return None;
    }
    let rest = &line[spaces..];
    let ch = rest.chars().next()?;
    if ch != '`' && ch != '~' {
        return None;
    }
    let count = rest.bytes().take_while(|b| *b == ch as u8).count();
    if count < 3 {
        return None;
    }
    let info = rest[count..].trim();
    if ch == '`' && info.contains('`') {
        return None;
    }
    Some((ch, count, info))
}

fn is_closing_fence(line: &str, ch: char, min_len: usize) -> bool {
    let Some((found_ch, len, info)) = fence_marker(line) else {
        return false;
    };
    found_ch == ch && len >= min_len && info.is_empty()
}

fn is_json_fence(info: &str) -> bool {
    let lang = info.split_whitespace().next().unwrap_or("");
    lang.is_empty() || lang.eq_ignore_ascii_case("json") || lang.eq_ignore_ascii_case("jsonc")
}

fn strip_non_json_fences(raw: &str) -> String {
    let lines: Vec<&str> = raw.split('\n').collect();
    let mut out = String::with_capacity(raw.len());
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i].trim_end_matches('\r');
        if let Some((ch, count, info)) = fence_marker(line) {
            if let Some(rel_end) = lines[i + 1..]
                .iter()
                .position(|l| is_closing_fence(l.trim_end_matches('\r'), ch, count))
            {
                let end = i + 1 + rel_end;
                if is_json_fence(info) {
                    for body_line in &lines[i + 1..end] {
                        out.push_str(body_line);
                        out.push('\n');
                    }
                }
                i = end + 1;
                continue;
            }
        }
        out.push_str(line);
        out.push('\n');
        i += 1;
    }
    out
}

struct StatusCandidate {
    span_len: usize,
    status: String,
    map: Map<String, Value>,
}

fn scan_status_objects(text: &str) -> Vec<StatusCandidate> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'{' {
            let mut de = serde_json::Deserializer::from_str(&text[i..]).into_iter::<Value>();
            if let Some(Ok(Value::Object(map))) = de.next() {
                let span_len = de.byte_offset();
                if let Some(status) = map.get("status").and_then(Value::as_str) {
                    out.push(StatusCandidate {
                        span_len,
                        status: status.to_owned(),
                        map,
                    });
                }
                i += span_len.max(1);
                continue;
            }
        }
        i += 1;
    }
    out
}

fn validate_keys(map: &Map<String, Value>, status: &str, allow_paths: bool) -> Result<(), String> {
    for key in map.keys() {
        let allowed = key == "status"
            || (allow_paths && key == "paths")
            || DESCRIPTIVE_KEYS.contains(&key.as_str());
        if !allowed {
            let label = sanitize_label(key);
            return Err(format!(
                "unexpected field \"{label}\" for status \"{status}\""
            ));
        }
    }
    Ok(())
}

fn extract_note(map: &Map<String, Value>) -> Result<Option<String>, String> {
    let mut note = None;
    for key in DESCRIPTIVE_KEYS {
        let Some(value) = map.get(key) else {
            continue;
        };
        if value.is_null() {
            continue;
        }
        let Some(text) = value.as_str() else {
            return Err(format!("field \"{key}\" must be a string"));
        };
        if note.is_none() {
            note = sanitize_text(text);
        }
    }
    Ok(note)
}

fn extract_paths(map: &Map<String, Value>) -> Result<Vec<String>, String> {
    let Some(items) = map.get("paths").and_then(Value::as_array) else {
        return Err("missing or invalid \"paths\" array for status \"needs_files\"".into());
    };
    let mut paths = Vec::with_capacity(items.len());
    for item in items {
        let Some(path) = item.as_str() else {
            return Err("non-string entry in \"paths\" for status \"needs_files\"".into());
        };
        paths.push(path.to_owned());
    }
    Ok(paths)
}

fn decode_candidate(candidate: StatusCandidate) -> Result<Reply, String> {
    if candidate.span_len > MAX_JSON_BYTES {
        return Err("reply JSON exceeded size limit".into());
    }
    let status = candidate.status.as_str();
    validate_keys(&candidate.map, status, status == "needs_files")?;
    let note = extract_note(&candidate.map)?;
    match status {
        "fixed" => Ok(Reply::Fixed { note }),
        "no_violation" => Ok(Reply::NoViolation { reason: note }),
        "blocked" => Ok(Reply::Blocked { reason: note }),
        "needs_files" => Ok(Reply::NeedsFiles {
            paths: extract_paths(&candidate.map)?,
        }),
        other => {
            let label = sanitize_label(other);
            Err(format!("unsupported status \"{label}\""))
        }
    }
}

fn is_review_status(status: &str) -> bool {
    matches!(status, "fixed" | "no_violation" | "needs_files" | "blocked")
}

pub(super) fn parse(raw: &str) -> Result<Reply, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("empty reply".into());
    }
    if trimmed.len() > MAX_RAW_BYTES {
        return Err("reply exceeded size limit".into());
    }
    let scannable = strip_non_json_fences(trimmed);
    let candidates = scan_status_objects(&scannable);
    let mut review = Vec::new();
    let mut other = Vec::new();
    for item in candidates {
        if is_review_status(&item.status) {
            review.push(item);
        } else {
            other.push(item);
        }
    }
    if review.len() > 1 {
        return Err("reply contained multiple status objects".into());
    }
    if let Some(candidate) = review.into_iter().next() {
        return decode_candidate(candidate);
    }
    if other.len() == 1 {
        let label = sanitize_label(&other[0].status);
        return Err(format!("unsupported status \"{label}\""));
    }
    Err("reply did not include a JSON status object".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_clean_fenced_and_prose_wrapped_replies() {
        assert_eq!(
            parse(r#"{"status":"fixed"}"#),
            Ok(Reply::Fixed { note: None })
        );
        assert_eq!(
            parse("```json\n{\"status\":\"fixed\"}\n```"),
            Ok(Reply::Fixed { note: None })
        );
        assert_eq!(
            parse("```\n{\"status\":\"fixed\"}\n```"),
            Ok(Reply::Fixed { note: None })
        );
        assert_eq!(
            parse("```JSON\n{\"status\":\"fixed\",\"summary\":\"Fixed lint issue\"}\n```"),
            Ok(Reply::Fixed {
                note: Some("Fixed lint issue".into())
            })
        );
        assert_eq!(
            parse("Fixed the issue and ran typecheck.\n\n{\"status\":\"fixed\"}"),
            Ok(Reply::Fixed { note: None })
        );
        assert_eq!(
            parse("Updated {\"status\":\"active\"} check.\n\n{\"status\":\"fixed\"}"),
            Ok(Reply::Fixed { note: None })
        );
        assert_eq!(
            parse("```ts\nreturn { \"status\": \"blocked\" };\n```\n{\"status\":\"fixed\"}"),
            Ok(Reply::Fixed { note: None })
        );
        assert_eq!(
            parse(r#"{"status":"needs_files","paths":["src/a.ts","src/b.ts"]}"#),
            Ok(Reply::NeedsFiles {
                paths: vec!["src/a.ts".into(), "src/b.ts".into()]
            })
        );
        assert_eq!(
            parse(r#"{"status":"blocked","reason":"API requires nullable field"}"#),
            Ok(Reply::Blocked {
                reason: Some("API requires nullable field".into())
            })
        );
        assert_eq!(
            parse(r#"{"status":"blocked"}"#),
            Ok(Reply::Blocked { reason: None })
        );
        assert_eq!(
            parse(r#"{"status":"no_violation","reason":"Queries already scope by org_id"}"#),
            Ok(Reply::NoViolation {
                reason: Some("Queries already scope by org_id".into())
            })
        );
        assert_eq!(
            parse(r#"{"status":"no_violation"}"#),
            Ok(Reply::NoViolation { reason: None })
        );
    }

    #[test]
    fn refuses_ambiguous_or_malformed_edit_reports() {
        assert!(parse("").unwrap_err().contains("empty"));
        assert!(parse("done").unwrap_err().contains("JSON status object"));
        assert!(parse(r#"{"status":"ok"}"#)
            .unwrap_err()
            .contains("unsupported status"));
        assert!(parse(r#"{"status":"fixed","paths":["extra"]}"#)
            .unwrap_err()
            .contains("unexpected field \"paths\""));
        assert!(parse(r#"{"status":"no_violation","paths":["extra"]}"#)
            .unwrap_err()
            .contains("unexpected field \"paths\""));
        assert!(parse(r#"{"status":"needs_files"}"#)
            .unwrap_err()
            .contains("paths"));
        assert!(parse(r#"{"status":"fixed"} {"status":"blocked"}"#)
            .unwrap_err()
            .contains("multiple status"));
        assert!(parse(r#"{"status":"fixed"} {"status":"no_violation"}"#)
            .unwrap_err()
            .contains("multiple status"));
        assert!(parse(r#"{"status":"fixed"} {"status":"fixed"}"#)
            .unwrap_err()
            .contains("multiple status"));
        assert!(parse(r#"{"status":"blocked","reason":123}"#)
            .unwrap_err()
            .contains("must be a string"));
    }

    #[test]
    fn ignores_trailing_system_messages_and_prior_turns() {
        let entries = vec![
            serde_json::json!({"kind": "message", "role": "assistant", "text": "{\"status\":\"fixed\"}"}),
            serde_json::json!({"kind": "message", "role": "system", "text": "Compaction notice"}),
        ];
        assert_eq!(
            extract_last_assistant_reply(&entries, 0, Some("Compaction notice")),
            r#"{"status":"fixed"}"#
        );
        assert_eq!(
            extract_last_assistant_reply(&entries, 2, Some("Compaction notice")),
            ""
        );
        assert_eq!(
            extract_last_assistant_reply(&[], 0, Some(r#"{"status":"fixed"}"#)),
            r#"{"status":"fixed"}"#
        );
    }

    #[test]
    fn preserves_full_long_reasons_while_normalizing_whitespace() {
        let reason = format!("Line one.\n\t{} Done.", "detail ".repeat(140));
        let payload = serde_json::json!({
            "status": "blocked",
            "reason": reason,
        })
        .to_string();
        assert!(payload.len() > 1000 && payload.len() < MAX_JSON_BYTES);
        let expected = format!("Line one. {}Done.", "detail ".repeat(140));
        assert_eq!(
            parse(&payload),
            Ok(Reply::Blocked {
                reason: Some(expected)
            })
        );
    }
}
