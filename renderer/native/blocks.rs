//! Place signal-flow blocks using the actual widths of the selected handwriting.
use super::*;
use sketch::{Channel, Figure, Stroke};
use std::f64::consts::PI;

pub fn arrange(f: &mut Figure) -> Result<()> {
    ensure!(!f.channels.is_empty(), "框图缺少前向通路");
    let channels = f.channels.clone();
    let loop_branch = f.loop_branch.clone();
    let labels = &mut f.labels;
    let mut paths: Vec<Stroke> = vec![];
    let (radius, gap) = (18., 66.);

    let push = |paths: &mut Vec<Stroke>, role: &str, points: Vec<Point>, fill: bool, rect: Option<Rect>| {
        paths.push(Stroke {
            points,
            role: Some(role.into()),
            fill,
            rect,
            ..Default::default()
        });
    };

    let arrow = |paths: &mut Vec<Stroke>, points: Vec<Point>| {
        let n = points.len();
        let (u, v) = points[n - 2];
        let (x, y) = points[n - 1];
        push(paths, "link", points, false, None);
        let length = (x - u).hypot(y - v);
        let (dx, dy) = (16. * (x - u) / length, 16. * (y - v) / length);
        push(
            paths,
            "arrow",
            vec![
                (x - dx + dy / 2., y - dy - dx / 2.),
                (x, y),
                (x - dx - dy / 2., y - dy + dx / 2.),
            ],
            false,
            None,
        );
    };

    let node = |paths: &mut Vec<Stroke>, x: f64, junction: bool| {
        let r = if junction { 4. } else { radius };
        let ring: Vec<Point> = (0..33)
            .map(|i| {
                let a = i as f64 * PI / 16.;
                (x + r * a.cos(), r * a.sin())
            })
            .collect();
        push(paths, if junction { "junction" } else { "sum" }, ring, junction, None);
        if !junction {
            for slope in [-1., 1.] {
                push(paths, "cross", vec![(x - 12., -12. * slope), (x + 12., 12. * slope)], false, None);
            }
        }
    };

    let polarity = |paths: &mut Vec<Stroke>, x: f64, y: f64, sign: &str| {
        push(paths, "sign", vec![(x - 8., y), (x + 8., y)], false, None);
        if sign == "+" {
            push(paths, "sign", vec![(x, y - 8.), (x, y + 8.)], false, None);
        }
    };

    let box_width = |labels: &[sketch::Label], i: usize| -> f64 {
        let l = &labels[i];
        (2.7 * l.size).max(l.ink_width + 1.5 * l.size)
    };
    let span = |labels: &[sketch::Label], b: &Channel| -> f64 {
        b.boxes.iter().map(|&i| box_width(labels, i)).sum::<f64>() + gap * (b.boxes.len() + 1) as f64
    };

    let chain = |paths: &mut Vec<Stroke>, labels: &mut [sketch::Label], branch: &Channel, start: f64, end: f64, y: f64, origin: Point, dest: Point, to_tap: bool| {
        let direction = if end > start { 1. } else { -1. };
        let mut x = start + direction * (gap + ((end - start).abs() - span(labels, branch)) / 2.);
        let mut route = vec![origin];
        if origin.1 != y {
            route.push((start, y));
        }
        for &i in &branch.boxes {
            let w = box_width(labels, i);
            let x2 = x + direction * w;
            let mut seg = route;
            seg.push((x, y));
            arrow(paths, seg);
            let size = labels[i].size;
            labels[i].x = (x + x2) / 2.;
            labels[i].y = y;
            let (l, r) = if x <= x2 { (x, x2) } else { (x2, x) };
            let (t, b) = (y - size, y + size);
            push(paths, "frame", vec![(l, t), (r, t), (r, b), (l, b), (l, t)], false, Some((l, t, r, b)));
            route = vec![(x2, y)];
            x = x2 + direction * gap;
        }
        if dest.1 != y {
            route.push((end, y));
        }
        route.push(dest);
        if to_tap {
            push(paths, "link", route, false, None);
        } else {
            arrow(paths, route);
        }
    };

    let parallel = channels.len() > 1;
    let has_loop = loop_branch.is_some();
    let entry = if has_loop { 82. } else { 0. };
    let mut start = if has_loop { entry + radius } else { 0. };
    if let Some(lp) = &loop_branch {
        arrow(&mut paths, vec![(0., 0.), (entry - radius, 0.)]);
        node(&mut paths, entry, false);
        polarity(&mut paths, entry - 37., -21., "+");
        polarity(&mut paths, entry - 23., 38., &lp.sign);
    }
    if parallel {
        arrow(&mut paths, vec![(start, 0.), (start + gap - 20., 0.)]);
        push(&mut paths, "link", vec![(start + gap - 20., 0.), (start + gap, 0.)], false, None);
        start += gap;
        node(&mut paths, start, true);
    }

    let mut width = channels.iter().map(|b| span(labels, b)).fold(0f64, f64::max);
    if parallel {
        width = width.max(160.);
    }
    let tail = if parallel && has_loop { radius + gap } else { 0. };
    if let Some(lp) = &loop_branch {
        width = width.max(span(labels, lp) - (start - entry) - tail);
    }
    let end = start + width;
    let lanes: &[f64] = match channels.len() {
        1 => &[0.],
        2 => &[-75., 75.],
        3 => &[-110., 0., 110.],
        _ => bail!("框图仅支持 1 至 3 条并联支路"),
    };
    for (branch, &y) in channels.iter().zip(lanes) {
        let target = if parallel && y != 0. {
            let side = if y > 0. { 1. } else { -1. };
            polarity(
                &mut paths,
                end + if channels.len() == 3 { 23. } else { -23. },
                side * 38.,
                &branch.sign,
            );
            (end, side * radius)
        } else if parallel {
            polarity(&mut paths, end - 40., -20., &branch.sign);
            (end - radius, 0.)
        } else {
            (end, 0.)
        };
        chain(&mut paths, labels, branch, start, end, y, (start, 0.), target, has_loop && !parallel);
    }
    if parallel {
        node(&mut paths, end, false);
    }
    let mut outlet = if parallel { end + radius } else { end };
    if let Some(lp) = &loop_branch {
        if parallel {
            push(&mut paths, "link", vec![(outlet, 0.), (outlet + gap, 0.)], false, None);
            outlet += gap;
        }
        node(&mut paths, outlet, true);
        chain(&mut paths, labels, lp, outlet, entry, *lanes.last().unwrap() + 110., (outlet, 0.), (entry, radius), false);
    }
    if parallel || has_loop {
        arrow(&mut paths, vec![(outlet, 0.), (outlet + gap, 0.)]);
        outlet += gap;
    }
    for (idx, x, dir) in [(f.input, 0., -1.), (f.output, outlet, 1.)] {
        if let Some(i) = idx {
            if let Some(label) = labels.get_mut(i) {
                label.x = x + dir * (12. + label.ink_width / 2.);
                label.y = 0.;
            }
        }
    }
    f.paths = paths;
    Ok(())
}
