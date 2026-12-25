//! Keeps codes and login tokens out of anything an agent, a log or a chat could keep.

use serde_json::Value;

/// How codes start. T3 Code provider ids start with a small "ts-" and are not secret.
const CODE_STARTS: [&str; 2] = ["TS-", "SQ-"];
/// Shorter runs are ordinary words, such as "SQ-1".
const SHORTEST_SECRET: usize = 16;

/// Replaces every code and API key in `text` with its first three characters.
pub fn redact(text: &str) -> String {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find(word) {
        out.push_str(&rest[..start]);
        let run = &rest[start..];
        let end = run.find(|c| !word(c)).unwrap_or(run.len());
        let (run, after) = run.split_at(end);
        // JSON escapes can glue a letter to the front, as in "\nTS-...".
        let glued = usize::from(out.ends_with(char::from(92)));
        let key = [0, glued].into_iter().find(|at| run.get(*at..).is_some_and(|r| r.starts_with("sk-")));
        let secret = CODE_STARTS.iter().filter_map(|s| run.find(s)).min().or(key);
        match secret.filter(|at| run.len() - at >= SHORTEST_SECRET) {
            Some(at) => {
                out.push_str(&run[..at + 3]);
                out.push_str("[hidden]");
            }
            None => out.push_str(run),
        }
        rest = after;
    }
    out.push_str(rest);
    out
}

pub fn redact_json(value: &mut Value) {
    match value {
        Value::String(text) => *text = redact(text),
        Value::Array(all) => all.iter_mut().for_each(redact_json),
        Value::Object(map) => map.values_mut().for_each(redact_json),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hides_codes_and_keys_but_not_ordinary_words() {
        let code = "x7Kq2mXr91Tb_-".repeat(20);
        assert_eq!(redact(&format!("use TS-{code}, ok")), "use TS-[hidden], ok");
        assert_eq!(redact(&format!("\"a\\nSQ-{code}\"")), "\"a\\nSQ-[hidden]\"");
        let key = format!("sk-ant-{}", "a1B2".repeat(8));
        assert_eq!(redact(&format!("key {key}")), "key sk-[hidden]");
        let plain = "Codes start with TS- or SQ-. ts-sam-claude-code-1234567890 ask-the-friend-again é ok";
        assert_eq!(redact(plain), plain);
    }
}
