"""Place signal-flow blocks using the actual widths of the selected handwriting."""
import math


def layout_blocks(figure):
    labels = [dict(item) for item in figure["labels"]]
    channels, loop = figure["channels"], figure.get("loop")
    paths = []
    radius, gap = 18, 66

    def stroke(role, points, **kwargs):
        paths.append(dict(role=role, points=points, **kwargs))

    def arrow(points):
        stroke("link", points)
        (u, v), (x, y) = points[-2:]
        length = math.hypot(x-u, y-v)
        dx, dy = 16*(x-u)/length, 16*(y-v)/length
        stroke("arrow", [(x-dx+dy/2, y-dy-dx/2), (x,y), (x-dx-dy/2, y-dy+dx/2)])

    def node(x, junction=False):
        r = 4 if junction else radius
        ring = [(x+r*math.cos(i*math.pi/16), r*math.sin(i*math.pi/16)) for i in range(33)]
        stroke("junction" if junction else "sum", ring, fill=junction)
        if not junction:
            for slope in (-1, 1):
                stroke("cross", [(x-12,-12*slope), (x+12,12*slope)])

    def polarity(x, y, sign):
        stroke("sign", [(x-8,y), (x+8,y)])
        if sign=="+":
            stroke("sign", [(x,y-8), (x,y+8)])

    def box_width(i):
        label = labels[i]
        return max(2.7*label["size"], label["ink_width"]+1.5*label["size"])

    def span(branch):
        boxes = branch["boxes"]
        return sum(box_width(i) for i in boxes) + gap*(len(boxes)+1)

    def chain(branch, start, end, y, origin, destination, to_tap=False):
        # Follow the signal in declaration order, including right-to-left feedback.
        direction = 1 if end>start else -1
        x = start + direction*(gap+(abs(end-start)-span(branch))/2)
        route = [origin]
        if origin[1]!=y:
            route.append((start,y))
        for i in branch["boxes"]:
            label = labels[i]
            w = box_width(i)
            x2 = x + direction*w
            arrow(route+[(x,y)])
            label.update(x=(x+x2)/2, y=y)
            l,r = sorted((x,x2))
            t,b = y-label["size"], y+label["size"]
            stroke("frame", [(l,t),(r,t),(r,b),(l,b),(l,t)], rect=(l,t,r,b))
            route = [(x2,y)]
            x = x2 + direction*gap
        if destination[1]!=y:
            route.append((end,y))
        if to_tap:
            stroke("link", route+[destination])
        else:
            arrow(route+[destination])

    parallel = len(channels)>1
    entry = 82 if loop else 0
    start = entry+radius if loop else 0
    if loop:
        arrow([(0,0),(entry-radius,0)])
        node(entry)
        polarity(entry-37,-21,"+")
        polarity(entry-23,38,loop["sign"])
    if parallel:
        arrow([(start,0),(start+gap-20,0)])
        stroke("link", [(start+gap-20,0),(start+gap,0)])
        start += gap
        node(start, junction=True)

    width = max(span(branch) for branch in channels)
    # Two direct branches still need room for a visible horizontal run.
    if parallel:
        width = max(width, 160)
    tail = radius+gap if parallel and loop else 0
    if loop:
        width = max(width, span(loop)-(start-entry)-tail)
    end = start+width
    lanes = {1:[0], 2:[-75,75], 3:[-110,0,110]}[len(channels)]
    for branch,y in zip(channels,lanes):
        if parallel and y:
            side = 1 if y>0 else -1
            target = (end,side*radius)
            # Leave the left side for the middle input of a three-way sum.
            polarity(end+(23 if len(channels)==3 else -23),side*38,branch["sign"])
        elif parallel:
            target = (end-radius,0)
            polarity(end-40,-20,branch["sign"])
        else:
            target = (end,0)
        chain(branch, start, end, y, (start,0), target, to_tap=bool(loop) and not parallel)
    if parallel:
        node(end)
    outlet = end+radius if parallel else end
    if loop:
        if parallel:
            stroke("link", [(outlet,0),(outlet+gap,0)])
            outlet += gap
        node(outlet, junction=True)
        chain(loop, outlet, entry, lanes[-1]+110, (outlet,0), (entry,radius))
    if parallel or loop:
        arrow([(outlet,0),(outlet+gap,0)])
        outlet += gap
    for key,x,direction in (("input",0,-1),("output",outlet,1)):
        label = labels[figure[key]]
        label.update(x=x+direction*(12+label["ink_width"]/2), y=0)
    return dict(figure, labels=labels, paths=paths)
