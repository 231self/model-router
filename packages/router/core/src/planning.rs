//! Optional recommendation only. `decision` always remains the ordinary route.
//! Host capabilities and numeric projections are inputs; the core cannot make
//! a provider call, read a brief or commit the proposed primary model.
use crate::types::RouteRequest;
use serde_json::{json, Value};

fn number(v: &Value) -> Option<f64> {
    v.as_f64().filter(|v| v.is_finite() && *v >= 0.0)
}
pub fn recommendation(req: &RouteRequest, ordinary: &Value) -> Option<Value> {
    let cfg = &req.settings.planning_delegate;
    let mode = cfg["mode"].as_str()?;
    if !matches!(mode, "active" | "observe")
        || req.kind != "primary"
        || ordinary["action"] != "decide"
    {
        return None;
    }
    let fallback = ordinary["log"]["chosen"].as_str()?;
    let pin = req.pin.as_ref();
    let current = pin.and_then(|p| p.model.as_ref()).map(|m| m.label());
    let ordinary_action = if current.as_deref() == Some(fallback) {
        "stay"
    } else {
        "switch"
    };
    let skip = |why: &str| json!({"mode":mode,"recommend":ordinary_action,"fallback":fallback,"reason":why});
    if req.role != "root" || pin.is_some_and(|p| p.forced) || req.session.agent_model.is_some() {
        return Some(skip("not-automatic-root"));
    }
    if ordinary["log"]["verdict"]["task"] != "plan" {
        return Some(skip("not-plan"));
    }
    let Some(primary) = current else {
        return Some(skip("no-pinned-primary"));
    };
    let Some(target) = cfg["model"].as_str() else {
        return Some(skip("no-target"));
    };
    let e = &req.planning_evidence;
    if e["boundary"] != "qualified" {
        return Some(skip("boundary-unavailable"));
    }
    let Some(primary_model) = req
        .pool
        .iter()
        .find(|m| m.reference().label() == primary && m.status != "deprecated")
    else {
        return Some(skip("primary-ineligible"));
    };
    let Some(delegate) = req
        .pool
        .iter()
        .find(|m| m.reference().label() == target && m.status != "deprecated")
    else {
        return Some(skip("target-ineligible"));
    };
    if (req.settings.pool.require_tools && !primary_model.capabilities.tools)
        || (req.turn.images > 0
            && !primary_model
                .capabilities
                .input
                .iter()
                .any(|kind| kind == "image"))
    {
        return Some(skip("primary-ineligible"));
    }
    if target == primary
        || target == "router/auto"
        || !e["authenticated"].as_bool().unwrap_or(false)
        || e["target"] != target
        || e["primary"] != primary
    {
        return Some(skip("target-ineligible"));
    }
    if e["warmPrimary"] != true
        || e["primaryCanExecute"] != true
        || e["planNeedsHelp"] != true
        || e["quotaPermits"] != true
    {
        return Some(skip("no-delegate-advantage"));
    }
    let input_cap = cfg["maxInputTokens"].as_u64().unwrap_or(2048).min(4096);
    let output_cap = cfg["maxOutputTokens"].as_u64().unwrap_or(512).min(1024);
    let deadline = cfg["timeoutMs"].as_u64().unwrap_or(8000).min(12000);
    let input = e["briefTokens"].as_u64().unwrap_or(u64::MAX);
    let primary_input = ordinary["envelope"]["estimatedInputTokens"]
        .as_u64()
        .unwrap_or(u64::MAX);
    if input == 0
        || input > input_cap
        || output_cap == 0
        || deadline == 0
        || input.saturating_add(output_cap) > delegate.limit.context
        || output_cap > delegate.limit.output
        || primary_input
            .saturating_add(output_cap)
            .saturating_add(req.settings.limits.expected_output_tokens)
            > primary_model.limit.context
    {
        return Some(skip("token-budget"));
    }
    let (Some(side), Some(tail), Some(savings), Some(budget)) = (
        number(&e["delegateUsd"]),
        number(&e["addedTailUsd"]),
        number(&e["avoidedSwitchUsd"]),
        number(&cfg["maxExtraUsd"]),
    ) else {
        return Some(skip("unknown-cost"));
    };
    if side + tail > budget || side + tail >= savings {
        return Some(skip("cost-budget"));
    }
    Some(
        json!({"mode":mode,"recommend":"delegate","fallback":fallback,"primary":primary,"target":target,
        "inputCap":input_cap,"outputCap":output_cap,"timeoutMs":deadline,"estimatedExtraUsd":side+tail,"reason":"planning-support"}),
    )
}
