"""Geometry checks for hand-drawn symbols. No profile or browser required."""
import json
import math
import subprocess
from pathlib import Path
import random
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "renderer"))
from sketch import fit_blocks, pen_order, place_branches, sketch, symbol, winding


class SketchTest(unittest.TestCase):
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


if __name__ == "__main__":
    unittest.main()
