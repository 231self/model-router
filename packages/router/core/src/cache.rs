//! Read-only trajectory comparison. No route action, pin mutation, or judge call.
use crate::score::{price_at, PROJECTION_HORIZON_CAP};
use crate::types::{ModelRef, PoolModel, RouteRequest};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Basis {
    model: ModelRef,
    // The adapter verifies scope and remaining lifetime before supplying heat.
    read_share: Option<f64>,
    remaining_ms: u64,
    ttl_ms: u64,
    refresh_on_hit: bool,
    primes_on_write: bool,
    read_price_known: bool,
    write_rule: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Comparison {
    stay: Basis,
    switch: Basis,
    input: u64,
    suffix: u64,
    output: u64,
    interval_ms: u64,
    margin: f64,
}

fn trajectory(req: &RouteRequest, c: &Comparison, basis: &Basis, cold: bool) -> Option<Vec<f64>> {
    let m: &PoolModel = req
        .pool
        .iter()
        .find(|m| m.reference().label() == basis.model.label())?;
    if m.cost.is_empty() {
        return None;
    }
    let horizon = req.settings.pin.max_turns.clamp(1, PROJECTION_HORIZON_CAP);
    let budget = (m.limit.context as f64 * req.settings.limits.context_fit_ratio) as u64;
    let ratio = req.settings.pin.cache_hit_ratio.clamp(0.0, 1.0);
    let mut input = c.input;
    let mut remaining = if cold {
        0
    } else {
        basis.remaining_ms.min(basis.ttl_ms)
    };
    let mut share = if cold {
        0.0
    } else {
        basis.read_share.unwrap_or(0.0).clamp(0.0, 1.0)
    };
    let mut turns = Vec::with_capacity(horizon as usize);
    for _ in 0..horizon {
        if budget > 0 && input > budget {
            input = budget / 4;
            remaining = 0;
        }
        let (ordinary, output_rate, read_rate, write) = price_at(m, input);
        let write_rate = match basis.write_rule.as_str() {
            "total" => write,
            "surcharge" => ordinary + write,
            _ => ordinary,
        };
        let prefix = input.saturating_sub(c.suffix.min(input));
        let reads = if remaining > 0 && ratio > 0.0 && basis.read_price_known {
            (prefix as f64 * share).min(prefix as f64)
        } else {
            0.0
        };
        let writes = if basis.primes_on_write && remaining == 0 {
            prefix as f64
        } else {
            0.0
        };
        let fresh = input as f64 - reads - writes;
        let usd = (fresh * ordinary
            + reads * read_rate
            + writes * write_rate
            + c.output as f64 * output_rate)
            / 1_000_000.0;
        if !usd.is_finite() {
            return None;
        }
        turns.push(usd);
        if (writes > 0.0 && basis.primes_on_write) || (reads > 0.0 && basis.refresh_on_hit) {
            remaining = basis.ttl_ms;
            if writes > 0.0 {
                share = ratio;
            }
        }
        // Unknown time to next turn gives no projected credit. A documented
        // priming rule can establish reuse even if write rates are unknown;
        // such a write is priced as ordinary input above.
        remaining = if c.interval_ms == 0 {
            0
        } else {
            remaining.saturating_sub(c.interval_ms)
        };
        input = input.saturating_add(c.suffix);
    }
    Some(turns)
}

pub fn compare(req: &RouteRequest) -> Option<Value> {
    totals(req, req.projection.as_ref()?)
}

/// Normal routes start cold unless an adapter has supplied a matching,
/// scoped, unexpired snapshot. Never infer initial heat from a policy entry.
/// Catalog cache rates alone don't establish a lifetime or priming rule.
pub fn for_switch(
    req: &RouteRequest,
    incumbent: &PoolModel,
    challenger: &PoolModel,
    input: u64,
    suffix: u64,
) -> Option<Value> {
    let policy = &req.settings.economics;
    let basis = |model: &PoolModel| {
        let reference = model.reference();
        let cfg = &policy["cacheModels"][reference.label()];
        let snap = &req.cache_snapshot;
        let warm = snap["model"] == reference.label()
            && matches!(snap["source"].as_str(), Some("measured" | "assumed"));
        Basis {
            model: reference,
            read_share: if warm {
                snap["readShare"].as_f64()
            } else {
                None
            },
            remaining_ms: if warm {
                snap["remainingMs"].as_u64().unwrap_or(0)
            } else {
                0
            },
            ttl_ms: cfg["ttlMs"].as_u64().unwrap_or(0),
            refresh_on_hit: cfg["clock"] == "hit-refresh",
            primes_on_write: cfg["primesOnWrite"] == true,
            read_price_known: cfg["readPriceKnown"] == true,
            write_rule: cfg["writeRule"].as_str().unwrap_or("").to_string(),
        }
    };
    let mut report = totals(
        req,
        &Comparison {
            stay: basis(incumbent),
            switch: basis(challenger),
            input,
            suffix,
            output: req.settings.limits.expected_output_tokens,
            interval_ms: policy["intervalMs"].as_u64().unwrap_or(0),
            margin: policy["switchMargin"].as_f64().unwrap_or(0.0),
        },
    )?;
    // Persist bounded totals only; per-turn arrays are available to read-only inspection.
    let object = report.as_object_mut()?;
    object.remove("stayTurns");
    object.remove("switchTurns");
    let details = |model: &PoolModel, cold: bool| {
        let b = basis(model);
        let rates = price_at(model, input);
        let warm = !cold
            && req.settings.pin.cache_hit_ratio > 0.0
            && b.remaining_ms.min(b.ttl_ms) > 0
            && b.read_price_known
            && b.read_share.is_some();
        let source = if warm {
            req.cache_snapshot["source"].as_str().unwrap_or("cold")
        } else {
            "cold"
        };
        let (write, rule) = match b.write_rule.as_str() {
            "surcharge" => (rates.0 + rates.3, "surcharge"),
            "total" => (rates.3, "total"),
            _ => (rates.0, "ordinary-input"),
        };
        json!({"source":source,"futureReuse":b.ttl_ms>0 && b.primes_on_write && b.read_price_known && policy["intervalMs"].as_u64().is_some_and(|ms| ms>0 && ms<b.ttl_ms) && req.settings.pin.cache_hit_ratio>0.0,
            "input":rates.0,"output":rates.1,"read":if b.read_price_known{Some(rates.2)}else{None},"write":write,"writeRule":rule})
    };
    report["stayBasis"] = details(incumbent, false);
    report["switchBasis"] = details(challenger, true);
    report["stay"] = json!(incumbent.reference().label());
    report["switch"] = json!(challenger.reference().label());
    Some(report)
}

fn totals(req: &RouteRequest, c: &Comparison) -> Option<Value> {
    if !(0.0..=1.0).contains(&c.margin) || c.stay.model.label() == c.switch.model.label() {
        return None;
    }
    let stay = trajectory(req, c, &c.stay, false)?;
    let switch = trajectory(req, c, &c.switch, true)?;
    let mut sums = (0.0, 0.0);
    let mut crossover = None;
    for (i, (a, b)) in stay.iter().zip(&switch).enumerate() {
        sums.0 += a;
        sums.1 += b;
        if crossover.is_none() && sums.1 < sums.0 * (1.0 - c.margin) {
            crossover = Some(i + 1);
        }
    }
    Some(
        json!({"unit":"USD", "horizon":stay.len(), "stayTurns":stay, "switchTurns":switch,
        "stayTotal":sums.0, "switchTotal":sums.1, "breakEvenTurn":crossover,
        "clearsMargin":sums.1 < sums.0 * (1.0 - c.margin)}),
    )
}
