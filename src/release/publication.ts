import { boundedSum, code, digest, inDistrict, need, object, permission, present, string } from "../core/values.js";
import type { Actor, Mark } from "../core/values.js";
import { districtTargets, frameReady, kinds, sectors } from "../frame/directory.js";
import type { Campaign, Kind, Sector, Target } from "../frame/directory.js";
import { targetReturns } from "../field/returns.js";
import type { Outcome, Returns } from "../field/returns.js";
import { approved } from "../review/decisions.js";
import type { Review } from "../review/decisions.js";
import type { Answers } from "../forms/schema.js";
import { approvedMerges, countedTargets } from "../field/merges.js";
import type { Merge } from "../field/merges.js";
import type { Merges } from "../field/merges.js";

export interface Coverage {
  target: string;
  kind: Kind;
  sector: Sector;
  outcome: Outcome;
  submission: string;
  decision: string;
  returnHash: string;
  reviewHash: string;
  schema: string;
  answers: Answers;
}
export interface GroupTotal {
  count: number;
  collected: number;
  absent: number;
  refused: number;
  outsideScope: number;
  sums: Answers;
  observed: Answers;
}
export interface ClosureMerge {
  id: string;
  retained: string;
  absorbed: string[];
  decision: string;
  submission?: string;
  released: string[];
  carried?: string;
}
export interface Closure {
  id: string;
  campaign: string;
  district: string;
  frame: string;
  stamp: Mark;
  /** Counted objects: the retained number of each approved merge, plus untouched numbers. */
  coverage: Coverage[];
  /** Approved merges folded into this district seal, in decision order. */
  merges: ClosureMerge[];
  /** What the merges reduced: counted groups and absorbed numbers. */
  merged: { groups: number; absorbed: number };
  incidents: {id:string;target:string;sig:string;stamp?:Mark}[];
  totals: GroupTotal;
  hash: string;
}
export interface Release {
  id: string;
  campaign: string;
  label: string;
  frame: string;
  stamp: Mark;
  districts: { district: string; closure: string; digest: string; totals: GroupTotal }[];
  totals: GroupTotal;
  byKind: Record<Kind, GroupTotal>;
  bySector: Record<Sector, GroupTotal>;
  /** Effect of this release's merges: counted groups and absorbed numbers. */
  merged: { groups: number; absorbed: number };
  merges: (ClosureMerge & { district: string })[];
  hash: string;
}
export interface Publications {
  closures: Record<string, Closure>;
  releases: Record<string, Release>;
}

function resultFor(
  target: Target, campaign: Campaign, records: Returns, review: Review, merges: Merges,
): Coverage | undefined {
  const merge = approvedMerges(merges, campaign.id, target.district)
    .find(item => item.retained === target.id);
  const submission = merge?.decision?.submission;
  const results = targetReturns(records, campaign.id, target.id).filter(item => item.status === "accepted");
  need(results.length <= 1, "COVERAGE_CONFLICT", "对象存在多条有效登记：" + target.id);
  let result: ReturnLike | undefined;
  if (submission) {
    result = present(records.entries[submission], "并案保留回执");
    need(result.status === "accepted", "COVERAGE_MERGE", "并案保留登记尚未核准");
    need(result.target === target.id || merge?.members.includes(result.target),
      "COVERAGE_MERGE", "并案保留登记不在本并案内");
  } else {
    need(results.length <= 1, "COVERAGE_CONFLICT", "对象存在多条有效登记：" + target.id);
    result = results[0];
  }
  if (!result) {
    return undefined;
  }
  const decision = approved(review, result);
  return {target:target.id,kind:target.kind,sector:target.sector,outcome:result.outcome,
    submission:result.id,decision:decision.id,returnHash:result.hash,reviewHash:decision.hash,
    schema:result.schema,
    // A merge decision may set the retained values; absorbed answers are never summed in.
    answers:{...(merge?.decision?.answers ?? result.answers)}};
}
type ReturnLike = ReturnType<typeof targetReturns>[number];
export function coverageFor(
  campaign: Campaign, district: string, records: Returns, reviews: Review, merges: Merges,
) {
  const rows: Coverage[] = [];
  const missing: string[] = [];
  for (const id of countedTargets(merges,campaign,district)) {
    const target = present(campaign.targets[id],"调查对象");
    const result = resultFor(target,campaign,records,reviews,merges);
    if (result) {
      rows.push(result);
    } else {
      missing.push(target.id);
    }
  }
  return {rows,missing};
}
export function totals(rows: Coverage[]): GroupTotal {
  const sums: Answers = {};
  const observed: Answers = {};
  for (const row of rows) {
    for (const metric of ["areaSqm","headCount","workers"] as const) {
      const value = row.answers[metric];
      if (value !== undefined) {
        sums[metric] = boundedSum([sums[metric] ?? 0,value]);
        observed[metric] = (observed[metric] ?? 0) + 1;
      }
    }
  }
  return {
    count:rows.length,
    collected:rows.filter(row=>row.outcome==="collected").length,
    absent:rows.filter(row=>row.outcome==="absent").length,
    refused:rows.filter(row=>row.outcome==="refused").length,
    outsideScope:rows.filter(row=>row.outcome==="outside-scope").length,
    sums,observed,
  };
}
export function closureFor(publications: Publications,campaign: string,district: string): Closure | undefined {
  return Object.values(publications.closures).find(x=>x.campaign===campaign && x.district===district);
}
export function mergeEvidence(merges: Merges,campaign: string,district: string): ClosureMerge[] {
  return approvedMerges(merges,campaign,district).map((merge: Merge) => ({
    id:merge.id,retained:present(merge.retained,"并案保留对象"),absorbed:[...(merge.absorbed ?? [])],
    decision:present(merge.decision,"并案复核决定").id,submission:merge.decision?.submission,
    released:[...(merge.released ?? [])],carried:merge.carried,
  }));
}
export function ensureWritable(publications: Publications,campaign: Campaign,district: string): void {
  need(!closureFor(publications,campaign.id,district),"DISTRICT_CLOSED","该区域已封存");
}
export function closeDistrict(
  publications: Publications,campaign: Campaign,records: Returns,reviews: Review,merges: Merges,
  raw:unknown,actor:Actor,stamp:Mark,incidents:Closure["incidents"],
): Closure {
  permission(actor,"coordinator");
  const input=object(raw,"分区封存");
  const id=code(input.id,"封存凭据编号");
  const district=code(input.district,"区域");
  inDistrict(actor,district);
  ensureWritable(publications,campaign,district);
  need(!publications.closures[id],"CLOSURE_EXISTS","封存编号已使用");
  need(stamp.when>=campaign.closes,"CLOSE_EARLY","须等现场登记期结束后封存");
  const frame=frameReady(campaign);
  const pending=Object.values(merges.items).filter(item=>item.campaign===campaign.id &&
    item.district===district && item.status==="pending");
  need(!pending.length,"MERGE_PENDING","仍有待审核并案："+pending.slice(0,12).map(x=>x.id).join("、"));
  const current=coverageFor(campaign,district,records,reviews,merges);
  need(!current.missing.length,"COVERAGE_OPEN","仍有未核准对象："+current.missing.slice(0,12).join("、"));
  const recordsOfMerges=mergeEvidence(merges,campaign.id,district);
  const terms={id,campaign:campaign.id,district,frame,stamp,
    coverage:current.rows,merges:recordsOfMerges,
    merged:{groups:recordsOfMerges.length,
      absorbed:recordsOfMerges.reduce((count,merge)=>count+merge.absorbed.length,0)},
    incidents,totals:totals(current.rows)};
  const closure={...terms,hash:digest(terms)};
  publications.closures[id]=closure;
  return closure;
}

function closures(publications: Publications,campaign: Campaign,actor:Actor,merges: Merges): Closure[] {
  const frame=frameReady(campaign);
  return Object.keys(campaign.districts).sort().map(district=>{
    inDistrict(actor,district);
    const item=present(closureFor(publications,campaign.id,district),"区域封存："+district);
    const {hash,...terms}=item;
    need(frame===item.frame && digest(terms)===hash,"CLOSURE_HASH","封存凭据与当前名录不匹配");
    const counted=countedTargets(merges,campaign,district);
    const covered=item.coverage.map(row=>row.target);
    need(covered.every(id=>campaign.targets[id]!==undefined),"CLOSURE_SCOPE","区域封存对象不在名录中");
    need(covered.filter((id,index)=>covered.indexOf(id)!==index).length===0,"CLOSURE_SCOPE","区域封存对象重复");
    need(counted.join(",")===covered.join(","),"CLOSURE_SCOPE","区域封存对象与名录不匹配");
    const recorded=item.merges ?? [];
    need(recorded.every(record=>approvedMerges(merges,campaign.id,district)
      .some(merge=>merge.id===record.id)),"CLOSURE_MERGE","封存并案证据已变化");
    return item;
  });
}
export function publish(
  publications:Publications,campaign:Campaign,records:Returns,merges:Merges,raw:unknown,actor:Actor,stamp:Mark,
): Release {
  permission(actor,"publisher");
  const input=object(raw,"发布");
  const id=code(input.id,"发布编号");
  need(!publications.releases[id],"RELEASE_EXISTS","发布编号已使用");
  need(!Object.values(publications.releases).some(x=>x.campaign===campaign.id),"CAMPAIGN_PUBLISHED","批次已发布");
  const accepted=closures(publications,campaign,actor,merges);
  const all=accepted.flatMap(item=>item.coverage);
  const groups=accepted.flatMap(item=>item.merges ?? []);
  const terms={
    id,campaign:campaign.id,frame:frameReady(campaign),label:string(input.label,"发布名称"),stamp,
    districts:accepted.map(item=>({district:item.district,closure:item.id,digest:item.hash,totals:item.totals})),
    totals:totals(all),
    merged:{groups:groups.length,
      absorbed:groups.reduce((count,merge)=>count+merge.absorbed.length,0)},
    merges:accepted.flatMap(item=>(item.merges ?? []).map(merge=>({district:item.district,...merge}))),
    byKind:Object.fromEntries(kinds.map(kind=>[kind,totals(all.filter(row=>row.kind===kind))])) as Release["byKind"],
    bySector:Object.fromEntries(sectors.map(sector=>[sector,totals(all.filter(row=>row.sector===sector))])) as Release["bySector"],
  };
  const release={...terms,hash:digest(terms)};
  publications.releases[id]=release;
  return release;
}
export function releaseAt(publications:Publications,campaign:Campaign,raw:unknown,actor:Actor):Release {
  permission(actor,"publisher","coordinator","reviewer");
  const release=present(publications.releases[code(raw)],"发布件");
  need(release.campaign===campaign.id,"RELEASE_SCOPE","发布件不属于此批次");
  for (const item of release.districts) {
    inDistrict(actor,item.district);
  }
  return release;
}
export function compareRelease(publications:Publications,release:Release) {
  const {hash,...terms}=release;
  const corrupt=release.districts.filter(row=>{
    const closure=publications.closures[row.closure];
    if (!closure) {
      return true;
    }
    const {hash:seal,...material}=closure;
    return seal!==row.digest || digest(material)!==seal;
  }).map(x=>x.district);
  const verified=digest(terms)===hash && !corrupt.length;
  return {id:release.id,verified,corrupt,hash};
}
