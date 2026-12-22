//! Seeded pen strokes for schematic symbols and line drawings, in layout coordinates.
use super::*;
use rng::Random;
use std::collections::{HashMap, HashSet};
use std::f64::consts::{PI, TAU};

pub fn dist(a: Point, b: Point) -> f64 {
    (a.0 - b.0).hypot(a.1 - b.1)
}

#[derive(Clone, Default, serde::Deserialize)]
pub struct Stroke {
    #[serde(default)]
    pub points: Vec<Point>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub fill: bool,
    #[serde(default)]
    pub hollow: bool,
    #[serde(default)]
    pub ground: bool,
    #[serde(default)]
    pub rect: Option<Rect>,
    #[serde(default)]
    pub order: usize,
    #[serde(default)]
    pub joint: Option<u8>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub pressure: f64,
    #[serde(default)]
    pub phase: f64,
}

#[derive(Clone, Default, serde::Deserialize)]
pub struct Label {
    #[serde(default)]
    pub x: f64,
    #[serde(default)]
    pub y: f64,
    #[serde(default)]
    pub size: f64,
    #[serde(default)]
    pub anchor: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub tex: String,
    #[serde(default)]
    pub formula: Value,
    #[serde(default)]
    pub alternate: Option<(f64, f64, String)>,
    #[serde(default)]
    pub baseline: bool,
    #[serde(default)]
    pub block: bool,
    #[serde(rename = "crowdedOrigin", default)]
    pub crowded: bool,
    #[serde(default)]
    pub order: Option<usize>,
    #[serde(default)]
    pub ink_width: f64,
    #[serde(skip)]
    pub run: Option<layout::Run>,
}

#[derive(Clone, Default, serde::Deserialize)]
pub struct Channel {
    #[serde(default)]
    pub sign: String,
    #[serde(default)]
    pub boxes: Vec<usize>,
}

#[derive(Clone, Default, serde::Deserialize)]
pub struct Branch {
    pub first: usize,
    pub end: usize,
    pub label: usize,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub ground: i32,
}

#[derive(Clone, Default, serde::Deserialize)]
pub struct CircuitRun {
    pub kind: String,
    #[serde(default)]
    pub pins: Vec<Point>,
    pub first: usize,
    pub end: usize,
    #[serde(default)]
    pub label: Option<usize>,
}

#[derive(Clone, Default, serde::Deserialize)]
pub struct Figure {
    #[serde(default)]
    pub diagram: String,
    #[serde(default)]
    pub width: Option<f64>,
    #[serde(default)]
    pub paths: Vec<Stroke>,
    #[serde(default)]
    pub labels: Vec<Label>,
    #[serde(default)]
    pub grid: Option<[f64; 2]>,
    #[serde(default)]
    pub branches: Vec<Branch>,
    #[serde(default)]
    pub runs: Vec<CircuitRun>,
    #[serde(default)]
    pub channels: Vec<Channel>,
    #[serde(rename = "loop", default)]
    pub loop_branch: Option<Channel>,
    #[serde(default)]
    pub input: Option<usize>,
    #[serde(default)]
    pub output: Option<usize>,
    #[serde(skip)]
    pub sequence: Option<Vec<Stroke>>,
}

fn winding(a: Point, b: Point, rng: &mut Random, amount: f64) -> Vec<Point> {
    let (x, y) = a;
    let (dx, dy) = (b.0 - x, b.1 - y);
    let length = dx.hypot(dy);
    let delta = [-1.0, 0.0, 1.0][rng.index(3)];
    let count = (5 + (amount.min(1.0) * delta).round_ties_even() as i32) as usize;
    let widths: Vec<f64> = (0..count).map(|_| 1. + amount * rng.u(-0.21, 0.21)).collect();
    let total: f64 = widths.iter().sum();
    let mut pts = vec![a];
    let mut start = 0.;
    for width in widths {
        let height = 19. + amount * rng.u(-3.5, 3.5);
        let lean = amount * rng.u(-3.5, 3.5);
        for i in 1..=20 {
            let t = i as f64 / 20.;
            let bump = (1. - (TAU * t).cos()) / 2.;
            let roll = t + 0.071 * (2. * TAU * t).sin() - 0.04 * (TAU * t).sin();
            let along = (start + width * roll) / total + lean * bump / length;
            pts.push((
                x + dx * along + dy * height * bump / length,
                y + dy * along - dx * height * bump / length,
            ));
        }
        start += width;
    }
    *pts.last_mut().unwrap() = b;
    pts
}

fn symbol(path: &Stroke, rng: &mut Random, amount: f64) -> Vec<Vec<Point>> {
    let pts = &path.points;
    let role = path.role.as_deref();
    let mut dev = |limit: f64| rng.u(-limit, limit) * amount;
    match role {
        Some("source-ring" | "sum") if amount != 0. => {
            let (cx, cy) = ((pts[0].0 + pts[16].0) / 2., (pts[0].1 + pts[16].1) / 2.);
            let pressure = [dev(0.135), dev(0.135), dev(0.135), dev(0.135)];
            let mut ring: Vec<Point> = pts[..pts.len() - 1]
                .iter()
                .enumerate()
                .map(|(i, &(x, y))| {
                    let delta = pressure[i / 8] * (PI * (i % 8) as f64 / 8.).sin();
                    (x + (x - cx) * delta, y + (y - cy) * delta)
                })
                .collect();
            let (r0, r1) = (ring[0], ring[1]);
            ring.push(r0);
            ring.push(r1);
            vec![ring]
        }
        Some("resistor") => {
            let ((x, y), (u, v)) = (pts[0], pts[1]);
            let length = (u - x).hypot(v - y);
            let (tx, ty) = ((u - x) / length, (v - y) / length);
            let mut corner = |cx: f64, cy: f64, side: f64| {
                let w = side * (9. + rng.u(-2.2, 2.2) * amount);
                let d = rng.u(-2.4, 2.4) * amount;
                (cx + tx * d - ty * w, cy + ty * d + tx * w)
            };
            let a = corner(x, y, -1.);
            let b = corner(u, v, -1.);
            let c = corner(u, v, 1.);
            let d = corner(x, y, 1.);
            let over = amount * rng.u(0.5, 3.);
            vec![
                vec![a, b, pts[1], c],
                vec![c, d, pts[0], a, (a.0 + ty * over, a.1 - tx * over)],
            ]
        }
        Some("coil") => vec![winding(pts[0], pts[1], rng, amount)],
        Some("arrow") => {
            let (left, tip, right) = (pts[0], pts[1], pts[2]);
            let sign = if rng.index(2) == 0 { -1. } else { 1. };
            let bias = sign * amount * rng.u(0.11, 0.25);
            let mut arm = |p: Point, scale: f64| {
                let (u, v) = (p.0 - tip.0, p.1 - tip.1);
                let tilt = rng.u(-0.12, 0.12) * amount;
                (tip.0 + scale * u - tilt * v, tip.1 + scale * v + tilt * u)
            };
            let l = arm(left, 1. + bias);
            let r = arm(right, 1. - bias);
            vec![vec![l, tip, r]]
        }
        Some("bar") => {
            let ((x, y), (u, v)) = (pts[0], pts[1]);
            let (cx, cy) = ((x + u) / 2., (y + v) / 2.);
            let mut end = |px: f64, py: f64| (px + rng.u(-2., 2.) * amount, py + rng.u(-2., 2.) * amount);
            let p0 = end(x, y);
            let p1 = end(u, v);
            vec![vec![p0, (cx, cy), p1]]
        }
        _ => vec![pts.clone()],
    }
}

fn fit_blocks(f: &mut Figure, rng: &mut Random, amount: f64) {
    let orig_paths = f.paths.clone();
    let mut paths = orig_paths.clone();
    let mut expanded_edges: HashMap<usize, Vec<Stroke>> = HashMap::new();
    let arrowheads = paths
        .iter()
        .filter(|p| p.role.as_deref() == Some("arrow"))
        .count();
    let mut previous_gap: Option<bool> = None;

    for (index, frame) in orig_paths.iter().enumerate() {
        let Some((l, t, r, b)) = frame.rect else { continue };
        let (x, y) = ((l + r) / 2., (t + b) / 2.);
        let inside: Vec<usize> = f
            .labels
            .iter()
            .enumerate()
            .filter(|(_, lbl)| l < lbl.x && lbl.x < r && t < lbl.y && lbl.y < b)
            .map(|(i, _)| i)
            .collect();
        if inside.len() != 1 {
            continue;
        }
        let li = inside[0];
        let label = &f.labels[li];
        let h = label.size;
        if label.anchor != "middle"
            || label.ink_width == 0.
            || h <= 0.
            || (label.x - x).abs() > 0.12 * (r - l)
            || (label.y - y).abs() > 0.9 * h
        {
            continue;
        }
        let tol = 2f64.min(h * 0.06);
        let busy = orig_paths.iter().enumerate().any(|(j, p)| {
            j != index
                && p.points
                    .iter()
                    .any(|&(u, v)| l + tol < u && u < r - tol && t + tol < v && v < b - tol)
        });
        if busy {
            continue;
        }
        let mut attachments: Vec<(usize, i32, usize, f64, f64)> = vec![];
        for (j, path) in paths.iter().enumerate() {
            if j == index || path.rect.is_some() || path.points.is_empty() {
                continue;
            }
            let is_arrow = path.role.as_deref() == Some("arrow");
            let ends: &[i32] = if is_arrow { &[1] } else { &[0, -1] };
            for &end in ends {
                let (u, v) = if end < 0 {
                    *path.points.last().unwrap()
                } else {
                    path.points[end as usize]
                };
                let sides = [(v - t).abs(), (u - r).abs(), (v - b).abs(), (u - l).abs()];
                let (side, min_side) = sides
                    .iter()
                    .copied()
                    .enumerate()
                    .min_by(|a, b| a.1.total_cmp(&b.1))
                    .unwrap();
                if l - tol <= u && u <= r + tol && t - tol <= v && v <= b + tol && min_side <= tol {
                    attachments.push((j, end, side, u, v));
                }
            }
        }
        let mut half_w = (label.ink_width / 2. + 0.8 * h).max(1.32 * h);
        let mut half_h = 0.97 * h;
        for &(_, _, side, u, v) in &attachments {
            if side % 2 == 1 {
                half_h = half_h.max((v - y).abs() + 0.38 * h);
            } else {
                half_w = half_w.max((u - x).abs() + 0.38 * h);
            }
        }
        let (w0, h0) = ((r - l) / 2., (b - t) / 2.);
        let w = w0 - amount.min(1.) * (w0 - half_w).max(0.);
        let height = h0 - amount.min(1.) * (h0 - half_h).max(0.);
        if height < 0.72 * h || w < label.ink_width / 2. + 0.32 * h {
            continue;
        }
        {
            let lbl = &mut f.labels[li];
            lbl.x = x + rng.u(-0.08, 0.08) * h * amount;
            lbl.y = y + rng.u(-0.06, 0.06) * h * amount;
            lbl.baseline = false;
            lbl.block = true;
        }
        let corners = [
            (x - w, y - height),
            (x + w, y - height),
            (x + w, y + height),
            (x - w, y + height),
        ];
        let mut contacts: [Vec<Point>; 4] = Default::default();
        let port_key = |side: usize, u: f64, v: f64| {
            (
                side,
                (u * 10.).round_ties_even() as i64,
                (v * 10.).round_ties_even() as i64,
            )
        };
        let tips: HashSet<_> = attachments
            .iter()
            .filter(|a| a.1 == 1)
            .map(|a| port_key(a.2, a.3, a.4))
            .collect();
        let mut targets: HashMap<(usize, i64, i64), Point> = HashMap::new();
        let normals = [(0., -1.), (1., 0.), (0., 1.), (-1., 0.)];
        for &(j, end, side, u, v) in &attachments {
            let port = port_key(side, u, v);
            let target = *targets.entry(port).or_insert_with(|| {
                let edge = [
                    (u, y - height),
                    (x + w, v),
                    (u, y + height),
                    (x - w, v),
                ][side];
                if !contacts[side].contains(&edge) {
                    contacts[side].push(edge);
                }
                let (nx, ny) = normals[side];
                let mut miss = rng.u(-0.10, 0.09);
                if tips.contains(&port) {
                    let leave_space = rng.random() < 0.68;
                    if leave_space || (arrowheads > 1 && previous_gap == Some(false)) {
                        miss = rng.u(0.23, 0.40);
                    }
                    previous_gap = Some(miss > 0.1);
                }
                let gap = miss * amount * h.min(36.);
                let shift = rng.u(-0.08, 0.08) * amount * h;
                (edge.0 + nx * gap - ny * shift, edge.1 + ny * gap + nx * shift)
            });
            let other = &mut paths[j];
            if other.role.as_deref() == Some("arrow") {
                for p in &mut other.points {
                    *p = (p.0 + (target.0 - u), p.1 + (target.1 - v));
                }
                other.points[1] = target;
            } else {
                if end == 0 {
                    other.points.reverse();
                }
                let (nx, ny) = normals[side];
                while other.points.len() > 1 {
                    let last = *other.points.last().unwrap();
                    if (last.0 - target.0) * nx + (last.1 - target.1) * ny < 0. {
                        other.points.pop();
                    } else {
                        break;
                    }
                }
                other.points.push(target);
                if end == 0 {
                    other.points.reverse();
                }
            }
        }

        let scale = h.min(height).min(w) * amount;
        let mut pool = [0usize, 1, 2, 3];
        let i0 = rng.index(4);
        let gap_idx = pool[i0];
        pool[i0] = pool[3];
        let over_idx = pool[rng.index(3)];
        let mut edges = Vec::with_capacity(4);
        for i in 0..4 {
            let (a, b) = corners[i];
            let (c, d) = corners[(i + 1) % 4];
            let axis = i % 2;
            let sign = if i < 2 { 1. } else { -1. };
            let start = rng.u(-0.055, 0.055) * scale;
            let mut stop = rng.u(-0.055, 0.055) * scale;
            if i == gap_idx && rng.random() < 0.83 {
                stop = -rng.u(0.20, 0.30) * scale;
            } else if i == over_idx {
                stop = rng.u(0.17, 0.32) * scale;
            }
            let (mut p, mut q) = ([a, b], [c, d]);
            p[axis] -= sign * start;
            q[axis] += sign * stop;
            let mut ports = contacts[i].clone();
            ports.sort_by(|u, v| {
                let ua = if axis == 0 { u.0 } else { u.1 };
                let va = if axis == 0 { v.0 } else { v.1 };
                (sign * ua).total_cmp(&(sign * va))
            });
            let mut edge_pts = Vec::with_capacity(ports.len() + 2);
            edge_pts.push((p[0], p[1]));
            edge_pts.extend(ports);
            edge_pts.push((q[0], q[1]));
            edges.push(Stroke {
                points: edge_pts,
                ..Default::default()
            });
        }
        expanded_edges.insert(index, edges);
    }

    let mut out = Vec::with_capacity(paths.len());
    for (i, p) in paths.into_iter().enumerate() {
        if let Some(edges) = expanded_edges.remove(&i) {
            out.extend(edges);
        } else {
            out.push(p);
        }
    }
    f.paths = out;
}

fn pen_end(line: &mut Vec<Point>, reach: f64, sideways: f64, anchor: usize) {
    let n = line.len();
    if n < 2 {
        return;
    }
    let (x, y) = line[n - 1];
    let (dx, dy) = (x - line[n - 2].0, y - line[n - 2].1);
    let length = dx.hypot(dy);
    if length == 0. {
        return;
    }
    let (dx, dy) = (dx / length, dy / length);
    let reach = reach.max(-0.60 * dist(line[anchor], line[n - 1]));
    while line.len() > anchor + 2 {
        let prev = line[line.len() - 2];
        if (prev.0 - x) * dx + (prev.1 - y) * dy > reach - 3. {
            line.pop();
        } else {
            break;
        }
    }
    *line.last_mut().unwrap() = (
        x + dx * reach - dy * sideways,
        y + dy * reach + dx * sideways,
    );
}

fn pen_dot(points: &[Point], rng: &mut Random, strength: f64) -> Vec<Point> {
    let (l, t, r, b) = bounds(points.iter().copied());
    let (cx, cy) = ((l + r) / 2., (t + b) / 2.);
    let radius = 0.80 * points.iter().map(|&(x, y)| (x - cx).hypot(y - cy)).fold(0f64, f64::max);
    let turns = rng.u(2.05, 2.65);
    let tilt = rng.u(0., TAU);
    let (s, c) = tilt.sin_cos();
    let squash = 1. - strength * rng.u(0.10, 0.24);
    let phase = rng.u(0., TAU);
    let steps = (20. * turns).round_ties_even() as usize;
    let mut stroke = Vec::with_capacity(steps + 2);
    for i in 0..=steps {
        let t = i as f64 / steps as f64;
        let a = TAU * turns * t;
        let rad = radius * (1.01 - 0.78 * t) * (1. + 0.10 * strength * (2.6 * a + phase).sin());
        let u = rad * a.cos() + radius * strength * 0.14 * (0.62 * a + phase).sin();
        let v = rad * squash * a.sin() + radius * strength * 0.13 * (0.8 * a).cos();
        stroke.push((cx + c * u - s * v, cy + s * u + c * v));
    }
    stroke.push((cx, cy));
    stroke
}

fn freehand_plot(paths: Vec<Stroke>, rng: &mut Random, strength: f64) -> Vec<Stroke> {
    let horizontal = paths
        .iter()
        .filter(|p| p.role.as_deref() == Some("axis") && p.points.len() >= 2)
        .find(|p| p.points[0].1 == p.points[1].1)
        .map(|p| p.points[0]);
    let Some(horizontal) = horizontal else {
        return paths;
    };
    let oy = horizontal.1;
    let ox = paths
        .iter()
        .filter(|p| p.role.as_deref() == Some("axis") && p.points.len() >= 2)
        .find(|p| p.points[0].0 == p.points[1].0)
        .map_or(0., |p| p.points[0].0);
    let phases: [f64; 6] = std::array::from_fn(|_| rng.u(0., TAU));

    let estimate = |x: f64, y: f64| -> Point {
        let (u, v) = (x - ox, y - oy);
        let dx = (5.4 * (u / 48. + phases[0]).sin()
            + 3.1 * (u / 19. + phases[1]).sin()
            + 0.65 * (u / 8. + phases[2]).sin())
            * (u / 42.).tanh();
        let dy = (0.050 * (u / 37. + phases[3]).sin()
            + 0.026 * (u / 16. + phases[4]).sin()
            + 0.008 * (u / 7. + phases[5]).sin())
            * v.clamp(-155., 155.);
        (x + strength * dx, y + strength * dy)
    };
    let sample = |x: f64, y: f64| -> Point {
        let (a, b) = estimate(x, y);
        (x + (a - x) * ((y - oy).abs() / 260.).min(0.4), b)
    };

    paths
        .into_iter()
        .map(|mut path| {
            let role = path.role.as_deref();
            match role {
                Some("stem") => {
                    let p0 = path.points[0];
                    let p1 = path.points[1];
                    path.points = vec![p0, sample(p1.0, p1.1)];
                }
                Some("trace") => {
                    path.points = path.points.iter().map(|&(x, y)| estimate(x, y)).collect();
                }
                Some("open" | "closed" | "dot") => {
                    let (l, t, r, b) = bounds(path.points.iter().copied());
                    let (cx, cy) = ((l + r) / 2., (t + b) / 2.);
                    let (x, y) = if role == Some("dot") {
                        sample(cx, cy)
                    } else {
                        estimate(cx, cy)
                    };
                    let rad = (if role == Some("open") { 0.92 } else { 1. })
                        * (1. + strength * rng.u(-0.075, 0.075));
                    path.points = path
                        .points
                        .iter()
                        .map(|&(a, b)| (x + (a - cx) * rad, y + (b - cy) * rad))
                        .collect();
                }
                Some("tick") => {
                    let ((x, y), (a, b)) = (path.points[0], path.points[1]);
                    let length = 1. + strength * rng.u(-0.24, 0.24);
                    let lean = strength * rng.u(-1.8, 1.8);
                    path.points = if x == a {
                        vec![(x, y), (x + lean, y + (b - y) * length)]
                    } else {
                        vec![(a + (x - a) * length, b + lean), (a, b)]
                    };
                }
                _ => {}
            }
            path
        })
        .collect()
}

pub fn apply(f: &mut Figure, rng: &mut Random, jitter: f64, plot_style: &str) {
    let is_plot = f.diagram == "plot";
    let is_svg = f.diagram == "svg";
    let is_circuit = f.diagram == "circuit";
    let strength = if is_plot {
        match plot_style {
            "neat" => 0.48,
            "natural" => 1.0,
            "rough" => 1.5,
            _ => 0.0,
        }
    } else {
        0.0
    };
    let amount = if is_plot && plot_style == "precise" {
        0.0
    } else {
        jitter.min(1.5)
    };
    if (is_svg || f.diagram == "block") && amount != 0. && f.paths.iter().any(|p| p.rect.is_some()) {
        fit_blocks(f, rng, amount);
    }
    if amount != 0. && (is_circuit || !f.branches.is_empty()) {
        circuit::place_branches(f, rng, amount.min(1.));
    }
    let unit = if is_svg {
        f.width.filter(|&w| w != 0.).unwrap_or(760.) / 760.
    } else {
        1.
    };
    let phase: [f64; 6] = std::array::from_fn(|_| rng.random() * TAU);
    let tilt = rng.u(-0.017, 0.017);

    let warp = |x: f64, y: f64| -> Point {
        if amount == 0. {
            return (x, y);
        }
        let (u, v) = (x / unit, y / unit);
        let dx = 4.1 * (v / 97. + u / 161. + phase[0]).sin()
            + 2.8 * (v / 55. - u / 67. + phase[1]).sin()
            + 0.5 * (v / 12. + u / 29. + phase[2]).sin();
        let dy = tilt * u
            + 5.1 * (u / 130. - v / 152. + phase[3]).sin()
            + 2.4 * (u / 54. + v / 63. + phase[4]).sin()
            + 0.55 * (u / 14. - v / 33. + phase[5]).sin();
        (x + dx * unit * amount, y + dy * unit * amount)
    };

    let mut detail = Random::phase(phase[0]);
    let mut short_leads: HashSet<usize> = HashSet::new();
    let mut dots = if strength != 0. {
        Some(Random::phase(phase[1]))
    } else {
        None
    };

    let mut source = f.sequence.take().unwrap_or_else(|| std::mem::take(&mut f.paths));
    if strength != 0. {
        source = freehand_plot(source, &mut detail, strength);
    }

    let mut paths = Vec::with_capacity(source.len());
    for mut path in source {
        let role = path.role.clone();
        let role_str = role.as_deref();
        if let Some(dot_rng) = dots.as_mut() {
            if matches!(role_str, Some("dot" | "closed")) {
                path.points = pen_dot(&path.points, dot_rng, strength);
                path.fill = false;
            } else if role_str == Some("open") {
                let (_, t, _, b) = bounds(path.points.iter().copied());
                let cy = (t + b) / 2.;
                let lean = dot_rng.u(-0.16, 0.16) * strength;
                let ratio = 1. + dot_rng.u(-0.12, 0.12) * strength;
                path.points = path
                    .points
                    .iter()
                    .map(|&(x, y)| (x + lean * (y - cy), cy + (y - cy) * ratio))
                    .collect();
            }
        }
        for (lift, pts) in symbol(&path, rng, amount).into_iter().enumerate() {
            if pts.is_empty() {
                continue;
            }
            let mut line = vec![];
            let mut segment_start = 0;
            for pair in pts.windows(2) {
                segment_start = line.len();
                let (a, b) = (pair[0], pair[1]);
                let (dx, dy) = (b.0 - a.0, b.1 - a.1);
                let length = dx.hypot(dy);
                let n = ((length / (4. * unit)).ceil() as usize).clamp(1, 512);
                let bow = if n > 1 && is_circuit {
                    rng.u(-0.019, 0.019) * amount
                } else {
                    0.
                };
                for i in 0..n {
                    let t = i as f64 / n as f64;
                    let bend = 4. * t * (1. - t) * bow;
                    line.push(warp(a.0 + dx * t - dy * bend, a.1 + dy * t + dx * bend));
                }
            }
            let last = *pts.last().unwrap();
            line.push(warp(last.0, last.1));

            if matches!(role_str, Some("wire" | "return")) && line.len() > 6 && amount != 0. {
                let joint = if role_str == Some("return") {
                    1
                } else {
                    path.joint.unwrap_or_else(|| rng.index(2) as u8)
                };
                if joint == 0 {
                    line.reverse();
                }
                let n = line.len();
                let (px, py) = line[n - 1];
                let (dx, dy) = (px - line[n - 2].0, py - line[n - 2].1);
                let norm = dx.hypot(dy);
                let (dx, dy) = if norm == 0. { (dx, dy) } else { (dx / norm, dy / norm) };
                let chance = rng.random();
                if chance < 0.39 {
                    let extra = amount * rng.u(1.4, 4.8);
                    line.push((px + dx * extra, py + dy * extra));
                }
                if chance < 0.19 {
                    let back = amount * rng.u(6., 15.);
                    let side = amount * rng.u(-1.8, 1.8);
                    line.push((px - dx * back - dy * side, py - dy * back + dx * side));
                }
            }

            if amount != 0. && is_circuit {
                if matches!(path.body.as_deref(), Some("resistor" | "bar" | "coil")) && line.len() > 6 {
                    line.reverse();
                    let mut reach = detail.u(-1.5, 3.7);
                    let order = path.order;
                    if detail.random() < 0.18 && !short_leads.contains(&order) {
                        reach = detail.u(-5.0, -4.0);
                        short_leads.insert(order);
                    }
                    if path.body.as_deref() == Some("bar") {
                        reach = reach.min(2.0);
                    }
                    pen_end(&mut line, reach * amount.min(1.1), detail.u(-2.7, 2.7) * amount, 0);
                    line.reverse();
                } else if role_str == Some("resistor") && lift == 0 {
                    let sign = if detail.index(2) == 0 { -1. } else { 1. };
                    let reach = sign * detail.u(1.5, 5.4);
                    pen_end(&mut line, reach * amount, detail.u(-1.2, 1.2) * amount, segment_start);
                } else if path.ground {
                    let shift = detail.u(-3.5, 3.5) * amount;
                    for p in &mut line {
                        p.0 += shift;
                    }
                }
            }

            if role_str == Some("trace")
                && strength != 0.
                && line.len() > 50
                && detail.random() < 0.38 * strength
            {
                let mid = 12 + detail.index(line.len() - 24);
                let mut start = mid;
                while start > 0 && dist(line[start], line[mid]) < 12. && mid - start < 32 {
                    start -= 1;
                }
                if start + 1 < mid {
                    let mut retrace: Vec<Point> = line[start..mid].iter().rev().copied().collect();
                    retrace.extend_from_slice(&line[start + 1..=mid]);
                    line.splice(mid + 1..mid + 1, retrace);
                }
            }

            let mut weight = 1.;
            if is_plot {
                weight = if matches!(role_str, Some("trace" | "stem" | "impulse")) {
                    1.13
                } else {
                    0.84
                };
                if strength != 0. && matches!(role_str, Some("dot" | "closed")) {
                    weight = 0.65;
                }
            }
            paths.push(Stroke {
                points: line,
                order: path.order,
                fill: path.fill,
                hollow: is_plot && role_str == Some("open"),
                pressure: weight * (1. + amount * rng.u(-0.12, 0.12)),
                phase: rng.u(0., TAU),
                ..Default::default()
            });
        }
    }

    for label in &mut f.labels {
        let (x, y) = warp(label.x, label.y);
        label.x = x;
        label.y = y;
        if is_circuit {
            label.size *= 1. + amount * rng.u(-0.08, 0.08);
            label.y += amount * rng.u(-5., 5.);
            if label.alternate.is_none() {
                label.x += amount * rng.u(-8., 8.);
                label.y -= amount * rng.u(0., 17.);
            }
        }
        if let Some((u, v, _)) = &mut label.alternate {
            let (wu, wv) = warp(*u, *v);
            *u = wu;
            *v = wv;
        }
    }
    f.paths = paths;
    f.sequence = None;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn coil_winding_peaks_and_smooth_joins() {
        let mut counts = BTreeSet::new();
        for seed in 0..24 {
            let mut rng = Random::new(seed);
            let pts = winding((0., 0.), (94., 0.), &mut rng, 1.);
            assert_eq!(pts[0], (0., 0.));
            assert_eq!(*pts.last().unwrap(), (94., 0.));
            let peaks = pts
                .windows(3)
                .filter(|w| w[0].1 > w[1].1 && w[1].1 < w[2].1)
                .count();
            counts.insert(peaks);
            for i in (20..pts.len() - 1).step_by(20) {
                let (a, b, c) = (pts[i - 1], pts[i], pts[i + 1]);
                assert!(a.0 < b.0 && b.0 < c.0);
                assert!((c.1 - a.1).abs() < 0.3);
            }
        }
        assert_eq!(counts, BTreeSet::from([4, 5, 6]));
    }

    #[test]
    fn arrow_and_small_ink_dots() {
        let arrow = Stroke {
            role: Some("arrow".into()),
            points: vec![(0., 6.), (12., 0.), (0., -6.)],
            ..Default::default()
        };
        let mut rng = Random::new(42);
        let out = &symbol(&arrow, &mut rng, 1.)[0];
        assert_eq!(out[1], (12., 0.));
        assert!((dist(out[1], out[0]) - dist(out[1], out[2])).abs() > 1e-3);

        let pts: Vec<Point> = (0..16)
            .map(|i| {
                let a = i as f64 * PI / 8.;
                (6. * a.cos(), 6. * a.sin())
            })
            .collect();
        let make_dot = |style: &str, seed: u64| {
            let mut fig = Figure {
                diagram: "plot".into(),
                paths: vec![Stroke {
                    role: Some("dot".into()),
                    fill: true,
                    points: pts.clone(),
                    ..Default::default()
                }],
                ..Default::default()
            };
            apply(&mut fig, &mut Random::new(seed), 0., style);
            fig.paths.remove(0)
        };
        for style in ["precise", "classic"] {
            assert!(make_dot(style, 8).fill);
        }
        let classic = make_dot("classic", 8);
        for style in ["neat", "natural", "rough"] {
            let dot = make_dot(style, 8);
            let again = make_dot(style, 8);
            let other = make_dot(style, 9);
            assert_eq!(dot.points, again.points);
            assert_ne!(dot.points, other.points);
            assert!(!dot.fill);
            assert!(dot.points.len() > 32);
            let last = *dot.points.last().unwrap();
            assert!(last.0.hypot(last.1) < 1e-9);
            assert!(dot.pressure < classic.pressure);
            let mean_r = dot.points.iter().map(|&(x, y)| x.hypot(y)).sum::<f64>()
                / dot.points.len() as f64;
            assert!(mean_r < 4.);
        }
    }

    #[test]
    fn freehand_plot_monotonic_and_aligned() {
        let paths = vec![
            Stroke { role: Some("axis".into()), points: vec![(-20., 120.), (560., 120.)], ..Default::default() },
            Stroke { role: Some("axis".into()), points: vec![(0., 260.), (0., -20.)], ..Default::default() },
            Stroke { role: Some("trace".into()), points: vec![(0., 120.), (65., 20.), (135., 120.)], ..Default::default() },
            Stroke { role: Some("trace".into()), points: vec![(135., 120.), (200., 220.), (270., 120.)], ..Default::default() },
            Stroke { role: Some("trace".into()), points: (0..540).map(|x| (x as f64, 120.)).collect(), ..Default::default() },
            Stroke { role: Some("stem".into()), points: vec![(135., 120.), (135., 20.)], ..Default::default() },
            Stroke { role: Some("dot".into()), points: vec![(129., 20.), (141., 20.), (135., 14.), (135., 26.)], ..Default::default() },
        ];
        for seed in 0..12 {
            let out = freehand_plot(paths.clone(), &mut Random::new(seed), 1.5);
            let (a, b, flat, stem, dot) = (&out[2].points, &out[3].points, &out[4].points, &out[5].points, &out[6].points);
            assert_eq!(a[0], (0., 120.));
            assert_eq!(*a.last().unwrap(), b[0]);
            assert!(a[1].1 < 120. && b[1].1 > 120.);
            assert!(flat.iter().all(|p| p.1 == 120.));
            assert!(flat.windows(2).all(|w| w[0].0 < w[1].0));
            assert_eq!(stem[0], (135., 120.));
            let (l, t, r, bot) = bounds(dot.iter().copied());
            assert!(((l + r) / 2. - stem[1].0).abs() < 1e-9);
            assert!(((t + bot) / 2. - stem[1].1).abs() < 1e-9);
        }
    }

    #[test]
    fn block_arrange_and_fit_blocks() {
        let mut fig = Figure {
            diagram: "block".into(),
            labels: (0..5)
                .map(|_| Label {
                    anchor: "middle".into(),
                    block: true,
                    size: 30.,
                    ink_width: 68.,
                    ..Default::default()
                })
                .collect(),
            channels: vec![
                Channel { sign: "+".into(), boxes: vec![] },
                Channel { sign: "+".into(), boxes: vec![0] },
                Channel { sign: "+".into(), boxes: vec![1] },
            ],
            loop_branch: Some(Channel { sign: "+".into(), boxes: vec![] }),
            input: Some(2),
            output: Some(3),
            ..Default::default()
        };
        blocks::arrange(&mut fig).unwrap();
        let count = |role: &str| fig.paths.iter().filter(|p| p.role.as_deref() == Some(role)).count();
        assert_eq!(count("sum"), 2);
        assert_eq!(count("junction"), 2);
        assert_eq!(count("frame"), 2);
        let orig_len = fig.paths.len();
        apply(&mut fig, &mut Random::new(810), 1., "classic");
        assert!(fig.paths.len() > orig_len);
    }

    #[test]
    fn lead_finishes_preserve_junctions() {
        let leads = vec![
            Stroke { role: Some("wire".into()), joint: Some(0), points: vec![(-50., 0.), (0., 0.)], ..Default::default() },
            Stroke { role: Some("wire".into()), joint: Some(1), points: vec![(42., 0.), (92., 0.)], ..Default::default() },
        ];
        let run = |seed: u64, paths: Vec<Stroke>| {
            let mut fig = Figure { diagram: "circuit".into(), paths, ..Default::default() };
            apply(&mut fig, &mut Random::new(seed), 1., "classic");
            fig.paths.into_iter().map(|p| p.points).collect::<Vec<_>>()
        };
        for body in ["resistor", "bar", "coil"] {
            let mut parts = leads.clone();
            for p in &mut parts {
                p.body = Some(body.into());
                p.order = 0;
            }
            let mut max_gap = 0f64;
            for seed in 0..32 {
                let before = run(seed, leads.clone());
                let after = run(seed, parts.clone());
                let mut short = 0;
                for (b, a) in before.iter().zip(&after) {
                    assert_eq!(&b[b.len() - 2..], &a[a.len() - 2..]);
                    let (dx, dy) = (b[1].0 - b[0].0, b[1].1 - b[0].1);
                    let (x, y) = (a[0].0 - b[0].0, a[0].1 - b[0].1);
                    let gap = (x * dx + y * dy) / dx.hypot(dy);
                    max_gap = max_gap.max(gap);
                    if gap > 3.9 {
                        short += 1;
                    }
                }
                assert!(short <= 1);
            }
            assert!(max_gap > 4.);
        }
    }
}
