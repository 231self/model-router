//! Advisory only: candidates are already gated. A fraction of one allowance
//! must never be added to dollars or to the fraction of a different window.
use crate::types::{Candidate, RouteRequest};
use serde_json::{json, Value};

pub fn adjust(req: &RouteRequest, candidates: &mut [Candidate]) -> Value {
    let mut details = serde_json::Map::new();
    for candidate in candidates {
        let label = candidate.model.label();
        let Some(windows) = req.quota_evidence.get(&label).and_then(Value::as_array) else {
            continue;
        };
        if windows.len() > 32 {
            continue;
        }
        let mut largest = 0.0;
        let mut binding = None;
        for w in windows {
            let (Some(used), Some(capacity), Some(draw), Some(index)) = (
                w["used"].as_f64(),
                w["capacity"].as_f64(),
                w["draw"].as_f64(),
                w["index"].as_u64(),
            ) else {
                continue;
            };
            if used < 0.0 || capacity <= 0.0 || draw <= 0.0 || index >= 32 {
                continue;
            }
            if !matches!(
                w["unit"].as_str(),
                Some("credits" | "tokens" | "requests" | "USD")
            ) || !matches!(w["source"].as_str(), Some("local" | "provider"))
            {
                continue;
            }
            let threshold = req.settings.economics["quotaThreshold"]
                .as_f64()
                .unwrap_or(0.8)
                .clamp(0.0, 0.99);
            let cap = req.settings.economics["quotaScoreCap"]
                .as_f64()
                .unwrap_or(0.15)
                .clamp(0.0, 0.25);
            let penalty =
                cap * (((used + draw) / capacity - threshold) / (1.0 - threshold)).clamp(0.0, 1.0);
            if penalty > largest {
                largest = penalty;
                binding = Some(
                    json!({"window":index,"penalty":penalty,"used":used,"capacity":capacity,"draw":draw,"unit":w["unit"],"source":w["source"]}),
                );
            }
        }
        if let Some(info) = binding {
            candidate.score -= largest;
            details.insert(label, info);
        }
    }
    Value::Object(details)
}
