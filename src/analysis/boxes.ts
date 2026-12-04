// Whole-box allocation on top of a verified continuous estimate.
//
// The continuous estimate is never replaced by a freshly optimised transport
// plan: the caller supplies both-side integer commitments, the connections
// that are already loaded, and the acceptable deviation budget.  Every
// candidate plan keeps the committed totals, the loaded boxes, and minimises a
// weighted distance to the continuous flows.

import type {Problem} from '../domain/problem.js';
import type {Kernel} from '../support/prepare.js';
import type {Balance} from '../numeric/balance.js';
import type {distribution} from './metrics.js';
import type {ConfirmedEntry} from '../artifact/run.js';
import {dispatch,type IntegerArc,type Segment} from '../support/integer.js';
import {direction,linearRules} from '../numeric/adjoint.js';
import {compareId,distinct,id,integer,list,need,quantity,record,sum} from '../domain/validate.js';

type Report = ReturnType<typeof distribution>;
type Options = {window:number;arcs:string[]|null};

interface RouteSpec {
  name:string;
  arcs:string[];
  limit:number;
  priority:number;
}

interface Acceptance {
  total:number;
  routes:RouteSpec[];
}

export interface BoxRequest {
  commitments: {left:number[];right:number[];derived:boolean};
  confirmed: Map<number,number>;
  carried: ConfirmedEntry[];
  acceptance: Acceptance;
  stability: Options | undefined;
}

// Both sides must name every node exactly once; counts are whole boxes.
function side(value:unknown,nodes:Problem['left'],label:string):number[] {
  const entries=list(value,nodes.length,nodes.length,label,v=>{
    const row=record(v,['id','count'],[],label);
    return {id:id(row.id,'批次'),count:integer(row.count,0,1e6,label+'箱数')};
  });
  distinct(entries,row=>row.id,label);
  const counts=new Map(entries.map(e=>[e.id,e.count]));
  for (const node of nodes) need(counts.has(node.id),label+'缺少批次 '+node.id);
  return nodes.map(node=>counts.get(node.id)!);
}

function commitmentsOf(problem:Problem,raw:unknown) {
  if (raw===undefined) {
    return {
      left:problem.left.map(node=>Math.round(node.mass)),
      right:problem.right.map(node=>Math.round(node.mass)),
      derived:true,
    };
  }
  const d=record(raw,['left','right'],[],'整数承诺');
  return {
    left:side(d.left,problem.left,'来源批次承诺'),
    right:side(d.right,problem.right,'接续批次承诺'),
    derived:false,
  };
}

function confirmedOf(
  problem:Problem,
  report:Report,
  carried:ConfirmedEntry[],
  raw:unknown,
):{counts:Map<number,number>;entries:ConfirmedEntry[]} {
  // A request may omit `confirmed` when the estimate itself carries the
  // asynchronous confirmations.  Direct and carried entries are united; when
  // both mention one connection the counts must agree, because the estimate
  // already treats its own record as loaded.
  const direct=raw===undefined
    ? []
    : list(raw,0,30000,'已装车确认',value=>{
      const row=record(value,['arc','count'],[],'已装车确认');
      return {arc:id(row.arc,'确认连接'),count:integer(row.count,0,1e6,'已装车箱数')};
    });
  distinct(direct,row=>row.arc,'已装车确认');
  const merged=new Map(carried.map(row=>[row.arc,row.count]));
  for (const row of direct) {
    const previous=merged.get(row.arc);
    need(previous===undefined||previous===row.count,'确认清单与估计中的记录不一致');
    merged.set(row.arc,row.count);
  }
  const index=new Map(problem.arcs.map((arc,i)=>[arc.id,i]));
  const counts=new Map<number,number>();
  const entries:ConfirmedEntry[]=[];
  for (const [arc,count] of merged) {
    need(index.has(arc),'确认连接未登记');
    const at=index.get(arc)!;
    need(report.arcs[at].active,'确认连接在连续估计中是结构零');
    counts.set(at,count);
    entries.push({arc,count});
  }
  return {counts,entries};
}

function acceptanceOf(problem:Problem,raw:unknown):Acceptance {
  const d=record(raw,['total'],['routes'],'接受条件');
  const total=quantity(d.total,0,1e9,'总偏差上限');
  if (d.routes===undefined) return {total,routes:[]};
  const known=new Set(problem.arcs.map(arc=>arc.id));
  const routes=distinct(list(d.routes,1,16,'关注路线',value=>{
    const row=record(value,['name','arcs','limit','priority'],['priority'],'关注路线');
    const arcs=distinct(list(row.arcs,1,30000,'路线连接',v=>id(v,'连接')),v=>v,'路线连接');
    need(arcs.every(arc=>known.has(arc)),'关注路线引用了未登记连接');
    return {
      name:id(row.name,'关注路线'),
      arcs,
      limit:quantity(row.limit,0,1e9,'路线偏差上限'),
      priority:integer(row.priority??1,1,100,'路线优先级'),
    };
  }),row=>row.name,'关注路线');
  return {total,routes};
}

function stabilityOf(problem:Problem,raw:unknown):Options|undefined {
  if (raw===undefined) return undefined;
  const d=record(raw,[],['arcs','window'],'稳定性请求');
  const window=quantity(d.window??.2,0,.5,'不稳定判定窗口');
  if (d.arcs===undefined) return {window,arcs:null};
  const known=new Set(problem.arcs.map(arc=>arc.id));
  const arcs=list(d.arcs,1,30000,'稳定连接',v=>id(v,'连接'));
  need(new Set(arcs).size===arcs.length,'稳定连接存在重复');
  need(arcs.every(arc=>known.has(arc)),'稳定连接未登记');
  return {window,arcs};
}

export function readBoxRequest(
  problem:Problem,
  report:Report,
  raw:unknown,
  carried:ConfirmedEntry[]=[],
):BoxRequest {
  const d=record(raw,['acceptance'],['commitments','confirmed','stability'],'整箱分配请求');
  const commitments=commitmentsOf(problem,d.commitments);
  const merged=confirmedOf(problem,report,carried,d.confirmed);
  const confirmed=merged.counts;
  const acceptance=acceptanceOf(problem,d.acceptance);
  const stability=stabilityOf(problem,d.stability);
  return {commitments,confirmed,carried:merged.entries,acceptance,stability};
}

// A convex piecewise-linear penalty for |x-target| in whole units.  The
// segment costs are chosen so that the total segment cost is
// weight*|x-target| - weight*|target|, a per-connection constant.
function penalty(target:number,weight:number,capacity:number):Segment[] {
  if (weight<=0) return [{capacity,cost:0}];
  const floor=Math.floor(target);
  const fraction=target-floor;
  if (floor<0) return [{capacity,cost:weight}];
  const segments:Segment[]=[];
  if (floor>0) segments.push({capacity:Math.min(floor,capacity),cost:-weight});
  if (capacity>floor) segments.push({capacity:1,cost:weight*(1-2*fraction)});
  if (capacity>floor+1) segments.push({capacity:capacity-floor-1,cost:weight});
  return segments;
}

interface Plan {
  boxes: number[];
  open: number[];
  total: number;
  cost: number;
}

// Both node positions are resolved once; the integer program only sees
// indices and the unit capacities of the open boxes.
function planFor(
  problem:Problem,
  report:Report,
  confirmed:number[],
  active:number[],
  targets:number[],
  leftMass:number[],
  rightMass:number[],
  total:number,
  weight:(index:number)=>number,
):Plan|null {
  const row=new Map(problem.left.map((node,i)=>[node.id,i]));
  const column=new Map(problem.right.map((node,i)=>[node.id,i]));
  const arcs:IntegerArc[]=active.map(index=>({
    from:row.get(problem.arcs[index].from)!,
    to:column.get(problem.arcs[index].to)!,
    segments:penalty(targets[index],weight(index),total),
  }));
  const result=dispatch(problem.left.length,problem.right.length,leftMass,rightMass,arcs);
  if (result.state!=='optimal') return null;
  const boxes=new Array<number>(problem.arcs.length).fill(0);
  const open=new Array<number>(problem.arcs.length).fill(0);
  for (const [position,index] of active.entries()) {
    const value=Math.round(result.flow[position]);
    open[index]=value;
    boxes[index]=Math.round(confirmed[index]+value);
  }
  let deviation=0;
  for (const [i] of problem.arcs.entries()) deviation+=distanceTo(report,i,boxes[i]);
  return {boxes,open,total:deviation,cost:result.cost};
}

function distanceTo(report:Report,index:number,count:number) {
  return Math.abs(count-report.arcs[index].flow!);
}

function routeDeviation(
  boxes:number[],
  report:Report,
  route:RouteSpec,
):number {
  const index=new Map(report.arcs.map((arc,i)=>[arc.id,i]));
  return sum(route.arcs.map(arc=>distanceTo(report,index.get(arc)!,boxes[index.get(arc)!])));
}

interface Conditional {
  cap:number;
  attainable:boolean;
  closest:number;
  shortfall:number;
  objective:number|null;
  lowerBound:number;
  certified:boolean;
  evaluations:number;
}

// Minimise `objective` over integral allocations subject to `constraint <= cap`.
// Each evaluation is an exact integer program "min weighted distance", where
// the weights are the objective weights plus a multiplier mu on the
// constrained connections.  `exactMinimum` is the true integer minimum of the
// constraint (a program with weight one on the constrained connections only),
// so a cap below it is certified unattainable rather than merely unreached.
//
// For every mu>=0 the value achieve(mu)+mu*(measure(mu)-cap) is a lower bound
// for the objective over {constraint <= cap} (when cap is attainable) or over
// {constraint <= exactMinimum} (when it is not), because every candidate
// satisfies the inequality used.  The returned objective is an actual plan,
// so together they bracket the constrained optimum; `certified` says the two
// ends meet within the flow's numerical resolution.
function conditional(
  solve:(mu:number)=>Plan|null,
  objective:(plan:Plan)=>number,
  constraint:(plan:Plan)=>number,
  cap:number,
  exactMinimum:number,
  scale:number,
):Conditional {
  const attainable=exactMinimum<=cap+1e-9;
  // When the cap cannot be reached, answer at the closest attainable point.
  const target=attainable?cap:exactMinimum;
  const closest=exactMinimum;
  let best:Plan|null=null;
  let bound=-Infinity;
  let evaluations=0;
  const inspectPlan=(mu:number,plan:Plan)=>{
    evaluations++;
    bound=Math.max(bound,objective(plan)+mu*(constraint(plan)-target));
    if (constraint(plan)<=target+1e-9 && (!best || objective(plan)<objective(best))) {
      best=plan;
      return true;
    }
    return false;
  };
  const base=solve(0);
  if (!base) {
    return {cap,attainable,closest,shortfall:Math.max(0,closest-cap),
      objective:null,lowerBound:0,certified:false,evaluations:0};
  }
  // The multiplier is a price per unit of the constraint; wiggle room of the
  // two objectives is at most their values, hence the 4*scale ceiling.
  inspectPlan(0,base);
  // Multipliers large enough to buy every whole box on the constrained
  // connections are ~scale; above that the weighted sum stops changing.
  const ceiling=Math.max(4,4*scale)+1;
  let lower=0;
  let upper=-1;
  let mu=0;
  while (upper<0) {
    const next=Math.min(ceiling,mu*4+1);
    if (next<=mu) break;
    mu=next;
    const plan=solve(mu);
    if (!plan) break;
    if (inspectPlan(mu,plan)) upper=mu;
    else lower=mu;
  }
  if (upper>=0) {
    // Close the bracket around the multiplier where the cap starts to hold.
    for (let i=0;i<40 && upper-lower>0;i++) {
      const middle=(lower+upper)/2;
      if (middle===lower||middle===upper) break;
      const plan=solve(middle);
      if (!plan) break;
      if (inspectPlan(middle,plan)) upper=middle;
      else lower=middle;
    }
    const extreme=solve(ceiling);
    if (extreme) inspectPlan(ceiling,extreme);
  }
  const value=best?objective(best):null;
  const certified=value!==null&&Number.isFinite(bound)&&Math.max(0,bound)<=value+1e-6;
  return {
    cap,attainable,closest,shortfall:Math.max(0,closest-cap),
    objective:value,
    lowerBound:Number.isFinite(bound)?Math.max(0,bound):0,
    certified,evaluations,
  };
}

function stabilityReport(
  problem:Problem,
  report:Report,
  kernel:Kernel,
  output:Balance,
  boxes:number[],
  options:Options,
):unknown[] {
  const index=new Map(problem.arcs.map((arc,i)=>[arc.id,i]));
  const near=problem.arcs.map((arc,i)=>{
    const value=report.arcs[i].flow!;
    const nearest=Math.round(value);
    const shift=value-nearest;
    const distance=.5-Math.abs(shift);
    return {i,arc,value,nearest,shift,distance};
  });
  let selected:typeof near;
  if (options.arcs) {
    selected=options.arcs.map(arc=>near[index.get(arc)!]);
  } else {
    const fitted=near.filter(row=>row.distance<=options.window).sort((a,b)=>a.distance-b.distance);
    selected=fitted.slice(0,80);
  }
  const rules=linearRules({});
  return selected.map(row=>{
    const seed=new Array<number>(problem.arcs.length).fill(0);
    seed[row.i]=1;
    const derivative=direction(kernel,output,seed,rules);
    const slope=derivative.values?derivative.values[row.i]:null;
    const reliable=derivative.status==='checked'&&slope!==null&&Math.abs(slope)>1e-7;
    const upperDistance=.5-row.shift;
    const lowerDistance=-.5-row.shift;
    const cell: [number,number]=[row.nearest-.5,row.nearest+.5];
    return {
      id:row.arc.id,
      continuous:row.value,
      allocation:boxes[row.i],
      nearest:row.nearest,
      cell,
      sameInteger:boxes[row.i]===row.nearest,
      unstable:row.distance<=options.window,
      boundaryDistance:row.distance,
      derivative:slope,
      derivativeStatus:derivative.status,
      reliable,
      // Signed cost change that moves the curve onto a boundary; the side
      // tells the caller which sign of a small cost edit matters.
      costToUpperBoundary:reliable?upperDistance/slope!:null,
      costToLowerBoundary:reliable?lowerDistance/slope!:null,
      // A confirmation that keeps the integer result the same does not
      // justify claiming fewer boxes: the local slope alone never decides a
      // whole-unit change while the curve stays inside one cell.
      sameIntegerWarrantsRelief:false,
    };
  });
}

export function boxes(
  problem:Problem,
  kernel:Kernel,
  output:Balance,
  report:Report,
  request:BoxRequest,
) {
  need(report.status==='converged','连续估计未收敛');
  const {commitments,confirmed,acceptance}=request;
  const leftTotal=sum(commitments.left);
  const rightTotal=sum(commitments.right);
  if (leftTotal!==rightTotal) {
    return {
      state:'infeasible' as const,reason:'commitment-total-mismatch' as const,
      leftTotal,rightTotal,shortage:Math.abs(leftTotal-rightTotal),derived:commitments.derived,
    };
  }
  const confirmedCounts=problem.arcs.map((_,i)=>confirmed.get(i)??0);
  const loaded=(node:string,side:'from'|'to')=>sum(problem.arcs.flatMap((arc,j)=>
    arc[side]===node?[confirmedCounts[j]]:[]));
  const leftLoaded=problem.left.map(node=>loaded(node.id,'from'));
  const rightLoaded=problem.right.map(node=>loaded(node.id,'to'));
  const leftOpen=commitments.left.map((count,i)=>count-leftLoaded[i]);
  const rightOpen=commitments.right.map((count,i)=>count-rightLoaded[i]);
  if (leftOpen.some(v=>v<0)||rightOpen.some(v=>v<0)) {
    return {
      state:'infeasible' as const,reason:'confirmed-exceeds-commitment' as const,
      leftOpen,rightOpen,
    };
  }
  const active=problem.arcs.flatMap((arc,i)=>report.arcs[i].active?[i]:[]);
  const targets=problem.arcs.map((_,i)=>report.arcs[i].flow!-confirmedCounts[i]);
  const totalOpen=sum(leftOpen);
  const priorities=problem.arcs.map(()=>1);
  const routeIndex=acceptance.routes.map(route=>{
    const set=new Set(route.arcs.map(arc=>problem.arcs.findIndex(edge=>edge.id===arc)));
    for (const i of set) priorities[i]=Math.max(priorities[i],route.priority);
    return set;
  });
  const run=(weights:(i:number)=>number)=>planFor(
    problem,report,confirmedCounts,active,targets,leftOpen,rightOpen,totalOpen,weights);
  const primary=run(i=>priorities[i]);
  if (!primary) {
    return {
      state:'infeasible' as const,reason:'integer-support' as const,
      detail:'整数承诺在连续估计的有效支撑上无法实现',total:totalOpen,
    };
  }
  const routeValues=acceptance.routes.map(route=>routeDeviation(primary.boxes,report,route));
  const totalMet=primary.total<=acceptance.total+1e-9;
  const routesMet=routeValues.map((value,i)=>value<=acceptance.routes[i].limit+1e-9);
  const allRoutes=routesMet.every(Boolean);
  // With no route requirements "both" simply means the declared total held.
  const status=acceptance.routes.length===0
    ? (totalMet?'both':'neither')
    : totalMet&&allRoutes?'both':totalMet?'total-only':allRoutes?'route-only':'neither';
  const routeRows=acceptance.routes.map((route,i)=>({
    name:route.name,priority:route.priority,limit:route.limit,deviation:routeValues[i],
    met:routesMet[i],excess:Math.max(0,routeValues[i]-route.limit),
  }));

  // Exact integer programs for the two trade-off extremes.  run(()=>1) has
  // unit weight everywhere and returns the true integer minimum of the total
  // deviation; run(i=>set.has(i)?1:0) puts the whole weight on one route.
  const minTotal=run(()=>1);
  // Weight one on the route and zero elsewhere: the exact integer minimum of
  // the route deviation, independent of the total.
  const minRoutePlans=acceptance.routes.map((_,ri)=>run(i=>routeIndex[ri].has(i)?1:0));
  const tradeoffs=acceptance.routes.map((route,ri)=>{
    const set=routeIndex[ri];
    const routeFloor=minRoutePlans[ri]?routeDeviation(minRoutePlans[ri].boxes,report,route):null;
    const holdRoute=conditional(
      mu=>run(i=>1+(set.has(i)?mu:0)),
      plan=>plan.total,
      plan=>routeDeviation(plan.boxes,report,route),
      route.limit,
      routeFloor??0,
      Math.max(1,route.arcs.length),
    );
    const holdTotal=conditional(
      mu=>run(i=>(set.has(i)?1:0)+mu),
      plan=>routeDeviation(plan.boxes,report,route),
      plan=>plan.total,
      acceptance.total,
      minTotal?minTotal.total:0,
      Math.max(1,problem.arcs.length),
    );
    return {
      route:route.name,
      priority:route.priority,
      bestTotal:minTotal?minTotal.total:null,
      bestRoute:routeFloor,
      routeLimit:route.limit,
      totalLimit:acceptance.total,
      holdRoute,
      holdTotal,
      simultaneous:route.limit<(routeFloor??0)-1e-9||acceptance.total<(minTotal?.total??0)-1e-9
        ?'impossible':'possible',
    };
  });

  const allocation=problem.arcs.map((arc,i)=>{
    const value=report.arcs[i].flow!;
    const nearest=Math.round(value);
    return {
      id:arc.id,from:arc.from,to:arc.to,active:report.arcs[i].active,
      confirmed:confirmedCounts[i],open:primary.open[i],boxes:primary.boxes[i],
      continuous:value,deviation:primary.boxes[i]-value,priority:priorities[i],
      nearest,cell:[nearest-.5,nearest+.5] as [number,number],
    };
  });

  const near=(node:Problem['left'][number],box:number[],side:'from'|'to')=>
    sum(problem.arcs.flatMap((arc,j)=>arc[side]===node.id?[box[j]]:[]));
  const leftRows=problem.left.map((node,i)=>{
    const allocated=near(node,primary.boxes,'from');
    return {id:node.id,committed:commitments.left[i],loaded:leftLoaded[i],open:leftOpen[i],
      allocated,residual:allocated-commitments.left[i]};
  });
  const rightRows=problem.right.map((node,i)=>{
    const allocated=near(node,primary.boxes,'to');
    return {id:node.id,committed:commitments.right[i],loaded:rightLoaded[i],open:rightOpen[i],
      allocated,residual:allocated-commitments.right[i]};
  });

  return {
    state:'allocated' as const,
    estimate:kernel.inputHash,
    total:leftTotal,
    derivedCommitments:commitments.derived,
    commitments:{left:leftRows.map(row=>({id:row.id,count:row.committed})),
      right:rightRows.map(row=>({id:row.id,count:row.committed}))},
    confirmed:problem.arcs.flatMap((arc,i)=>confirmedCounts[i]>0?[{arc:arc.id,count:confirmedCounts[i]}]:[]),
    conservation:{left:leftRows,right:rightRows},
    acceptance:{total:acceptance.total,status,
      totalRequirement:{limit:acceptance.total,actual:primary.total,met:totalMet},
      routes:routeRows},
    // The integer program's exact cost plus the per-connection constant that
    // turns segment costs into the weighted distance actually minimised.
    weightedDistance:primary.cost+sum(problem.arcs.map((_,i)=>priorities[i]*Math.abs(targets[i]))),
    deviation:{total:primary.total,
      fixed:sum(problem.arcs.flatMap((arc,i)=>confirmedCounts[i]>0?[Math.abs(confirmedCounts[i]-report.arcs[i].flow!)]:[]))},
    allocation,
    tradeoffs,
    stability:request.stability?stabilityReport(problem,report,kernel,output,primary.boxes,request.stability):null,
    order:problem.arcs.map(arc=>arc.id).sort(compareId),
  };
}
