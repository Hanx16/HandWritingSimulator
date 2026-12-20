"""Geometry checks for hand-drawn symbols. No profile or browser required."""
import json
import math
import subprocess
from pathlib import Path
import random
import sys
import unittest
from tempfile import TemporaryDirectory
from unittest.mock import patch

from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "renderer"))
from sketch import fit_blocks, pen_order, place_branches, sketch, symbol, winding
from render_v2 import AA, DocumentRendererV2, H, figure_placement, scale_figure
from blocks import layout_blocks


class FigureLayoutTest(unittest.TestCase):
    def layout(self, kind, width=None, size=30):
        figure = {"diagram":kind, "width":width, "paths":[
            {"points":[(0,0),(800,400)]}, {"points":[(800,400),(0,0)], "order":1}],
            "labels":[{"x":100, "y":200, "anchor":"middle", "size":size,
                       "run":([("proc","rect",0,0,30,30,1,1,None)],30)}]}
        return DocumentRendererV2(None, jitter=0).layout_figure(figure)

    def pages(self, lines):
        from render_v2 import CenterlineGlyph

        class Engine:
            def get_glyph(self, char):
                return CenterlineGlyph(char, "test", [], 25, 30)

        renderer = DocumentRendererV2(Engine(), jitter=0, paper="blank")
        with TemporaryDirectory() as folder, patch("render_v2.AA", 1):
            _, rows, _ = renderer.compose(lines, Path(folder), "sample")
        return [r["page"] for r in rows]

    def test_group_and_heading_breaks(self):
        plot = [{"diagram": "plot", "width": 640, "labels": [],
                 "paths": [{"points": [(0, 0), (640, 320)]}]}]
        pair = [["图 3-1(a)"], plot, ["图 3-1(b)"], plot]
        # Prefer compact drawings to a seven-line gap. Split only as needed.
        self.assertEqual(self.pages([["甲"]]*15 + pair), [1]*19)
        self.assertEqual(self.pages([["甲"]]*17 + pair), [1]*19 + [2]*2)
        self.assertEqual(self.pages([["甲"]]*20 + pair), [1]*20 + [2]*4)
        self.assertEqual(self.pages([["甲"]]*19 + pair[:2]), [1]*21)
        self.assertEqual(self.pages([["甲"]]*21 + [["3-1"], ["乙"]]), [1]*21 + [2]*2)
        # An oversized group can split, but never between caption and plot.
        pages = self.pages(pair*5)
        self.assertGreater(pages[-1], 1)
        self.assertEqual(pages[::2], pages[1::2])

    def test_short_tail(self):
        from render_v2 import fit_short_tail
        def box(x, width):
            return ("glyph", None, x, -30, width, 30, 1, 1, None)
        rows = [[box(120, 1480)], [box(120, 40)]]
        fit_short_tail(rows)
        self.assertEqual(len(rows), 1)
        self.assertLessEqual(rows[0][-1][2] + rows[0][-1][4], 1628.01)
        rows = [[box(120, 1480)], [box(120, 180)]]
        fit_short_tail(rows)
        self.assertEqual(len(rows), 2)

    def test_svg_minus_uses_font_size(self):
        label = {"x": 50, "y": 40, "anchor": "start", "baseline": True, "size": 36,
                 "run": ([("glyph", None, 0, -18, 18, 2, 1, 1, None)], 22)}
        figure = {"diagram": "svg", "width": 100, "labels": [label],
                  "paths": [{"points": [(0, 0), (100, 100)]}]}
        frame, minus = DocumentRendererV2(None, jitter=0).layout_figure(figure)
        self.assertAlmostEqual(frame[5], 100)
        self.assertAlmostEqual(minus[4], 18)

    def test_compact_defaults_and_manual_width(self):
        for kind, expected in [("plot",640), ("svg",600), ("circuit",672)]:
            self.assertAlmostEqual(self.layout(kind)[0][4], expected)
            self.assertAlmostEqual(self.layout(kind,1200)[0][4], 1200)

    def test_page_fit(self):
        for kind in ("plot","circuit","svg"):
            boxes = self.layout(kind, width=1200)
            self.assertEqual(figure_placement(boxes, 0, 15)[1], 1)
            # Use spare space above the grid line before shrinking.
            self.assertEqual(figure_placement(boxes, 16, 1500)[1], 1)
            baseline, factor = figure_placement(boxes, 18, 1650)
            self.assertLess(factor, 1)
            first, label, last = scale_figure(boxes, factor)
            self.assertEqual(first[2:], last[2:])
            self.assertAlmostEqual(baseline + first[3] + first[5], H - 48)
            self.assertAlmostEqual(label[2] - first[2], (boxes[1][2] - boxes[0][2])*factor)
            self.assertAlmostEqual(label[6], boxes[1][6]*factor)
            self.assertIsNone(figure_placement(boxes, 20, 1900))
            self.assertIsNone(figure_placement(self.layout(kind,1200,12), 18, 1650))


class SketchTest(unittest.TestCase):
    def test_endpoint_ink(self):
        # A hole on an axis must clear both the axis and the curve, including
        # after jitter and page fitting.
        script = """
        const {plot} = require('./desktop/plot.cjs');
        console.log(JSON.stringify(plot(['open: (0,0)','closed: (1,0)','points: (0,0) (1,0)'],1)));
        """
        fig = json.loads(subprocess.check_output(
            ["node","-e",script], cwd=Path(__file__).resolve().parents[1]))
        fig.update(diagram="plot",labels=[])
        for scale,jitter in [(1,0),(1,1.5),(0.6,1),(0.25,0)]:
            renderer = DocumentRendererV2(None,jitter=jitter)
            drawn = sketch(fig,renderer.sketch_rng,jitter,"rough")
            ink = Image.new("L",(700*AA,400*AA))
            renderer.draw_figure(ImageDraw.Draw(ink),"diagram",drawn,50,80,scale,(0,0))
            def pixel(point):
                x,y = point
                return ink.getpixel((round((50+x*scale)*AA),round((80+y*scale)*AA)))
            trace,ring,dot = drawn["paths"][-3:]
            self.assertEqual(pixel(trace["points"][0]),0)
            self.assertEqual(pixel(ring["points"][0]),255)
            self.assertEqual(pixel(trace["points"][-1]),255)
            self.assertFalse(dot["fill"])
            self.assertEqual(dot["points"][-1], trace["points"][-1])

    def test_small_ink_dots(self):
        pts = [(6*math.cos(i*math.pi/8), 6*math.sin(i*math.pi/8)) for i in range(16)]
        figure = {"diagram":"plot", "labels":[], "paths":[
            {"role":"dot", "fill":True, "points":pts}]}
        def marker(style, seed=8):
            return sketch(figure,random.Random(seed),0,style)["paths"][0]
        for style in ("precise", "classic"):
            self.assertTrue(marker(style)["fill"])
        for style in ("neat", "natural", "rough"):
            dot = marker(style)
            self.assertEqual(dot, marker(style))
            self.assertNotEqual(dot, marker(style, 9))
            self.assertFalse(dot["fill"])
            self.assertGreater(len(dot["points"]), 32)
            self.assertAlmostEqual(math.hypot(*dot["points"][-1]), 0)
            self.assertLess(dot["pressure"], marker("classic")["pressure"])
            radii = [math.hypot(x,y) for x,y in dot["points"]]
            self.assertLess(sum(radii)/len(radii), 4)


    def test_freehand_samples(self):
        from sketch import freehand_plot
        paths = [
            {"role":"axis", "points":[(-20,120),(560,120)]},
            {"role":"axis", "points":[(0,260),(0,-20)]},
            {"role":"trace", "points":[(0,120),(65,20),(135,120)]},
            {"role":"trace", "points":[(135,120),(200,220),(270,120)]},
            {"role":"trace", "points":[(x,120) for x in range(540)]},
            {"role":"stem", "points":[(135,120),(135,20)]},
            {"role":"dot", "points":[(129,20),(141,20),(135,14),(135,26)]},
        ]
        fig = {"diagram":"plot","labels":[],"paths":paths}
        def render(style, seed=42):
            return sketch(fig, random.Random(seed), 1, style)["paths"]
        self.assertEqual(render("natural"), render("natural"))
        self.assertNotEqual(render("natural"), render("classic"))
        self.assertNotEqual(render("natural"), render("natural", 3))
        self.assertEqual(render("precise"), sketch(fig, random.Random(42), 0)["paths"])
        for seed in range(12):
            _, _, a, b, flat, stem, dot = [p["points"] for p in
                freehand_plot(paths, random.Random(seed), 1.5)]
            self.assertEqual(a[0], (0,120))
            self.assertEqual(a[-1], b[0])
            self.assertLess(a[1][1], 120)
            self.assertGreater(b[1][1], 120)
            self.assertTrue(all(y == 120 for x,y in flat))
            self.assertTrue(all(x < u for (x,_),(u,_) in zip(flat,flat[1:])))
            self.assertEqual(stem[0], (135,120))
            for axis, target in zip(zip(*dot), stem[1]):
                self.assertAlmostEqual((min(axis)+max(axis))/2, target)

    def test_plot_alignment(self):
        fig = {"diagram":"plot","labels":[],"paths":[
            {"role":"trace","points":[(0,150),(80,0),(160,75),(240,75),(320,150)]},
            {"role":"tick","points":[(0,150),(0,160)]},
            {"role":"axis","points":[(80,180),(80,0)]},
        ]}
        def strokes(seed,amount):
            return [p["points"] for p in sketch(fig,random.Random(seed),amount)["paths"]]
        flat = strokes(2,0)[0]
        self.assertTrue(all(y==75 for x,y in flat if 160<=x<=240))
        self.assertEqual(strokes(2,0),strokes(5,0))
        self.assertEqual(strokes(2,1),strokes(2,1))
        self.assertNotEqual(strokes(2,1),strokes(5,1))
        for seed in range(8):
            line,tick,axis = strokes(seed,1.5)
            self.assertEqual(line[0],tick[0])
            self.assertIn(axis[-1],line)

    def test_coil(self):
        counts = set()
        for seed in range(24):
            points = winding((0,0), (94,0), random.Random(seed), 1)
            self.assertEqual(points[0], (0,0))
            self.assertEqual(points[-1], (94,0))
            peaks = sum(a[1] > b[1] < c[1] for a,b,c in zip(points,points[1:],points[2:]))
            counts.add(peaks)
            # No cusp at the joins between turns.
            for i in range(20,len(points)-1,20):
                a,b,c = points[i-1:i+2]
                self.assertLess(a[0],b[0])
                self.assertLess(b[0],c[0])
                self.assertLess(abs(c[1]-a[1]),0.3)
        self.assertEqual(counts, {4,5,6})

    def test_arrow(self):
        path = {"role":"arrow", "points":[(0,6),(12,0),(0,-6)]}
        left,tip,right = symbol(path,random.Random(42),1)[0]
        self.assertEqual(tip, (12,0))
        self.assertNotAlmostEqual(math.dist(tip,left),math.dist(tip,right))

    def test_branch_placement(self):
        # Exercise the actual contract between the circuit parser and Python layout.
        script = """
        const {circuit} = require('./desktop/circuit.cjs');
        const parts = ['R1 a b right','R2 b c right','R3 b GND down','C1 c GND down'];
        console.log(JSON.stringify([circuit(parts,0), circuit(['node a 0 0',...parts],0),
          circuit(['Q1 c b e NPN','RE e GND down'],0)]));
        """
        auto,fixed,series = json.loads(subprocess.check_output(
            ["node","-e",script], cwd=Path(__file__).resolve().parents[1]))
        self.assertIsNone(fixed["grid"])
        self.assertEqual(auto["grid"],[218,126])
        def placed(fig, seed):
            return place_branches(fig,random.Random(seed),1)["paths"]
        for seed in range(24):
            paths = placed(auto,seed)
            # The main line and tap still meet. Both leads follow the displaced body.
            i,j,k = [branch["first"] for branch in auto["branches"][:3]]
            junction = paths[i+1]["points"][-1]
            self.assertEqual(junction,paths[j]["points"][0])
            self.assertEqual(junction,paths[k]["points"][0])
            self.assertNotAlmostEqual(junction[0]-paths[i]["points"][0][0],
                                      paths[j+1]["points"][-1][0]-junction[0])
            for branch in auto["branches"][:3]:
                n = branch["first"]
                self.assertEqual(paths[n+2]["points"],
                                 [paths[n]["points"][1],paths[n+1]["points"][0]])
            self.assertEqual(placed(fixed,seed)[j]["points"][0],(218,0))
            q = placed(series,seed)
            emitter = next(p for p in q if p.get("role")=="terminal")
            self.assertEqual(emitter["points"][-1],q[series["branches"][0]["first"]]["points"][0])
        def ink(seed):
            return [p["points"] for p in sketch(dict(auto,diagram="circuit"),random.Random(seed),0)["paths"]]
        self.assertEqual(ink(0),ink(1))

    def test_source_symbols(self):
        script = """
        const {circuit} = require('./desktop/circuit.cjs');
        const cases = [];
        for (const type of 'VIEHFG')
          for (const dir of ['up','down','left','right'])
            cases.push(circuit([type+'1 a b '+dir],0));
        console.log(JSON.stringify(cases));
        """
        cases = json.loads(subprocess.check_output(
            ["node","-e",script],cwd=Path(__file__).resolve().parents[1]))
        for fig in cases:
            kind = fig["runs"][0]["kind"]
            for seed in range(10):
                paths = place_branches(fig,random.Random(seed),1)["paths"]
                body = {p["role"]:p["points"] for p in paths[2:]}
                self.assertIn("source-ring" if kind in "VI" else "diamond",body)
                u,v = paths[0]["points"][-1],paths[1]["points"][0]
                length = math.dist(u,v)
                def projection(point):
                    return sum((c-a)*(b-a) for a,b,c in zip(u,v,point))/length
                if kind in "VEH":
                    self.assertEqual(body["through"],[u,v])
                    signs = [p["points"] for p in paths if p["role"]=="polarity"]
                    self.assertEqual(len(signs),3)
                    self.assertTrue(all(projection(p)<0 for line in signs[:2] for p in line))
                    self.assertTrue(all(projection(p)>length for p in signs[2]))
                else:
                    a,b = body["crossbar"]
                    self.assertAlmostEqual(projection(a),projection(b))
                    left,tip,right = body["arrow"]
                    self.assertIn(tip,paths[1]["points"])
                    for wing in (left,right):
                        self.assertTrue(length<projection(wing)<projection(tip))
                    self.assertLess(projection(tip),projection(paths[1]["points"][-1]))

    def test_walk_and_shared_return(self):
        script = """
        const {circuit} = require('./desktop/circuit.cjs');
        const parts = ['ground shared','G1 c GND down','W1 b c right','R1 a b right',
                       'V1 a GND down','R2 b GND down'];
        console.log(JSON.stringify(circuit(parts,0)));
        """
        fig = json.loads(subprocess.check_output(
            ["node","-e",script],cwd=Path(__file__).resolve().parents[1]))
        self.assertEqual([r["kind"] for r in pen_order(fig["runs"])],["V","R","R","W","G"])
        paths = place_branches(fig,random.Random(23),1)["paths"]
        rail = [path["points"] for path in paths if path["role"]=="return"]
        self.assertEqual(rail[0][-1],rail[1][0])
        for branch in fig["branches"]:
            if branch.get("source"):
                point = paths[branch["first"]+1]["points"][-1]
                self.assertTrue(any(point in segment for segment in rail))
        self.assertEqual(sum(p["role"]=="bar" for p in paths),3)
        result = sketch(dict(fig,diagram="circuit"),random.Random(23),1)
        orders = [p["order"] for p in result["paths"]]
        self.assertEqual(orders,sorted(orders))
        self.assertTrue(all(label["order"] in orders for label in result["labels"]))
        # Reach the middle tap with its vertical leg before returning across the bottom.
        layers = place_branches(fig,random.Random(23),1)["sequence"]
        self.assertEqual([p["order"] for p in layers if p["role"]=="return"],[2,4])

    def test_block_routing(self):
        script = """
        const {block} = require('./desktop/block.cjs');
        const data = [['series: A -> B'], ['parallel: A | - B'], ['series: G','feedback: - H -> F'],
                      ['parallel: 1 | B | C','feedback: + 1']];
        console.log(JSON.stringify(data.map(lines=>block(lines,1))));
        """
        figures = json.loads(subprocess.check_output(
            ["node","-e",script], cwd=Path(__file__).resolve().parents[1]))
        for fig in figures:
            fig.update(diagram="block")
            for label in fig["labels"]:
                label["ink_width"] = 68
        cascade, difference, closed, mixed = map(layout_blocks,figures)
        def strokes(fig,role):
            return [p["points"] for p in fig["paths"] if p["role"]==role]
        self.assertEqual(len(strokes(cascade,"arrow")),3)
        self.assertEqual(len(strokes(difference,"sum")),1)
        self.assertEqual(len(strokes(difference,"sign")),3)
        self.assertEqual(len(strokes(mixed,"sum")),2)
        self.assertEqual(len(strokes(mixed,"junction")),2)
        self.assertEqual(len(strokes(mixed,"frame")),2)
        h,f = [closed["labels"][i] for i in closed["loop"]["boxes"]]
        self.assertGreater(h["x"],f["x"])
        self.assertGreater(h["y"],0)
        self.assertEqual(strokes(closed,"arrow")[-1][1],strokes(closed,"link")[-1][-1])
        for fig in (cascade,difference,closed,mixed):
            tips = [p[1] for p in strokes(fig,"arrow")]
            self.assertTrue(all(tip in [p[-1] for p in strokes(fig,"link")] for tip in tips))
            drawn = sketch(fig,random.Random(810),1)
            self.assertGreater(len(drawn["paths"]),len(fig["paths"]))

    def test_signal_blocks(self):
        rect = {"rect":[60,0,290,136],"points":[(60,0),(290,0),(290,136),(60,136),(60,0)]}
        head = {"role":"arrow","points":[(46,60),(60,68),(46,76)]}
        shaft = {"points":[(0,68),(60,68)]}
        label = {"anchor":"middle","x":175,"y":80,"size":32,"ink_width":76}
        fig = {"diagram":"svg","paths":[rect,shaft,head],"labels":[label]}
        gaps = []
        for seed in range(16):
            fitted = fit_blocks(fig,random.Random(seed),1)
            top,right,bottom,left,wire,arrow = fitted["paths"]
            x = left["points"][0][0]
            self.assertGreater(x,95)
            self.assertEqual(wire["points"][-1],arrow["points"][1])
            gaps.append(x-arrow["points"][1][0])
            self.assertTrue(fitted["labels"][0]["block"])
        self.assertGreater(max(gaps),5)
        self.assertLess(min(gaps),3)
        self.assertEqual(len(sketch(fig,random.Random(8),0)["paths"]),3)
        for labels in ([],[label,label]):
            self.assertEqual(fit_blocks(dict(fig,labels=labels),random.Random(7),1)["paths"],fig["paths"])
        busy = dict(fig,paths=fig["paths"]+[{"points":[(95,12),(242,124)]}])
        self.assertEqual(fit_blocks(busy,random.Random(7),1)["paths"],busy["paths"])

    def test_lead_finishes_preserve_junctions(self):
        leads = [{"role":"wire","joint":0,"points":[(-50,0),(0,0)]},
                 {"role":"wire","joint":1,"points":[(42,0),(92,0)]}]
        def sample(seed, paths):
            fig = {"diagram":"circuit","labels":[],"paths":paths}
            return [p["points"] for p in sketch(fig,random.Random(seed),1)["paths"]]
        for body in ("resistor","bar","coil"):
            parts = [dict(p,body=body,order=0) for p in leads]
            changed = []
            for seed in range(32):
                original = sample(seed,leads)
                drawn = sample(seed,parts)
                # Both leads are drawn from the component out towards the junction.
                gaps = []
                for before,after in zip(original,drawn):
                    self.assertEqual(before[-2:],after[-2:])
                    # Only the distance along the wire is a shortfall.
                    dx,dy = (b-a for a,b in zip(before[0],before[1]))
                    x,y = (b-a for a,b in zip(before[0],after[0]))
                    gaps.append((x*dx+y*dy)/math.hypot(dx,dy))
                changed.extend(gaps)
                self.assertLessEqual(sum(g>3.9 for g in gaps),1)
            self.assertGreater(max(changed),4)

    def test_terminals_and_seed(self):
        figure = {"diagram":"circuit", "labels":[], "paths":[
            {"points":[(-40,0),(0,0)]},
            {"role":"resistor","points":[(0,0),(42,0)]},
            {"role":"coil","points":[(42,0),(42,94)]},
            {"points":[(42,94),(42,130)]},
        ]}
        def sample(seed, amount=1):
            return [p["points"] for p in sketch(figure,random.Random(seed),amount)["paths"]]
        self.assertEqual(sample(8),sample(8))
        self.assertNotEqual(sample(8),sample(9))
        self.assertEqual(sample(8,0),sample(9,0))
        for seed in range(15):
            start,side1,side2,coil,end = sample(seed,1.5)
            self.assertIn(start[-1],side2)
            self.assertIn(coil[0],side1)
            self.assertEqual(coil[-1],end[0])

    def test_multichar_nfkc_glyphs(self):
        from render_v2 import CHAR_ALIAS, KaitiFontProvider, PROCEDURAL_SHAPES
        self.assertEqual(CHAR_ALIAS[" \u0307"], "⋅")
        self.assertIn("⋅", PROCEDURAL_SHAPES)
        self.assertEqual(CHAR_ALIAS[" \u0308"], "¨")
        self.assertIn("¨", PROCEDURAL_SHAPES)
        provider = KaitiFontProvider(jitter=0.0)
        rng = random.Random(7)
        for sample in (" \u0303", "''", "∫∫", "①", "Ω", "→"):
            glyph = provider.make_glyph(sample, rng)
            self.assertGreater(glyph.w, 0)
            self.assertGreater(glyph.h, 0)


if __name__ == "__main__":
    unittest.main()
