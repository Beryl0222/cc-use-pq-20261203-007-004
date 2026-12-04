
import {readProblem,readRules,type Problem,type SolveRules} from '../domain/problem.js';
import {distinct,id,integer,list,need,record} from '../domain/validate.js';
import {distribution} from '../analysis/metrics.js';
import {balance,type Balance} from '../numeric/balance.js';
import {prepare,type Kernel} from '../support/prepare.js';
import type {Stop} from '../support/active.js';
import {digest,hashField} from './canonical.js';

// Sparse record of boxes already loaded onto a specific connection.  It
// travels with the estimate so later allocations keep it fixed.
export interface ConfirmedEntry { arc: string; count: number; }

export function confirmedList(problem:Problem,raw:unknown):ConfirmedEntry[] {
  if (raw===undefined) return [];
  const body=record(raw,['entries','digest'],[],'已确认装车');
  const {digest:stamp,...rest}=body;
  need(digest(rest)===hashField(stamp,'已确认装车'),'已确认装车摘要错误');
  const known=new Set(problem.arcs.map(arc=>arc.id));
  return distinct(list(body.entries,0,30000,'已确认装车',value=>{
    const row=record(value,['arc','count'],[],'已确认装车');
    const arc=id(row.arc,'确认连接');
    need(known.has(arc),'确认连接未登记');
    return {arc,count:integer(row.count,0,1e6,'已装车箱数')};
  }),row=>row.arc,'已确认装车');
}

export function confirmedCounts(problem:Problem,entries:ConfirmedEntry[]):Map<number,number> {
  const index=new Map(problem.arcs.map((arc,i)=>[arc.id,i]));
  return new Map(entries.map(row=>[index.get(row.arc)!,row.count]));
}

export function confirmedDocument(problem:Problem,entries:ConfirmedEntry[]):unknown {
  // Canonical order by connection id so the stored list is stable.
  const sorted=[...entries].sort((a,b)=>a.arc<b.arc?-1:a.arc>b.arc?1:0);
  const body={entries:sorted};
  return {...body,digest:digest(body)};
}

export type Run = {state:'feasible';kernel:Kernel;output:Balance;report:ReturnType<typeof distribution>} |
  {state:'infeasible';inputHash:string;stop:Stop};

export function solve(problem:Problem,rules:SolveRules,checkpoint?:unknown):Run {
  const setup=prepare(problem);
  if (setup.state==='infeasible') {
    need(checkpoint===undefined,'不可行问题不能续算');
    return setup;
  }
  const {kernel}=setup;
  const output=balance(kernel,rules,checkpoint);
  const report=distribution(kernel,output);
  return {state:'feasible',kernel,output,report};
}

function output(result: Run) {
  if (result.state === 'infeasible') return result;
  return {state:result.state,report:result.report,checkpoint:result.output.checkpoint};
}

export function seal(problem:Problem,rules:SolveRules,checkpoint?:unknown,confirmed?:unknown) {
  const result=solve(problem,rules,checkpoint);
  const entries=confirmed===undefined?[]:confirmedList(problem,confirmed);
  const annotated=result.state==='feasible'&&confirmed!==undefined
    ? {...output(result),report:distribution(result.kernel,result.output,confirmedCounts(problem,entries))}
    : output(result);
  // The `confirmed` field is only present when the caller supplied it, so
  // artifacts made before confirmations existed still replay byte for byte.
  const base={schema:1 as const,problem,rules,previous:checkpoint??null,result:annotated};
  const body=confirmed===undefined
    ? base
    : {...base,confirmed:confirmedDocument(problem,entries)};
  return {...body,digest:digest(body)};
}

export function replay(raw:unknown) {
  const data=record(raw,['schema','problem','rules','previous','result','digest'],['confirmed'],'留存制品');
  const {digest:stamp,...body}=data;
  need(data.schema===1 && digest(body)===hashField(stamp,'制品'),'制品摘要错误');
  const p=readProblem(data.problem);
  const s=readRules(data.rules);
  const checked=seal(p,s,data.previous??undefined,data.confirmed);
  const fields=(['problem','rules','previous','confirmed','result'] as const)
    .filter(k=>digest(data[k]??null)!==digest((checked as Record<string,unknown>)[k]??null));
  return {
    equal: fields.length===0 && checked.digest===stamp,
    changes:fields,
    expected:checked.digest,
    actual:stamp,
    state:checked.result.state,
  };
}

export function estimateOf(raw:unknown) {
  const r=replay(raw);
  need(r.equal&&r.state==='feasible','需要通过重算的可行估计');
  const d=raw as {problem:unknown;rules:unknown;previous:unknown;confirmed:unknown};
  const problem=readProblem(d.problem);
  const rules=readRules(d.rules);
  const checked=seal(problem,rules,d.previous??undefined,d.confirmed);
  const result=checked.result;
  if (result.state!=='feasible') throw new Error('重算结果不可行');
  const run=solve(problem,rules,d.previous??undefined);
  if (run.state!=='feasible') throw new Error('重算结果不可行');
  return {
    problem,rules,digest:checked.digest,
    kernel:run.kernel,output:run.output,
    // The sealed report is the one the caller verified, so confirmations are
    // already annotated on it; the live solve is only for kernel quantities.
    report:result.report as ReturnType<typeof distribution>,
    confirmed:confirmedList(problem,d.confirmed),
  };
}

export function fromArtifact(raw:unknown): {
  problem:Problem;
  report:ReturnType<typeof distribution>;
  confirmed:ConfirmedEntry[];
} {
  const r=replay(raw);
  need(r.equal&&r.state==='feasible','需要通过重算的可行制品');
  const d=raw as {problem:unknown;confirmed:unknown;result:{report:ReturnType<typeof distribution>}};
  const problem=readProblem(d.problem);
  return {problem,report:d.result.report,confirmed:confirmedList(problem,d.confirmed)};
}
