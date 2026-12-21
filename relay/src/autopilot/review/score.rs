use super::{
    jev::{Client, Error},
    paths::Rule,
};
use serde_json::{json, Value};
use std::collections::BTreeSet;

const BUDGET: usize = 48_000;
const MALFORMED: &str =
    "TypeSafe returned an incomplete or invalid score. No verdict is available.";

#[derive(Debug, Clone, Copy, PartialEq)]
enum Decision {
    Outside,
    Pass,
    Miss,
}

fn answer(answers: &Value, id: &str) -> Result<bool, Error> {
    let item = &answers[id];
    let value = item["noul"].as_f64().filter(|n| (0.0..=1.0).contains(n));
    match (item["type"].as_str(), value) {
        (Some("noul"), Some(score)) => Ok(score >= 0.5),
        _ => Err(Error::Failed(MALFORMED)),
    }
}

fn decode(raw: &str, count: usize) -> Result<Vec<Decision>, Error> {
    let reply: Value = serde_json::from_str(raw).map_err(|_| Error::Failed(MALFORMED))?;
    let answers = &reply["answers"];
    (0..count)
        .map(|i| {
            let belongs = answer(answers, &format!("b{i}"))?;
            let follows = answer(answers, &format!("f{i}"))?;
            Ok(match (belongs, follows) {
                (false, _) => Decision::Outside,
                (true, true) => Decision::Pass,
                (true, false) => Decision::Miss,
            })
        })
        .collect()
}

fn payload(path: &str, body: &str, rules: &[&Rule]) -> String {
    let mut questions = json!({});
    for (i, rule) in rules.iter().enumerate() {
        questions[format!("b{i}")] = json!({
            "type":"noul",
            "instructions":{"rule_path":rule.path,"rule":rule.markdown,
                "question":"Does the source file at `path` belong to this rule? Judge its path and the kind of code in `code` against `rule`."},
            "criteria":{"true":"This rule governs this file's language, layer, or path",
                "false":"This rule is about a different language, layer, or path and does not govern this file"}
        });
        questions[format!("f{i}")] = json!({
            "type":"noul",
            "instructions":{"rule":rule.markdown,
                "question":"From the rule below:\n`rule`\n\nDid the code follow the rules:\n`code`"},
            "criteria":{"true":"The code follows this rule","false":"The code violates at least one requirement in this rule"}
        });
    }
    json!({"model":"jev-latest","state":{"path":path,"code":body},"questions":questions})
        .to_string()
}

fn batch(client: &Client, path: &str, body: &str, rules: &[&Rule]) -> Result<Vec<Decision>, Error> {
    match client.ask(&payload(path, body, rules)) {
        Ok(raw) => decode(&raw, rules.len()),
        Err(Error::TooLarge) if rules.len() > 1 => {
            let (left, right) = rules.split_at(rules.len() / 2);
            let mut out = batch(client, path, body, left)?;
            out.extend(batch(client, path, body, right)?);
            Ok(out)
        }
        Err(Error::TooLarge) => {
            let cut = body
                .match_indices('\n')
                .map(|(i, _)| i + 1)
                .filter(|i| *i < body.len())
                .min_by_key(|i| i.abs_diff(body.len() / 2))
                .ok_or(Error::TooLarge)?;
            let (left, right) = body.split_at(cut);
            let a = batch(client, path, left, rules)?[0];
            let b = batch(client, path, right, rules)?[0];
            // When a single question overflows, a miss in either half wins.
            Ok(vec![match (a, b) {
                (Decision::Miss, _) | (_, Decision::Miss) => Decision::Miss,
                (Decision::Outside, _) => b,
                _ => a,
            }])
        }
        Err(e) => Err(e),
    }
}

fn windows(body: &str) -> Vec<&str> {
    if body.len() <= BUDGET {
        return vec![body];
    }
    let mut out = Vec::new();
    let mut start = 0;
    let mut lines = 0;
    for (i, _) in body.match_indices('\n') {
        lines += 1;
        let end = i + 1;
        if lines >= 200 || end - start >= 16_000 {
            out.push(&body[start..end]);
            start = end;
            lines = 0;
        }
    }
    if start < body.len() {
        out.push(&body[start..]);
    }
    out
}

fn batches<'a, 'b>(body: &str, rules: &'a [&'b Rule]) -> Vec<&'a [&'b Rule]> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut used = body.len();
    for (i, rule) in rules.iter().enumerate() {
        let cost = 2 * rule.markdown.len() + 800;
        if i > start && used + cost > BUDGET {
            out.push(&rules[start..i]);
            start = i;
            used = body.len();
        }
        used += cost;
    }
    if start < rules.len() {
        out.push(&rules[start..]);
    }
    out
}

pub(super) fn misses<'a>(
    client: &Client,
    path: &str,
    body: &str,
    rules: &[&'a Rule],
) -> Result<Vec<&'a Rule>, String> {
    let mut pending = rules.to_owned();
    let mut missed = BTreeSet::new();
    for window in windows(body) {
        if pending.is_empty() {
            break;
        }
        let mut next = Vec::new();
        for group in batches(window, &pending) {
            let scores = batch(client, path, window, group)?;
            for (&rule, decision) in group.iter().zip(scores) {
                // GoMind retires a rule on a pass. A later out-of-scope
                // window cannot erase a miss from an earlier one.
                if decision == Decision::Pass {
                    missed.remove(&rule.path);
                    continue;
                }
                if decision == Decision::Miss {
                    missed.insert(&rule.path);
                }
                next.push(rule);
            }
        }
        pending = next;
    }
    Ok(rules
        .iter()
        .copied()
        .filter(|r| missed.contains(&r.path))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_questions_must_be_valid_and_only_an_applicable_miss_counts() {
        let raw = json!({"answers":{
            "b0":{"type":"noul","noul":0.5},"f0":{"type":"noul","noul":0.499},
            "b1":{"type":"noul","noul":0.49},"f1":{"type":"noul","noul":0.1},
            "b2":{"type":"noul","noul":0.9},"f2":{"type":"noul","noul":0.5}
        }});
        assert_eq!(
            decode(&raw.to_string(), 3).ok(),
            Some(vec![Decision::Miss, Decision::Outside, Decision::Pass])
        );
        assert!(decode(&raw.to_string(), 4).is_err());
        for value in [
            json!(null),
            json!({"noul":0.5}),
            json!({"type":"noul","noul":1.1}),
            json!({"type":"noul","noul":"1"}),
        ] {
            let mut bad = raw.clone();
            bad["answers"]["f1"] = value;
            assert!(decode(&bad.to_string(), 3).is_err());
        }
    }

    #[test]
    fn windows_preserve_full_lines_and_utf8() {
        let line = format!("{}\n", "語".repeat(40));
        let body = line.repeat(500);
        let parts = windows(&body);
        assert_eq!(parts.concat(), body);
        assert!(parts
            .iter()
            .all(|part| part.ends_with('\n') && part.lines().count() <= 200));
        assert_eq!(windows(""), [""]);
    }
}
