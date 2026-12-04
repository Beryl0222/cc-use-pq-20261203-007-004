
import {strict as a} from 'node:assert';
import test from 'node:test';
import {readRules,type Problem} from '../src/domain/problem.js';
import {estimateOf,replay,seal,solve} from '../src/artifact/run.js';
import {readBoxRequest,boxes} from '../src/analysis/boxes.js';
import {dispatch,type IntegerArc} from '../src/support/integer.js';
import {confirmedDocument} from '../src/artifact/run.js';
import {digest} from '../src/artifact/canonical.js';
import {biased,close,grid,half,skewed,triple} from './support.js';

const feed=(entries:{arc:string;count:number}[]) =>
  confirmedDocument({arcs:entries.map(e=>({id:e.arc}))} as unknown as Problem,entries);

function commits(problem:Problem) {
  return {
    left:problem.left.map(node=>({id:node.id,count:1})),
    right:problem.right.map(node=>({id:node.id,count:1})),
  };
}

function allocate(problem:Problem,request:unknown) {
  const run=solve(problem,readRules({tolerance:1e-11}));
  a.equal(run.state,'feasible');
  if (run.state!=='feasible') throw new Error('算例不可行');
  const req=readBoxRequest(problem,run.report,request);
  const out=boxes(problem,run.kernel,run.output,run.report,req);
  return {run,out,req};
}

test('单独四舍五入会多出箱数，联合整箱分配保持两侧守恒', () => {
  const problem=half();
  const {run,out}=allocate(problem,{acceptance:{total:2}});
  const raw=[...run.output.values!];
  a.deepEqual(raw,[.5,.5,.5,.5]);
  // Rounding every connection by itself places four boxes; the joint integer
  // plan can only place two, and it keeps both sides at the committed totals.
  a.equal(raw.map(Math.round).reduce((s,x)=>s+x,0),4);
  if (out.state!=='allocated') throw new Error('整箱分配失败');
  a.equal(out.deviation.total,2);
  a.equal(out.conservation.left.reduce((s,row)=>s+row.allocated,0),2);
  a.equal(out.conservation.right.reduce((s,row)=>s+row.allocated,0),2);
  a.equal(out.allocation.filter(row=>row.boxes===1).length,2);
  // The integer plan is a permutation: one box per row and per column.
  for (const node of problem.left) {
    a.equal(out.conservation.left.find(row=>row.id===node.id)!.allocated,1);
  }
  for (const node of problem.right) {
    a.equal(out.conservation.right.find(row=>row.id===node.id)!.allocated,1);
  }
});

test('连续近似只决定拟合目标，不重新求最便宜的整数流', () => {
  // The 2x2 all-equal case has four transport-optimal integral plans.  The
  // continuous flows are all one half, so the allocation must stay close to
  // that estimate rather than claim a cheaper, unrelated integer optimum.
  const problem=half();
  const {run,out}=allocate(problem,{acceptance:{total:2}});
  if (out.state!=='allocated') throw new Error('整箱分配失败');
  const closest=[...run.output.values!].map((v):number=>Math.abs(1-v)>Math.abs(0-v)?1:0);
  a.ok(out.deviation.total<=closest.reduce((s,_,i)=>s+Math.abs(closest[i]-run.output.values![i]),0)+1e-9);
  // Any plan that zeroes two connections has the same transport cost; the
  // returned plan is selected by distance, not by a fresh cost optimum.
  a.equal(out.allocation.filter(row=>row.boxes===0).length,2);
});

test('同一整数结果区间内的小成本改动不申报减少实际箱数', () => {
  const problem=skewed();
  const {out}=allocate(problem,{acceptance:{total:3},stability:{window:.5}});
  if (out.state!=='allocated') throw new Error('整箱分配失败');
  const rows=out.stability as {
    id:string;unstable:boolean;allocation:number;nearest:number;cell:[number,number];
    sameIntegerWarrantsRelief:boolean;costToUpperBoundary:number|null;
    costToLowerBoundary:number|null;
  }[];
  a.equal(rows.length,9);
  for (const row of rows) {
    a.equal(row.unstable,true);
    a.equal(row.sameIntegerWarrantsRelief,false);
    a.equal(row.allocation,row.nearest);
    close(row.cell[1]-row.cell[0],1);
  }
  // Cost direction from the constrained adjoint: ax slopes down, so the upper
  // boundary needs a negative cost change and the lower one a positive change.
  const ax=rows.find(row=>row.id==='ax')!;
  a.ok(ax.costToUpperBoundary!<0);
  a.ok(ax.costToLowerBoundary!>0);
  const ay=rows.find(row=>row.id==='ay')!;
  a.ok(ay.costToUpperBoundary!<0);
  a.ok(ay.costToLowerBoundary!>0);
});

test('已确认装车固定在原连接，剩余货量单独办结且两侧守恒', () => {
  const problem=triple();
  const run=solve(problem,readRules({tolerance:1e-11}));
  if (run.state!=='feasible') throw new Error('算例不可行');
  const confirmed=[{arc:'ax',count:1}];
  const out=boxes(problem,run.kernel,run.output,run.report,
    readBoxRequest(problem,run.report,{commitments:commits(problem),confirmed,
      acceptance:{total:3}}));
  if (out.state!=='allocated') throw new Error('整箱分配失败');
  const ax=out.allocation.find(row=>row.id==='ax')!;
  a.equal(ax.confirmed,1);
  a.equal(ax.open,0);
  a.equal(ax.boxes,1);
  for (const row of out.conservation.left) a.equal(row.residual,0);
  for (const row of out.conservation.right) a.equal(row.residual,0);
  a.deepEqual(out.confirmed,[{arc:'ax',count:1}]);
  a.equal(out.derivedCommitments,false);
  // Confirming more boxes than the commitment cannot be absorbed.
  const tooMany=boxes(problem,run.kernel,run.output,run.report,
    readBoxRequest(problem,run.report,{confirmed:[{arc:'ax',count:2}],acceptance:{total:3}}));
  a.equal(tooMany.state,'infeasible');
  if (tooMany.state!=='infeasible') return;
  a.equal(tooMany.reason,'confirmed-exceeds-commitment');
  // Integer commitments must match on their own totals, not on the margins.
  const off={left:[{id:'a',count:1},{id:'b',count:1},{id:'c',count:1}],
    right:[{id:'x',count:2},{id:'y',count:1},{id:'z',count:1}]};
  const mismatch=boxes(problem,run.kernel,run.output,run.report,
    readBoxRequest(problem,run.report,{commitments:off,acceptance:{total:3}}));
  a.equal(mismatch.state,'infeasible');
  if (mismatch.state!=='infeasible') return;
  a.equal(mismatch.reason,'commitment-total-mismatch');
  a.equal(mismatch.shortage,1);
});

test('确认清单随估计留存，重放时核对而不改动连续结果', () => {
  const problem=triple();
  const entries=[{arc:'ax',count:1}];
  const document=seal(problem,readRules({tolerance:1e-11}),undefined,feed(entries));
  const stored=(document as unknown as {confirmed:{entries:{arc:string;count:number}[];digest:string}}).confirmed;
  a.deepEqual(stored.entries,entries);
  a.equal(typeof stored.digest,'string');
  // The continuous report is annotated but not otherwise changed.
  if (document.result.state!=='feasible') throw new Error('估计不可行');
  a.equal(document.result.report.arcs.find(row=>row.id==='ax')!.committed,1);
  a.equal(document.result.report.arcs.find(row=>row.id==='cz')!.committed,0);
});

test('两项接受条件冲突时给出另一项至少差多少，并按优先级取整箱方案', () => {
  const problem=biased();
  const off=['ay','az','bx','bz','cx','cy'];
  const {out}=allocate(problem,{commitments:commits(problem),
    acceptance:{total:2.82,routes:[{name:'off',arcs:off,limit:1.45,priority:2}]}});
  if (out.state!=='allocated') throw new Error('整箱分配失败');
  const trade=out.tradeoffs[0];
  a.equal(trade.holdRoute.attainable,true);
  a.equal(trade.holdRoute.certified,true);
  a.ok(trade.holdRoute.lowerBound<=trade.holdRoute.objective!+1e-6);
  // Holding the route at 1.5 needs at least this much total deviation, which
  // exceeds the declared total cap.
  a.ok(trade.holdRoute.objective!>2.82);
  a.equal(trade.holdTotal.attainable,true);
  a.ok(trade.holdTotal.objective!>=trade.bestRoute!-1e-6);
  // Raising the route priority changes the whole-box plan to prefer it.
  const low=allocate(problem,{commitments:commits(problem),
    acceptance:{total:2.9,routes:[{name:'off',arcs:off,limit:1.9,priority:1}]}});
  const high=allocate(problem,{commitments:commits(problem),
    acceptance:{total:2.9,routes:[{name:'off',arcs:off,limit:1.9,priority:5}]}});
  if (low.out.state!=='allocated'||high.out.state!=='allocated') throw new Error('整箱分配失败');
  a.ok(high.out.acceptance.routes[0].deviation<=low.out.acceptance.routes[0].deviation+1e-9);
  a.ok(high.out.acceptance.routes[0].deviation<=1.9+1e-9);
});

test('整数流求解与逐段枚举的小算例最优值一致', () => {
  const arcs:IntegerArc[]=[
    {from:0,to:0,segments:[{capacity:2,cost:0},{capacity:2,cost:1.5}]},
    {from:1,to:1,segments:[{capacity:2,cost:0},{capacity:2,cost:1.5}]},
    {from:0,to:1,segments:[{capacity:2,cost:.4}]},
    {from:1,to:0,segments:[{capacity:2,cost:.4}]},
  ];
  const direct=dispatch(2,2,[1,1],[1,1],arcs);
  a.equal(direct.state,'optimal');
  close(direct.cost,0,1e-12);
  a.deepEqual(direct.flow,[1,1,0,0]);
  const penalized=dispatch(2,2,[1,1],[1,1],arcs.map(arc=>({...arc,
    segments:arc.from===arc.to?[{capacity:2,cost:.8}]:[{capacity:2,cost:.4}]})));
  close(penalized.cost,.8,1e-12);
  a.deepEqual(penalized.flow,[0,0,1,1]);
  // Ties are broken consistently: the second integral plan has the same cost.
  const tie=dispatch(2,2,[1,1],[1,1],arcs.map(arc=>({...arc,
    segments:arc.from===arc.to?[{capacity:2,cost:.4}]:[{capacity:2,cost:.4}]})));
  a.equal(tie.state,'optimal');
  close(tie.cost,.8,1e-12);
  a.deepEqual(tie.flow,[0,0,1,1]);
  const totals=dispatch(2,2,[1,0],[0,1],arcs);
  a.equal(totals.state,'optimal');
  close(totals.cost,.4,1e-12);
  a.deepEqual(totals.flow,[0,0,1,0]);
  const balance=dispatch(2,2,[1,1],[2,0],arcs);
  a.equal(balance.state,'optimal');
  a.deepEqual(balance.flow,[1,0,0,1]);
  const mismatch=dispatch(2,2,[1,1],[1,0],arcs);
  a.equal(mismatch.state,'infeasible');
});

test('确认清单被改动时重放不等，缺省字段的旧制品仍可复验', () => {
  const problem=triple();
  const entries=[{arc:'ax',count:1},{arc:'by',count:1}];
  const document=seal(problem,readRules({tolerance:1e-11}),undefined,
    confirmedDocument(problem,entries));
  a.equal(replay(document).equal,true);
  // Repackaging the document with a different confirmation list keeps a
  // valid digest, so replay must notice the changed field rather than only
  // rejecting a truncated file.
  const altered=confirmedDocument(problem,[{arc:'ax',count:0},{arc:'by',count:1}]);
  const {digest:stamp,...body}=document as unknown as {digest:string}&Record<string,unknown>;
  const repacked={...body,confirmed:altered};
  const check=replay({...repacked,digest:digest(repacked)});
  a.equal(check.equal,false);
  // Replay compares the recomputed document field by field; a changed
  // confirmation list that also re-annotates the report shows up as such.
  a.ok(check.changes.length>0);
  a.ok(check.changes.includes('confirmed')||check.changes.includes('result'));
  // An artifact without confirmations replays exactly as before.
  const plain=seal(problem,readRules({tolerance:1e-11}));
  a.equal(replay(plain).equal,true);
  a.equal('confirmed' in plain,false);
});

test('估计工具交出已核对的连续结果与随附确认', () => {
  const problem=half();
  const document=seal(problem,readRules({tolerance:1e-11}));
  const loaded=estimateOf(document);
  a.deepEqual(loaded.confirmed,[]);
  a.equal(loaded.report.status,'converged');
  a.equal(loaded.report.arcs.length,4);
  close(loaded.output.margins!.total,2);
  const confirmed=estimateOf(seal(problem,readRules({tolerance:1e-11}),undefined,
    confirmedDocument(problem,[{arc:'ax',count:1}])));
  a.deepEqual(confirmed.confirmed,[{arc:'ax',count:1}]);
  a.equal(confirmed.report.arcs.find(row=>row.id==='ax')!.committed,1);
});
