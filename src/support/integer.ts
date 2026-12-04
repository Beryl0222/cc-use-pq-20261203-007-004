// Exact integral transportation on a bipartite support with convex
// piecewise-linear costs.  Each connection exposes at most a few marginal
// segments; capacities and node balances are integers, so successive shortest
// paths return an integral flow whose cost is the sum of the chosen segments.

export interface Segment {
  capacity: number;
  cost: number;
}

export interface IntegerArc {
  from: number;
  to: number;
  segments: Segment[];
}

interface Edge {
  to: number;
  reverse: number;
  capacity: number;
  cost: number;
}

interface HeapEntry {
  node: number;
  distance: number;
}

class Heap {
  private readonly queue: HeapEntry[] = [];
  get size() { return this.queue.length; }
  push(node: number, distance: number) {
    const q = this.queue;
    let at = q.length;
    q.push({node,distance});
    while (at > 0) {
      const parent = (at - 1) >> 1;
      if (q[parent].distance <= q[at].distance) break;
      [q[parent],q[at]] = [q[at],q[parent]];
      at = parent;
    }
  }
  pop(): HeapEntry {
    const q = this.queue;
    const first = q[0];
    const tail = q.pop()!;
    if (!q.length) return first;
    q[0] = tail;
    for (let at = 0;;) {
      const left = 2*at+1;
      const right = left+1;
      if (left >= q.length) break;
      const child = right < q.length && q[right].distance < q[left].distance ? right : left;
      if (q[at].distance <= q[child].distance) break;
      [q[at],q[child]] = [q[child],q[at]];
      at = child;
    }
    return first;
  }
}

export interface Dispatch {
  state: 'optimal' | 'infeasible';
  total: number;
  sent: number;
  flow: number[];
  cost: number;
}

export function dispatch(
  leftCount: number,
  rightCount: number,
  leftMass: readonly number[],
  rightMass: readonly number[],
  arcs: IntegerArc[],
): Dispatch {
  const total = leftMass.reduce((sum,x)=>sum+x,0);
  const demand = rightMass.reduce((sum,x)=>sum+x,0);
  const flow = new Array<number>(arcs.length).fill(0);
  if (total !== demand || !Number.isSafeInteger(total) || total < 0) {
    return {state:'infeasible',total,sent:0,flow,cost:0};
  }
  if (total === 0) return {state:'optimal',total,sent:0,flow,cost:0};
  const base = leftCount;
  const source = leftCount + rightCount;
  const sink = source + 1;
  const graph: Edge[][] = Array.from({length:sink+1},()=>[]);
  const add = (from: number,to: number,capacity: number,cost: number) => {
    const forward: Edge = {to,reverse:graph[to].length,capacity,cost};
    graph[to].push({to:from,reverse:graph[from].length,capacity:0,cost:-cost});
    graph[from].push(forward);
    return forward;
  };
  for (const [i,x] of leftMass.entries()) if (x > 0) add(source,i,x,0);
  for (const [j,x] of rightMass.entries()) if (x > 0) add(base+j,sink,x,0);
  const references = arcs.map(arc => arc.segments.map(segment =>
    segment.capacity > 0 ? add(arc.from,base+arc.to,segment.capacity,segment.cost) : null));
  const potential = potentialFor(leftCount,rightCount,base,arcs);
  const distances = new Float64Array(sink+1);
  const settled = new Uint8Array(sink+1);
  const parent = new Int32Array(sink+1);
  const pick = new Int32Array(sink+1);
  let dispatched = 0;
  while (dispatched < total) {
    distances.fill(Infinity);
    settled.fill(0);
    parent.fill(-1);
    distances[source] = 0;
    const heap = new Heap();
    heap.push(source,0);
    while (heap.size) {
      const {node,distance} = heap.pop();
      if (settled[node] || distance > distances[node] + 1e-12) continue;
      settled[node] = 1;
      for (const [index,edge] of graph[node].entries()) {
        if (edge.capacity <= 0) continue;
        const reduced = edge.cost + potential[node] - potential[edge.to];
        const next = distance + Math.max(0,reduced);
        if (next >= distances[edge.to] - 1e-12) continue;
        distances[edge.to] = next;
        parent[edge.to] = node;
        pick[edge.to] = index;
        heap.push(edge.to,next);
      }
    }
    if (!settled[sink]) break;
    for (let v=0;v<=sink;v++) if (settled[v]) potential[v] += distances[v];
    let amount = total - dispatched;
    for (let at=sink;at!==source;) {
      const from = parent[at];
      amount = Math.min(amount,graph[from][pick[at]].capacity);
      at = from;
    }
    if (!(amount > 0)) break;
    for (let at=sink;at!==source;) {
      const from = parent[at];
      const edge = graph[from][pick[at]];
      edge.capacity -= amount;
      graph[at][edge.reverse].capacity += amount;
      at = from;
    }
    dispatched += amount;
  }
  let cost = 0;
  for (const [i,arc] of arcs.entries()) {
    for (const [k,reference] of references[i].entries()) {
      if (!reference) continue;
      const used = arc.segments[k].capacity - reference.capacity;
      flow[i] += used;
      cost += used * arc.segments[k].cost;
    }
  }
  return {
    state: dispatched >= total ? 'optimal' : 'infeasible',
    total,sent:dispatched,flow,cost,
  };
}

// A zero-cost virtual origin supplies initial feasible potentials: every
// connection segment has a non-negative reduced cost and every source-side
// node is reached at distance zero.
function potentialFor(leftCount: number,rightCount: number,base: number,arcs: IntegerArc[]) {
  const potential = new Float64Array(leftCount+rightCount+2);
  const perColumn = new Float64Array(rightCount);
  for (const arc of arcs) {
    for (const segment of arc.segments) {
      if (segment.capacity > 0) {
        perColumn[arc.to] = Math.min(perColumn[arc.to],segment.cost);
      }
    }
  }
  let terminal = 0;
  for (let j=0;j<rightCount;j++) {
    potential[base+j] = perColumn[j];
    terminal = Math.min(terminal,perColumn[j]);
  }
  potential[base+rightCount+1] = terminal;
  return potential;
}
