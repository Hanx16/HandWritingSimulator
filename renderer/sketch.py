"""Seeded pen strokes for schematic symbols and line drawings, in layout coordinates."""
import math
import random


def winding(a, b, rng, amount):
    """One continuous trace. Each turn has a horizontal tangent at both joins."""
    x, y = a
    dx, dy = b[0]-x, b[1]-y
    length = math.hypot(dx, dy)
    count = 5 + round(min(1, amount) * rng.choice((-1, 0, 1)))
    widths = [1 + amount * rng.uniform(-0.21, 0.21) for _ in range(count)]
    total = sum(widths)
    pts = [a]
    start = 0
    for width in widths:
        height = 19 + amount * rng.uniform(-3.5, 3.5)
        lean = amount * rng.uniform(-3.5, 3.5)
        for i in range(1, 21):
            t = i/20
            bump = (1-math.cos(2*math.pi*t))/2
            # Move faster across both extrema so the crest and valley stay round.
            roll = t + 0.071*math.sin(4*math.pi*t) - 0.04*math.sin(2*math.pi*t)
            along = (start + width*roll)/total
            along += lean*bump/length
            pts.append((x+dx*along+dy*height*bump/length, y+dy*along-dx*height*bump/length))
        start += width
    pts[-1] = b
    return pts


def symbol(path, rng, amount):
    """Return pen lifts as separate strokes, with the original terminal positions."""
    pts = path["points"]
    role = path.get("role")
    def deviation(limit):
        return rng.uniform(-limit, limit)*amount

    if role in ("source-ring", "sum") and amount:
        # Keep the four contact points while varying the quadrants of the loop.
        cx,cy = (pts[0][0]+pts[16][0])/2,(pts[0][1]+pts[16][1])/2
        pressure = [deviation(0.135) for _ in range(4)]
        ring = []
        for i,(x,y) in enumerate(pts[:-1]):
            delta = pressure[i//8]*math.sin(math.pi*(i%8)/8)
            ring.append((x+(x-cx)*delta, y+(y-cy)*delta))
        return [ring+[ring[0],ring[1]]]
    if role == "resistor":
        (x,y), (u,v) = pts
        length = math.hypot(u-x, v-y)
        tx, ty = (u-x)/length, (v-y)/length
        # Draw the two sides separately. Slight overrun at a corner is intentional.
        def corner(cx, cy, side):
            w = side*(9 + deviation(2.2))
            d = deviation(2.4)
            return cx+tx*d-ty*w, cy+ty*d+tx*w
        a, b = corner(x,y,-1), corner(u,v,-1)
        c, d = corner(u,v,1), corner(x,y,1)
        over = amount*rng.uniform(0.5, 3)
        return [[a,b,pts[1],c], [c,d,pts[0],a,(a[0]+ty*over,a[1]-tx*over)]]
    if role == "coil":
        return [winding(*pts, rng, amount)]
    if role == "arrow":
        left, tip, right = pts
        bias = rng.choice((-1,1))*amount*rng.uniform(0.11,0.25)
        def arm(p, scale):
            u,v = p[0]-tip[0],p[1]-tip[1]
            tilt = deviation(0.12)
            return tip[0]+scale*u-tilt*v, tip[1]+scale*v+tilt*u
        return [[arm(left,1+bias),tip,arm(right,1-bias)]]
    if role == "bar":
        (x,y), (u,v) = pts
        cx, cy = (x+u)/2, (y+v)/2
        def end(px,py):
            return px+deviation(2.0),py+deviation(2.0)
        return [[end(x,y),(cx,cy),end(u,v)]]
    return [pts]


def pen_order(runs):
    """Visit connected neighbours, completing a nearby stack before extending a rail."""
    remaining = list(runs)
    known = set()
    cursor = None
    while remaining:
        def priority(run):
            pins = run["pins"]
            connected = [p for p in pins if tuple(p) in known]
            vertical = len({p[0] for p in pins}) == 1
            distance = min(math.dist(cursor,p) for p in connected) if connected else 0
            x,y = min(pins)
            # Prefer entering via the input and defer labelling the output port.
            return (not connected, run["kind"]=="output", distance, x,
                    run["kind"]!="input", not vertical, y, run["kind"])
        run = min(remaining,key=priority)
        remaining.remove(run)
        pins = run["pins"]
        unseen = [p for p in pins if tuple(p) not in known]
        cursor = max(unseen or pins)
        known.update(map(tuple,pins))
        yield run


def column_widths(figure, runs):
    """Budget space for the preceding branch and its label as the sketch grows."""
    widths = {}
    step = figure["grid"][0]
    for run in runs:
        xs = [p[0] for p in run["pins"]]
        left,right = min(xs),max(xs)
        slot = round(left/step)
        if left!=right:
            # Short blank links, more room for a device in the signal path.
            span = {"W":128, "Q":198, "L":208}.get(run["kind"],178)
            for col in range(slot,round(right/step)):
                widths[col] = max(widths.get(col,0),span)
        elif run["kind"] not in ("input","output","vcc") and run["label"] is not None:
            label = figure["labels"][run["label"]]
            formula = label.get("formula",{})
            height = max(1,formula.get("asc",0)+formula.get("desc",0))
            text_width = label["size"]*formula.get("width",0)/height
            widths[slot] = max(widths.get(slot,0), min(310,100+text_width))
    if widths:
        for col in range(min(widths),max(widths)):
            widths.setdefault(col,112)
    return widths


def _spacing(step, values, rng, amount, widths=None):
    """Redistribute adjacent grid lines once, so every branch shares the same rails."""
    first = math.floor(min(values)/step)
    last = math.ceil(max(values)/step)
    positions = [first*step]
    for cell in range(first,last):
        if widths is None:
            target = step*rng.uniform(0.78,1.11)
        else:
            target = widths.get(cell,step)*rng.uniform(0.91,1.14)
        positions.append(positions[-1]+step+amount*(target-step))

    def coordinate(value):
        cell = math.floor(value/step)-first
        if cell == len(positions)-1:
            return positions[-1]
        t = value/step-first-cell
        return positions[cell] + (positions[cell+1]-positions[cell])*t
    return coordinate


def place_branches(figure, rng, amount):
    """Move each component together with its caption, reconnecting both leads."""
    original = figure["paths"]
    labels = [dict(label) for label in figure["labels"]]
    plan = list(pen_order(figure.get("runs",[])))
    grid = figure.get("grid")
    if grid:
        points = [p for path in original for p in path["points"]]
        points.extend((l["x"],l["y"]) for l in labels)
        for l in labels:
            if l.get("alternate"):
                points.append(l["alternate"][:2])
        xs,ys = zip(*points)
        fx = _spacing(grid[0],xs,rng,amount,column_widths(figure,plan))
        fy = _spacing(grid[1],ys,rng,amount)
        def position(p):
            return fx(p[0]),fy(p[1])
    else:
        def position(p):
            return tuple(p)

    paths = [dict(path,points=[position(p) for p in path["points"]]) for path in original]
    for label in labels:
        label["x"],label["y"] = position((label["x"],label["y"]))
    terminals = {path["points"][-1]:path for path in paths if path.get("role")=="terminal"}
    by_label = {group["label"]:group for group in figure["branches"]}
    groups = [by_label[r["label"]] for r in plan if r["label"] in by_label]
    for group in groups or figure["branches"]:
        first,end = group["first"],group["end"]
        a,u = original[first]["points"]
        v,b = original[first+1]["points"][0],original[first+1]["points"][-1]
        source = group.get("source")
        before,after = {"current":(12,36), "voltage":(22,22)}.get(source,(8,8))
        start,stop = position(a),position(b)
        span = math.dist(start,stop)
        length = math.dist(u,v)
        tx,ty = (stop[0]-start[0])/span,(stop[1]-start[1])/span
        # Ground returns end independently. Keep a short straight lead on both sides.
        ground = group["ground"]
        if ground:
            terminal = terminals.get(start if ground>0 else stop)
            if terminal and ty:
                # A series return continues the transistor lead. Share its free
                # length instead of leaving an extra empty cell before the part.
                elbow = terminal["points"][-2]
                pin = terminal["points"][-1]
                shift = (elbow[1]-pin[1])*amount*0.75
                terminal["points"][-1] = (pin[0],pin[1]+shift)
                start,stop = (start[0],start[1]+shift),(stop[0],stop[1]+shift)
            old = a if ground<0 else b
            change = max(length+max(22,before+after)-span, amount*rng.uniform(-0.19,0.23)*span)
            base = start if ground<0 else stop
            new = base[0]+ground*change*tx, base[1]+ground*change*ty
            if ground<0:
                start = new
            else:
                stop = new
            for index in range(end,end+3):
                # Preserve the bar centre even across differently sized grid cells.
                paths[index]["points"] = [(new[0]+(x-old[0]),new[1]+(y-old[1]))
                                          for x,y in original[index]["points"]]
            span += change

        size = min(1+amount*rng.uniform(-0.19,0.06), (span-before-after)/length)
        spare = span-size*length
        slide = min(42,max(0,(spare-before-after)/2))*amount*rng.uniform(-0.84,0.84)
        slide += (before-after)/2
        sway = min(4,spare*0.05)*amount*rng.uniform(-1,1)
        cx = (start[0]+stop[0])/2+tx*slide-ty*sway
        cy = (start[1]+stop[1])/2+ty*slide+tx*sway
        mx,my = (u[0]+v[0])/2,(u[1]+v[1])/2

        def local(p):
            return cx+(p[0]-mx)*size,cy+(p[1]-my)*size

        body = original[first+2]["role"]
        paths[first].update(points=[start,local(u)],joint=0,body=body)
        paths[first+1].update(points=[local(v),stop],joint=1,body=body)
        for index in range(first+2,end):
            paths[index]["points"] = [local(p) for p in original[index]["points"]]

        if source == "current":
            # Lock the arrow tip to the actual tilted outgoing lead.
            tip = paths[end-1]["points"][1]
            direction = math.dist(local(v),stop)
            t = 25*size/direction
            point = tuple(x+(y-x)*t for x,y in zip(local(v),stop))
            paths[first+1]["points"].insert(1,point)
            paths[end-1]["points"] = [(x-tip[0]+point[0],y-tip[1]+point[1])
                                      for x,y in paths[end-1]["points"]]
            paths[end-1]["points"][1] = point

        idx = group["label"]
        src = figure["labels"][idx]
        offset = amount*rng.uniform(-17,17)
        gap = amount*rng.uniform(-4,6)
        labels[idx]["x"] = cx+src["x"]-mx+tx*offset+abs(ty)*gap
        labels[idx]["y"] = cy+src["y"]-my+ty*offset-abs(tx)*gap
        x,y,anchor = src["alternate"]
        labels[idx]["alternate"] = cx+x-mx+tx*offset,cy+y-my+ty*offset,anchor

    if plan:
        # A rail is extended in short stretches as the next leg reaches the paper.
        tail = paths[max(r["end"] for r in plan):]
        returns = [p for p in tail if p["role"]=="return"]
        sequence = []
        rail_y = returns[0]["points"][0][1] if returns else None
        leftmost, rightmost = math.inf, -math.inf
        for order,run in enumerate(plan):
            group = by_label.get(run["label"])
            if run["label"] is not None:
                labels[run["label"]]["order"] = order
            strokes = paths[run["first"]:run["end"]]
            if group:
                start = group["first"]-run["first"]
                stop = group["end"]-run["first"]
                if group.get("source") == "voltage":
                    # Draw the wire through the device before circling it.
                    strokes[start+1],strokes[start+2] = strokes[start+2],strokes[start+1]
                elif not group.get("source"):
                    # Enter the part, draw its body, leave it, then finish the return.
                    strokes.insert(stop-1,strokes.pop(start+1))
            if returns:
                # An upper wire can pass the next tap before its leg exists.
                # Only close the bottom span between legs that have actually landed.
                for path in strokes:
                    if path["role"]=="wire":
                        for x,y in path["points"]:
                            if y==rail_y:
                                leftmost,rightmost = min(leftmost,x),max(rightmost,x)
                ready = [p for p in returns if leftmost<=p["points"][0][0]
                         and p["points"][-1][0]<=rightmost]
                strokes.extend(ready)
                returns = [p for p in returns if p not in ready]
            sequence.extend(dict(p,order=order) for p in strokes)
        finishing = returns + [p for p in tail if p["role"]!="return"]
        sequence.extend(dict(p,order=len(plan)) for p in finishing)
        # Preserve the indexed representation for geometry checks and consumers.
        return dict(figure,paths=paths,labels=labels,sequence=sequence)
    return dict(figure,paths=paths,labels=labels)


def fit_blocks(figure, rng, amount):
    """Fit single-label SVG blocks without rescaling text or stretching arrowheads."""
    paths = list(figure["paths"])
    labels = [dict(label) for label in figure["labels"]]
    arrowheads = sum(p.get("role")=="arrow" for p in paths)
    # Vary the first stop and keep some breathing room between successive blocks.
    previous_gap = None
    for index, frame in enumerate(figure["paths"]):
        if "rect" not in frame:
            continue
        l,t,r,b = frame["rect"]
        x,y = (l+r)/2,(t+b)/2
        inside = [label for label in labels if l<label["x"]<r and t<label["y"]<b]
        if len(inside)!=1:
            continue
        label = inside[0]
        h = label["size"]
        if (label["anchor"]!="middle" or not label.get("ink_width") or h<=0
                or abs(label["x"]-x)>0.12*(r-l) or abs(label["y"]-y)>0.9*h):
            continue
        # A plot area or a compound symbol may also have a centred caption.
        tol = min(2,h*0.06)
        if any(l+tol<u<r-tol and t+tol<v<b-tol
               for j,p in enumerate(figure["paths"]) if j!=index for u,v in p["points"]):
            continue
        attachments = []
        for j,path in enumerate(paths):
            if j==index or "rect" in path:
                continue
            arrow = path.get("role")=="arrow"
            for end in ([1] if arrow else [0,-1]):
                u,v = path["points"][end]
                sides = (abs(v-t),abs(u-r),abs(v-b),abs(u-l))
                if l-tol<=u<=r+tol and t-tol<=v<=b+tol and min(sides)<=tol:
                    attachments.append((j,end,sides.index(min(sides)),u,v))
        # Leave enough edge for every port, even if it is away from the centre.
        half_w = max(label["ink_width"]/2+0.8*h,1.32*h)
        half_h = 0.97*h
        for _,_,side,u,v in attachments:
            if side%2:
                half_h = max(half_h,abs(v-y)+0.38*h)
            else:
                half_w = max(half_w,abs(u-x)+0.38*h)
        w0,h0 = (r-l)/2,(b-t)/2
        w = w0-min(1,amount)*max(0,w0-half_w)
        height = h0-min(1,amount)*max(0,h0-half_h)
        if height<0.72*h or w<label["ink_width"]/2+0.32*h:
            continue
        label.update(x=x+rng.uniform(-0.08,0.08)*h*amount,
                     y=y+rng.uniform(-0.06,0.06)*h*amount,baseline=False,block=True)
        corners = [(x-w,y-height),(x+w,y-height),(x+w,y+height),(x-w,y+height)]
        contacts = [set() for _ in corners]
        # A hand aims at the border; the arrow and its shaft miss by the same amount.
        key = lambda side,u,v: (side,round(u,1),round(v,1))
        tips = {key(side,u,v) for j,end,side,u,v in attachments if end==1}
        targets = {}
        for j,end,side,u,v in attachments:
            port = key(side,u,v)
            if port not in targets:
                edge = [(u,y-height),(x+w,v),(u,y+height),(x-w,v)][side]
                contacts[side].add(edge)
                nx,ny = [(0,-1),(1,0),(0,1),(-1,0)][side]
                miss = rng.uniform(-0.10,0.09)
                if port in tips:
                    leave_space = rng.random()<0.68
                    if leave_space or (arrowheads>1 and previous_gap is False):
                        miss = rng.uniform(0.23,0.40)
                    previous_gap = miss>0.1
                gap = miss*amount*min(36,h)
                shift = rng.uniform(-0.08,0.08)*amount*h
                targets[port] = (edge[0]+nx*gap-ny*shift,edge[1]+ny*gap+nx*shift)
            target = targets[port]
            other = paths[j]
            pts = list(other["points"])
            if other.get("role")=="arrow":
                pts = [(a+(target[0]-u),b+(target[1]-v)) for a,b in pts]
                pts[1] = target
            else:
                if end==0:
                    pts.reverse()
                # A close-fitting box may already be smaller than the requested gap.
                # Trim back the sampled shaft to avoid doubling over the arrow tip.
                nx,ny = [(0,-1),(1,0),(0,1),(-1,0)][side]
                while len(pts)>1 and (pts[-1][0]-target[0])*nx+(pts[-1][1]-target[1])*ny<0:
                    pts.pop()
                pts.append(target)
                if end==0:
                    pts.reverse()
            paths[j] = dict(other,points=pts)

        # Draw each side with its own pen lift, sometimes overshooting or stopping short.
        scale = min(h, height, w)*amount
        gap,over = rng.sample(range(4),2)
        edges = []
        for i,(a,b) in enumerate(corners):
            c,d = corners[(i+1)%4]
            axis = i%2
            sign = 1 if i<2 else -1
            start = rng.uniform(-0.055,0.055)*scale
            stop = rng.uniform(-0.055,0.055)*scale
            if i==gap and rng.random()<0.83:
                stop = -rng.uniform(0.20,0.30)*scale
            elif i==over:
                stop = rng.uniform(0.17,0.32)*scale
            p,q = [a,b],[c,d]
            p[axis] -= sign*start
            q[axis] += sign*stop
            ports = sorted(contacts[i],key=lambda pt:sign*pt[axis])
            edges.append({"points":[p,*ports,q]})
        paths[index] = dict(frame,edges=edges)
    expanded = [edge for path in paths for edge in path.get("edges",[path])]
    return dict(figure,paths=expanded,labels=labels)


def _pen_end(line, reach, sideways, anchor=0):
    """Change only the last few units of a stroke, never its opposite junction."""
    x,y = line[-1]
    dx,dy = x-line[-2][0],y-line[-2][1]
    length = math.hypot(dx,dy)
    if not length:
        return
    dx,dy = dx/length,dy/length
    reach = max(reach,-0.60*math.dist(line[anchor],line[-1]))
    while len(line)>anchor+2 and (line[-2][0]-x)*dx+(line[-2][1]-y)*dy>reach-3:
        line.pop()
    line[-1] = x+dx*reach-dy*sideways, y+dy*reach+dx*sideways


PLOT_STYLES = {"precise": 0, "classic": 0, "neat": 0.48, "natural": 1, "rough": 1.5}


def pen_dot(points, rng, strength):
    """Wind an uneven loop inwards, finishing on the actual sample."""
    cx, cy = ((min(axis)+max(axis))/2 for axis in zip(*points))
    radius = 0.80*max(math.hypot(x-cx, y-cy) for x,y in points)
    turns = rng.uniform(2.05, 2.65)
    tilt = rng.uniform(0, math.tau)
    c, s = math.cos(tilt), math.sin(tilt)
    squash = 1 - strength*rng.uniform(0.10, 0.24)
    phase = rng.uniform(0, math.tau)
    steps = round(20*turns)
    stroke = []
    for i in range(steps+1):
        t = i/steps
        a = math.tau*turns*t
        # Overlap the first loop, then pull each turn a little off centre.
        r = radius*(1.01 - 0.78*t)*(1 + 0.10*strength*math.sin(2.6*a + phase))
        u = r*math.cos(a) + radius*strength*0.14*math.sin(0.62*a + phase)
        v = r*squash*math.sin(a) + radius*strength*0.13*math.cos(0.8*a)
        stroke.append((cx+c*u-s*v, cy+s*u+c*v))
    stroke.append((cx, cy))
    return stroke


def freehand_plot(paths, rng, strength):
    """Place data relative to the axes before applying the shared paper warp."""
    axes = [p["points"] for p in paths if p.get("role") == "axis"]
    horizontal = next((a for a,b in axes if a[1] == b[1]), None)
    if not horizontal:
        return paths
    oy = horizontal[1]
    ox = next((a[0] for a,b in axes if a[0] == b[0]), 0)
    phases = [rng.uniform(0, math.tau) for _ in range(6)]

    def estimate(x, y):
        # Smooth drift in spacing, shared by adjoining pieces and their dots.
        # The horizontal map stays increasing even at maximum strength.
        u, v = x - ox, y - oy
        dx = (5.4*math.sin(u/48 + phases[0]) + 3.1*math.sin(u/19 + phases[1])
              + 0.65*math.sin(u/8 + phases[2])) * math.tanh(u/42)
        # Vary peak height and curvature without changing the sign of a value.
        dy = (0.050*math.sin(u/37 + phases[3]) + 0.026*math.sin(u/16 + phases[4])
              + 0.008*math.sin(u/7 + phases[5])) * min(155, max(-155, v))
        return x + strength*dx, y + strength*dy

    def sample(x, y):
        # A discrete sample starts at its own tick. Limit tilt on short stems.
        a, b = estimate(x, y)
        return x + (a-x)*min(0.4, abs(y-oy)/260), b

    result = []
    for path in paths:
        role, pts = path.get("role"), path["points"]
        if role == "stem":
            pts = [pts[0], sample(*pts[1])]
        elif role == "trace":
            pts = [estimate(x,y) for x,y in pts]
        elif role in ("open", "closed", "dot"):
            # Translate rings by their centres rather than stretching the hole.
            cx, cy = ((min(axis)+max(axis))/2 for axis in zip(*pts))
            x, y = sample(cx, cy) if role == "dot" else estimate(cx, cy)
            r = (0.92 if role == 'open' else 1) * (1 + strength*rng.uniform(-0.075, 0.075))
            pts = [(x+(a-cx)*r, y+(b-cy)*r) for a,b in pts]
        elif role == "tick":
            (x,y), (a,b) = pts
            length = 1 + strength*rng.uniform(-0.24, 0.24)
            lean = strength*rng.uniform(-1.8, 1.8)
            pts = [(x,y), (x+lean,y+(b-y)*length)] if x == a else [(a+(x-a)*length,b+lean),(a,b)]
        result.append(dict(path, points=pts))
    return result


def sketch(figure, rng, jitter, plot_style='classic'):
    """Warp shared coordinates together, then vary pen pressure and the bow of each line."""
    is_plot = figure["diagram"] == "plot"
    is_svg = figure["diagram"] == "svg"
    is_circuit = figure["diagram"] == "circuit"
    strength = PLOT_STYLES[plot_style] if is_plot else 0
    amount = min(1.5, jitter)
    if is_plot and plot_style == "precise":
        amount = 0
    if (is_svg or figure["diagram"]=="block") and amount and any("rect" in path for path in figure["paths"]):
        figure = fit_blocks(figure, rng, amount)
    if amount and "branches" in figure:
        figure = place_branches(figure, rng, min(1,amount))
    # SVG coordinates can be in arbitrary units. The importer normalizes the viewport.
    unit = (figure.get("width") or 760)/760 if is_svg else 1
    phase = [rng.random()*2*math.pi for _ in range(6)]
    tilt = rng.uniform(-0.017,0.017)

    def warp(x,y):
        if not amount:
            return x,y
        u,v = x/unit, y/unit
        dx = (4.1*math.sin(v/97+u/161+phase[0]) + 2.8*math.sin(v/55-u/67+phase[1])
              + 0.5*math.sin(v/12+u/29+phase[2]))
        dy = (tilt*u + 5.1*math.sin(u/130-v/152+phase[3]) + 2.4*math.sin(u/54+v/63+phase[4])
              + 0.55*math.sin(u/14-v/33+phase[5]))
        return x+dx*unit*amount, y+dy*unit*amount

    paths = []
    # Isolate the small finishing strokes from branch placement and the text seed.
    detail = random.Random(phase[0])
    short_leads = set()
    dots = random.Random(phase[1]) if strength else None
    source = figure.get("sequence",figure["paths"])
    if strength:
        source = freehand_plot(source, detail, strength)
    for path in source:
        role = path.get("role")
        if dots is not None and role in ("dot", "closed"):
            path = dict(path, points=pen_dot(path["points"], dots, strength), fill=False)
        elif dots is not None and role == "open":
            # Slightly oval, but keep a closed contour for clearing the centre.
            pts = path["points"]
            ys = [y for x,y in pts]
            cy = (min(ys)+max(ys))/2
            lean = dots.uniform(-0.16, 0.16)*strength
            ratio = 1 + dots.uniform(-0.12, 0.12)*strength
            ring = [(x+lean*(y-cy), cy+(y-cy)*ratio) for x,y in pts]
            path = dict(path, points=ring)
        for lift,pts in enumerate(symbol(path, rng, amount)):
            line = []
            for a,b in zip(pts,pts[1:]):
                segment_start = len(line)
                dx, dy = b[0]-a[0], b[1]-a[1]
                length = math.hypot(dx,dy)
                n = max(1, min(512, math.ceil(length/(4*unit))))
                bow = rng.uniform(-0.019,0.019)*amount if n>1 and is_circuit else 0
                for i in range(n):
                    t = i/n
                    bend = 4*t*(1-t)*bow
                    line.append(warp(a[0]+dx*t-dy*bend, a[1]+dy*t+dx*bend))
            line.append(warp(*pts[-1]))
            if path.get("role") in ("wire","return") and len(line)>6 and amount:
                # Overshoot, then occasionally draw back along the last few mm.
                # Keep the contact itself in the stroke, even at maximum jitter.
                # Extend only the outer end of a component lead, away from the body.
                joint = 1 if path["role"]=="return" else path.get("joint")
                if joint is None:
                    joint = rng.randrange(2)
                if joint == 0:
                    line.reverse()
                px,py = line[-1]
                dx,dy = px-line[-2][0],py-line[-2][1]
                norm = math.hypot(dx,dy) or 1
                dx,dy = dx/norm,dy/norm
                chance = rng.random()
                if chance < 0.39:
                    extra = amount*rng.uniform(1.4,4.8)
                    line.append((px+dx*extra,py+dy*extra))
                if chance < 0.19:
                    back = amount*rng.uniform(6,15)
                    side = amount*rng.uniform(-1.8,1.8)
                    line.append((px-dx*back-dy*side,py-dy*back+dx*side))
            if amount and is_circuit:
                if path.get("body") in ("resistor","bar","coil") and len(line)>6:
                    # The outer end is the shared node. Vary the component end only.
                    line.reverse()
                    reach = detail.uniform(-1.5,3.7)
                    order = path.get("order")
                    if detail.random()<0.18 and order not in short_leads:
                        reach = detail.uniform(-5.0,-4.0)
                        short_leads.add(order)
                    if path["body"]=="bar":
                        reach = min(2.0,reach)
                    _pen_end(line,reach*min(1.1,amount),detail.uniform(-2.7,2.7)*amount)
                    line.reverse()
                elif role=="resistor" and lift==0:
                    reach = detail.choice((-1,1))*detail.uniform(1.5,5.4)
                    _pen_end(line,reach*amount,detail.uniform(-1.2,1.2)*amount,segment_start)
                elif path.get("ground"):
                    # A separate pen lift for each ground bar.
                    shift = detail.uniform(-3.5,3.5)*amount
                    line = [(px+shift,py) for px,py in line]
            # A short second pass at a pen lift. Keep the same endpoints and
            # path count so markers are still painted last.
            if role == "trace" and strength and len(line) > 50 and detail.random() < 0.38*strength:
                mid = detail.randrange(12, len(line)-12)
                start = mid
                while start and math.dist(line[start], line[mid]) < 12 and mid-start < 32:
                    start -= 1
                if start < mid-1:
                    # Retrace the same geometry with a new pressure phase,
                    # including when the selected section lies on zero.
                    line[mid+1:mid+1] = line[start:mid][::-1] + line[start+1:mid+1]
            weight = 1
            if is_plot:
                weight = 1.13 if role in ("trace","stem","impulse") else 0.84
                if strength and role in ("dot", "closed"):
                    weight = 0.65
            paths.append({"points":line, "order":path.get("order",0), "fill":path.get("fill",False),
                          "pressure":weight*(1+amount*rng.uniform(-0.12,0.12)),
                          "phase":rng.uniform(0, 2*math.pi)})
            if is_plot and role=="open":
                paths[-1]["hollow"] = True
    labels = []
    for src in figure["labels"]:
        x,y = warp(src["x"],src["y"])
        label = dict(src,x=x,y=y)
        if is_circuit:
            label["size"] *= 1+amount*rng.uniform(-0.08,0.08)
            label["y"] += amount*rng.uniform(-5,5)
            if not src.get("alternate"):
                label["x"] += amount*rng.uniform(-8,8)
                label["y"] -= amount*rng.uniform(0,17)
        if src.get("alternate"):
            u,v,anchor = src["alternate"]
            label["alternate"] = (*warp(u,v),anchor)
        labels.append(label)
    result = dict(figure, paths=paths, labels=labels)
    result.pop("sequence", None)
    return result
