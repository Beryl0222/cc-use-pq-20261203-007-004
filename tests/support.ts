
import {readFileSync} from 'node:fs';
import {strict as a} from 'node:assert';
import {readProblem,readRules,type Problem} from '../src/domain/problem.js';
import {prepare} from '../src/support/prepare.js';
import {balance} from '../src/numeric/balance.js';

export function example():Problem {
  return readProblem(JSON.parse(readFileSync(new URL('../../examples/transfer.json',import.meta.url),'utf8')));
}

export function kernel(p=example()) {
  const t=prepare(p);
  a.equal(t.state,'feasible');
  if (t.state!=='feasible') throw new Error('合成算例不可行');
  return t.kernel;
}

export function solved(p=example()) {
  const k=kernel(p);
  const b=balance(k,readRules({tolerance:1e-11}));
  a.equal(b.status,'converged');
  return {k,b};
}

export function close(x:number,y:number,tolerance=1e-8) {
  a.ok(Math.abs(x-y)<tolerance, String(x)+' 对比 '+String(y));
}

export function triple():Problem {
  const p=example();
  p.left.push({id:'c',group:'yard-west',mass:1});
  p.right.push({id:'z',group:'line-north',mass:1});
  p.arcs.push({id:'cz',from:'c',to:'z',base:1.7,feature:[.5,1]});
  return readProblem(p);
}

export function forced():Problem {
  const p=triple();
  p.arcs.push({id:'az',from:'a',to:'z',base:-4,feature:[2,1]});
  return readProblem(p);
}

// Three sources and three destinations with equal mass; the diagonal is
// cheap and the off-diagonal expensive, so the continuous entropy solution
// sits near the identity while rounding it can create an extra box.
export function grid(base:number[]):Problem {
  const ids=['a','b','c'];
  const dest=['x','y','z'];
  const p=example();
  return readProblem({name:'grid',left:ids.map(id=>({id,group:'yard',mass:1})),
    right:dest.map(id=>({id,group:'line',mass:1}),),
    features:[],coefficients:[],temperature:1,
    arcs:ids.flatMap((from,i)=>dest.map((to,j)=>({id:from+to,from,to,
      base:base[i*3+j],feature:[]})))});
}

// A balanced 3x3 case with one cheap arc per row/column and medium costs
// elsewhere.  The continuous solution is close to but not on the integers.
export function skewed():Problem {
  return grid([0,1.0,1.0, 1.0,0,1.0, 1.0,1.0,0]);
}

export function biased():Problem {
  return grid([0,2.7,1.5, 0.3,0,0, 1.7,0,0]);
}

// 2x2 with equal costs: every continuous flow is exactly one half, so
// independent rounding would place four boxes where only two fit.
export function half():Problem {
  const p=example();
  return readProblem({...p,name:'half',arcs:p.arcs.map(arc=>({...arc,base:0,feature:[0,0]}))});
}
