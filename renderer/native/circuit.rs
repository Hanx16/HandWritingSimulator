//! Circuit traversal order, adaptive grid spacing, and seeded branch placement.
use super::*;
use rng::Random;
use sketch::{dist, CircuitRun, Figure, Stroke};
use std::collections::{HashMap, HashSet};

fn key(p: Point) -> (u64, u64) {
    ((p.0 + 0.0).to_bits(), (p.1 + 0.0).to_bits())
}

fn cmp_point(a: &Point, b: &Point) -> std::cmp::Ordering {
    a.0.total_cmp(&b.0).then_with(|| a.1.total_cmp(&b.1))
}

fn priority<'a>(
    run: &'a CircuitRun,
    known: &HashSet<(u64, u64)>,
    cursor: Option<Point>,
) -> (bool, bool, f64, f64, bool, bool, f64, &'a str) {
    let connected: Vec<Point> = run
        .pins
        .iter()
        .copied()
        .filter(|p| known.contains(&key(*p)))
        .collect();
    let vertical = run
        .pins
        .first()
        .is_some_and(|first| run.pins.iter().all(|p| p.0 == first.0));
    let distance = if connected.is_empty() {
        0.
    } else {
        let c = cursor.unwrap();
        connected.iter().map(|&p| dist(c, p)).fold(f64::INFINITY, f64::min)
    };
    let (x, y) = run.pins.iter().copied().min_by(cmp_point).unwrap_or((0., 0.));
    (
        connected.is_empty(),
        run.kind == "output",
        distance,
        x,
        run.kind != "input",
        !vertical,
        y,
        run.kind.as_str(),
    )
}

pub fn pen_order(runs: &[CircuitRun]) -> Vec<CircuitRun> {
    let mut remaining: Vec<CircuitRun> = runs.to_vec();
    let mut known: HashSet<(u64, u64)> = HashSet::new();
    let mut cursor: Option<Point> = None;
    let mut ordered = Vec::with_capacity(runs.len());
    while !remaining.is_empty() {
        let best_idx = (0..remaining.len())
            .min_by(|&ia, &ib| {
                let a = priority(&remaining[ia], &known, cursor);
                let b = priority(&remaining[ib], &known, cursor);
                a.0.cmp(&b.0)
                    .then_with(|| a.1.cmp(&b.1))
                    .then_with(|| a.2.total_cmp(&b.2))
                    .then_with(|| a.3.total_cmp(&b.3))
                    .then_with(|| a.4.cmp(&b.4))
                    .then_with(|| a.5.cmp(&b.5))
                    .then_with(|| a.6.total_cmp(&b.6))
                    .then_with(|| a.7.cmp(b.7))
            })
            .unwrap();
        let run = remaining.remove(best_idx);
        let unseen: Vec<Point> = run
            .pins
            .iter()
            .copied()
            .filter(|p| !known.contains(&key(*p)))
            .collect();
        let pool = if unseen.is_empty() { &run.pins } else { &unseen };
        cursor = pool.iter().copied().max_by(cmp_point);
        for &p in &run.pins {
            known.insert(key(p));
        }
        ordered.push(run);
    }
    ordered
}

fn column_widths(f: &Figure, runs: &[CircuitRun], step: f64) -> HashMap<i64, f64> {
    let mut widths: HashMap<i64, f64> = HashMap::new();
    for run in runs {
        if run.pins.is_empty() {
            continue;
        }
        let left = run.pins.iter().map(|p| p.0).fold(f64::INFINITY, f64::min);
        let right = run.pins.iter().map(|p| p.0).fold(f64::NEG_INFINITY, f64::max);
        let slot = (left / step).round_ties_even() as i64;
        if left != right {
            let span = match run.kind.as_str() {
                "W" => 128.,
                "Q" => 198.,
                "L" => 208.,
                _ => 178.,
            };
            let end_slot = (right / step).round_ties_even() as i64;
            for col in slot..end_slot {
                let e = widths.entry(col).or_insert(0.);
                *e = e.max(span);
            }
        } else if !matches!(run.kind.as_str(), "input" | "output" | "vcc") {
            if let Some(idx) = run.label {
                if let Some(label) = f.labels.get(idx) {
                    let asc = num(&label.formula["asc"]);
                    let desc = num(&label.formula["desc"]);
                    let fw = num(&label.formula["width"]);
                    let height = (asc + desc).max(1.);
                    let text_width = label.size * fw / height;
                    let e = widths.entry(slot).or_insert(0.);
                    *e = e.max((100. + text_width).min(310.));
                }
            }
        }
    }
    if !widths.is_empty() {
        let min_col = *widths.keys().min().unwrap();
        let max_col = *widths.keys().max().unwrap();
        for col in min_col..max_col {
            widths.entry(col).or_insert(112.);
        }
    }
    widths
}

fn spacing(
    step: f64,
    values: &[f64],
    rng: &mut Random,
    amount: f64,
    widths: Option<&HashMap<i64, f64>>,
) -> impl Fn(f64) -> f64 {
    let min_v = values.iter().copied().fold(f64::INFINITY, f64::min);
    let max_v = values.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let first = (min_v / step).floor() as i64;
    let last = (max_v / step).ceil() as i64;
    let mut positions = vec![first as f64 * step];
    for cell in first..last {
        let target = match widths {
            None => step * rng.u(0.78, 1.11),
            Some(w) => w.get(&cell).copied().unwrap_or(step) * rng.u(0.91, 1.14),
        };
        let prev = *positions.last().unwrap();
        positions.push(prev + step + amount * (target - step));
    }
    move |value: f64| {
        let cell = (value / step).floor() as i64 - first;
        let idx = cell as usize;
        if idx == positions.len() - 1 {
            return *positions.last().unwrap();
        }
        let t = value / step - first as f64 - cell as f64;
        positions[idx] + (positions[idx + 1] - positions[idx]) * t
    }
}

pub fn place_branches(f: &mut Figure, rng: &mut Random, amount: f64) {
    let original = f.paths.clone();
    let orig_labels = f.labels.clone();
    let plan = pen_order(&f.runs);
    let pos_fn: Box<dyn Fn(Point) -> Point> = if let Some([gx, gy]) = f.grid {
        let mut xs = vec![];
        let mut ys = vec![];
        for path in &original {
            for &(x, y) in &path.points {
                xs.push(x);
                ys.push(y);
            }
        }
        for l in &orig_labels {
            xs.push(l.x);
            ys.push(l.y);
            if let Some((ax, ay, _)) = &l.alternate {
                xs.push(*ax);
                ys.push(*ay);
            }
        }
        let widths = column_widths(f, &plan, gx);
        let fx = spacing(gx, &xs, rng, amount, Some(&widths));
        let fy = spacing(gy, &ys, rng, amount, None);
        Box::new(move |(x, y)| (fx(x), fy(y)))
    } else {
        Box::new(|p| p)
    };

    let mut paths = original.clone();
    for path in &mut paths {
        for p in &mut path.points {
            *p = pos_fn(*p);
        }
    }
    let mut labels = orig_labels.clone();
    for l in &mut labels {
        let (nx, ny) = pos_fn((l.x, l.y));
        l.x = nx;
        l.y = ny;
    }

    let mut terminals: HashMap<(u64, u64), usize> = HashMap::new();
    for (idx, path) in paths.iter().enumerate() {
        if path.role.as_deref() == Some("terminal") {
            if let Some(&last) = path.points.last() {
                terminals.insert(key(last), idx);
            }
        }
    }

    let by_label: HashMap<usize, usize> = f
        .branches
        .iter()
        .enumerate()
        .map(|(i, g)| (g.label, i))
        .collect();
    let mut group_indices: Vec<usize> = plan
        .iter()
        .filter_map(|r| r.label.and_then(|lbl| by_label.get(&lbl).copied()))
        .collect();
    if group_indices.is_empty() {
        group_indices = (0..f.branches.len()).collect();
    }

    for gi in group_indices {
        let group = &f.branches[gi];
        let (first, end) = (group.first, group.end);
        let a = original[first].points[0];
        let u = original[first].points[1];
        let v = original[first + 1].points[0];
        let b = *original[first + 1].points.last().unwrap();
        let (before, after) = match group.source.as_deref() {
            Some("current") => (12., 36.),
            Some("voltage") => (22., 22.),
            _ => (8., 8.),
        };
        let (mut start, mut stop) = (pos_fn(a), pos_fn(b));
        let mut span = dist(start, stop);
        let length = dist(u, v);
        let (tx, ty) = ((stop.0 - start.0) / span, (stop.1 - start.1) / span);
        let ground = group.ground;
        if ground != 0 {
            let endpoint = if ground > 0 { start } else { stop };
            if let Some(&tidx) = terminals.get(&key(endpoint)) {
                if ty != 0. {
                    let tlen = paths[tidx].points.len();
                    let elbow = paths[tidx].points[tlen - 2];
                    let pin = paths[tidx].points[tlen - 1];
                    let shift = (elbow.1 - pin.1) * amount * 0.75;
                    paths[tidx].points[tlen - 1] = (pin.0, pin.1 + shift);
                    start.1 += shift;
                    stop.1 += shift;
                }
            }
            let old = if ground < 0 { a } else { b };
            let change = (length + 22f64.max(before + after) - span)
                .max(amount * rng.u(-0.19, 0.23) * span);
            let base = if ground < 0 { start } else { stop };
            let new = (
                base.0 + ground as f64 * change * tx,
                base.1 + ground as f64 * change * ty,
            );
            if ground < 0 {
                start = new;
            } else {
                stop = new;
            }
            for index in end..end + 3 {
                paths[index].points = original[index]
                    .points
                    .iter()
                    .map(|&(x, y)| (new.0 + (x - old.0), new.1 + (y - old.1)))
                    .collect();
            }
            span += change;
        }

        let size = (1. + amount * rng.u(-0.19, 0.06)).min((span - before - after) / length);
        let spare = span - size * length;
        let mut slide = ((spare - before - after) / 2.).max(0.).min(42.) * amount * rng.u(-0.84, 0.84);
        slide += (before - after) / 2.;
        let sway = (spare * 0.05).min(4.) * amount * rng.u(-1., 1.);
        let cx = (start.0 + stop.0) / 2. + tx * slide - ty * sway;
        let cy = (start.1 + stop.1) / 2. + ty * slide + tx * sway;
        let (mx, my) = ((u.0 + v.0) / 2., (u.1 + v.1) / 2.);
        let local = |p: Point| (cx + (p.0 - mx) * size, cy + (p.1 - my) * size);

        let body = original[first + 2].role.clone();
        paths[first].points = vec![start, local(u)];
        paths[first].joint = Some(0);
        paths[first].body = body.clone();
        paths[first + 1].points = vec![local(v), stop];
        paths[first + 1].joint = Some(1);
        paths[first + 1].body = body;
        for index in first + 2..end {
            paths[index].points = original[index].points.iter().map(|&p| local(p)).collect();
        }

        if group.source.as_deref() == Some("current") {
            let tip = paths[end - 1].points[1];
            let lv = local(v);
            let direction = dist(lv, stop);
            let t = 25. * size / direction;
            let point = (lv.0 + (stop.0 - lv.0) * t, lv.1 + (stop.1 - lv.1) * t);
            paths[first + 1].points.insert(1, point);
            for p in &mut paths[end - 1].points {
                *p = (p.0 - tip.0 + point.0, p.1 - tip.1 + point.1);
            }
            paths[end - 1].points[1] = point;
        }

        let idx = group.label;
        let src = &orig_labels[idx];
        let offset = amount * rng.u(-17., 17.);
        let gap = amount * rng.u(-4., 6.);
        labels[idx].x = cx + src.x - mx + tx * offset + ty.abs() * gap;
        labels[idx].y = cy + src.y - my + ty * offset - tx.abs() * gap;
        if let Some((ax, ay, anchor)) = &src.alternate {
            labels[idx].alternate = Some((
                cx + ax - mx + tx * offset,
                cy + ay - my + ty * offset,
                anchor.clone(),
            ));
        }
    }

    if !plan.is_empty() {
        let max_end = plan.iter().map(|r| r.end).max().unwrap_or(0);
        let tail = &paths[max_end..];
        let mut returns: Vec<Stroke> = tail
            .iter()
            .filter(|p| p.role.as_deref() == Some("return"))
            .cloned()
            .collect();
        let rail_y = returns.first().map(|p| p.points[0].1);
        let mut sequence: Vec<Stroke> = vec![];
        let (mut leftmost, mut rightmost) = (f64::INFINITY, f64::NEG_INFINITY);
        for (order, run) in plan.iter().enumerate() {
            let group = run
                .label
                .and_then(|lbl| by_label.get(&lbl).map(|&i| &f.branches[i]));
            if let Some(lbl) = run.label {
                labels[lbl].order = Some(order);
            }
            let mut strokes: Vec<Stroke> = paths[run.first..run.end].to_vec();
            if let Some(group) = group {
                let start = group.first - run.first;
                let stop = group.end - run.first;
                if group.source.as_deref() == Some("voltage") {
                    strokes.swap(start + 1, start + 2);
                } else if group.source.is_none() {
                    let s = strokes.remove(start + 1);
                    strokes.insert(stop - 1, s);
                }
            }
            if let Some(ry) = rail_y {
                for path in &strokes {
                    if path.role.as_deref() == Some("wire") {
                        for &(x, y) in &path.points {
                            if y == ry {
                                leftmost = leftmost.min(x);
                                rightmost = rightmost.max(x);
                            }
                        }
                    }
                }
                let (ready, rest): (Vec<_>, Vec<_>) = returns.into_iter().partition(|p| {
                    leftmost <= p.points[0].0 && p.points.last().unwrap().0 <= rightmost
                });
                strokes.extend(ready);
                returns = rest;
            }
            for mut p in strokes {
                p.order = order;
                sequence.push(p);
            }
        }
        for mut p in returns
            .into_iter()
            .chain(tail.iter().filter(|p| p.role.as_deref() != Some("return")).cloned())
        {
            p.order = plan.len();
            sequence.push(p);
        }
        f.paths = paths;
        f.labels = labels;
        f.sequence = Some(sequence);
    } else {
        f.paths = paths;
        f.labels = labels;
    }
}
