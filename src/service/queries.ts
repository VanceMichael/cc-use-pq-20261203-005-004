import { code, enumeration, inDistrict, need, number, permission, present, time } from "../core/values.js";
import type { Actor } from "../core/values.js";
import { districtTargets, getCampaign, kinds, targetAt } from "../frame/directory.js";
import { liveAssignment, shiftLoad } from "../field/roster.js";
import { returnAt, targetReturns } from "../field/returns.js";
import { decisionFor } from "../review/decisions.js";
import { effectiveForm, previewForm } from "../forms/schema.js";
import { closureFor, compareRelease, coverageFor, releaseAt } from "../release/publication.js";
import { isAbsorbed, mergeAt, mergeList, mergeForTarget, countedTargets } from "../field/merges.js";
import type { BookStore } from "../store/book.js";

export function districtStatus(store:BookStore, actor:Actor, campaignId:string, district:string) {
  permission(actor,"reviewer","coordinator","publisher");
  inDistrict(actor,district);
  const {state,sequence,now}=store.read();
  const campaign=getCampaign(state.directory,campaignId);
  const targets=districtTargets(campaign,district);
  const cover=coverageFor(campaign,district,state.records,state.review,state.merges);
  const counted=countedTargets(state.merges,campaign,district);
  const rows=targets.map(target=>{
    const merge=mergeForTarget(state.merges,campaign.id,target.id);
    const absorbed=isAbsorbed(state.merges,campaign.id,target.id);
    const task=liveAssignment(state.roster,campaign.id,target.id);
    const records=targetReturns(state.records,campaign.id,target.id);
    const recent=records.at(-1);
    const closed=cover.rows.find(row=>row.target===target.id);
    const status=closed ? "accepted" : absorbed ? "merged"
      : recent?.status==="pending" ? "review" : recent?.status==="returned" ? "revisit"
      : task ? "assigned" : "unassigned";
    return {id:target.id,kind:target.kind,sector:target.sector,status,shift:task?.shift,
      counted:counted.includes(target.id),merge:merge?.id,into:absorbed ? merge?.retained : undefined,
      review:recent?.status==="returned" ? decisionFor(state.review,recent)?.finding.reason : undefined};
  });
  const frozen=closureFor(state.publications,campaign.id,district);
  return {sequence,viewedAt:now,frame:campaign.sealed?.digest,covered:cover.rows.length,
    total:counted.length,known:targets.length,missing:cover.missing,seal:frozen?.hash,
    merges:mergeList(state.merges,campaign.id,district).filter(x=>x.status==="approved")
      .map(x=>({id:x.id,retained:x.retained,absorbed:x.absorbed})),items:rows};
}
export function taskQueue(store:BookStore,actor:Actor,campaignId:string) {
  permission(actor,"enumerator");
  const {state,sequence,now}=store.read();
  const campaign=getCampaign(state.directory,campaignId);
  const relevant=Object.values(state.roster.shifts).filter(x=>
    x.campaign===campaign.id && x.worker===actor.id && actor.districts.includes(x.district));
  const shifts=relevant.sort((a,b)=>a.start-b.start).map(shift=>{
    const tasks=shiftLoad(state.roster,shift.id).map(task=>{
      const target=targetAt(campaign,task.target);
      const prior=targetReturns(state.records,campaign.id,target.id).at(-1);
      return {id:task.id,target:target.id,kind:target.kind,locator:target.locator,
        completed:Boolean(task.completed),status:prior?.status,replaces:prior?.status==="returned" ? prior.id : undefined};
    });
    return {...shift,tasks};
  });
  return {sequence,now,shifts};
}
export function formView(store:BookStore,actor:Actor,campaignId:string,kindValue:unknown,atValue:unknown) {
  permission(actor,"coordinator","reviewer","enumerator");
  const {state,sequence}=store.read();
  const campaign=getCampaign(state.directory,campaignId);
  need(Object.keys(campaign.districts).some(x=>actor.districts.includes(x)),"DISTRICT","无该批次的调查权限",403);
  const kind=enumeration(kindValue,kinds,"对象类型");
  const form=effectiveForm(state.forms,campaign,time(atValue,"查询时刻"));
  return {sequence,...previewForm(form,kind)};
}
export function reviewQueue(store:BookStore,actor:Actor,campaignId:string,district:string,limit:number) {
  permission(actor,"reviewer");
  inDistrict(actor,district);
  const {state,sequence}=store.read();
  const campaign=getCampaign(state.directory,campaignId);
  present(campaign.districts[district],"调查区");
  number(limit,"查询数量",1,200);
  const list=Object.values(state.records.entries).filter(entry=>
    entry.campaign===campaign.id && entry.district===district && entry.status==="pending" && entry.agent!==actor.id)
    .sort((a,b)=>a.received.when-b.received.when || a.id.localeCompare(b.id));
  return {sequence,count:list.length,items:list.slice(0,limit)};
}
export function targetHistory(store:BookStore,actor:Actor,campaignId:string,targetId:string) {
  const {state,sequence}=store.read();
  const campaign=getCampaign(state.directory,campaignId);
  const target=targetAt(campaign,targetId);
  inDistrict(actor,target.district);
  const items=targetReturns(state.records,campaign.id,target.id);
  if (actor.role==="enumerator") {
    const owns=items.some(item=>item.agent===actor.id) || liveAssignment(state.roster,campaign.id,target.id)?.worker===actor.id;
    need(owns,"RETURN_SCOPE","不能查看其他登记员的记录",403);
    return {sequence,target,items:items.filter(x=>x.agent===actor.id)
      .map(entry=>({entry,decision:decisionFor(state.review,entry)}))};
  }
  permission(actor,"reviewer","coordinator");
  return {sequence,target,items:items.map(entry=>({entry,decision:decisionFor(state.review,entry)}))};
}
export function targetMerge(store:BookStore,actor:Actor,campaignId:string,targetId:string) {
  const {state,sequence}=store.read();
  const campaign=getCampaign(state.directory,campaignId);
  const target=targetAt(campaign,targetId);
  inDistrict(actor,target.district);
  permission(actor,"coordinator","reviewer","enumerator");
  const merge=mergeForTarget(state.merges,campaign.id,target.id);
  return {sequence,merge,retained:merge?.retained,absorbed:merge?.absorbed};
}
export function mergeView(store:BookStore,actor:Actor,campaignId:string,district:string) {
  const {state,sequence}=store.read();
  const campaign=getCampaign(state.directory,campaignId);
  permission(actor,"coordinator","reviewer","enumerator");
  inDistrict(actor,district);
  present(campaign.districts[district],"调查区");
  const items=mergeList(state.merges,campaign.id,district)
    .filter(item=>actor.role!=="enumerator" || item.proposed.who===actor.id ||
      item.released?.some(id=>state.roster.assignments[id]?.worker===actor.id));
  return {sequence,items};
}
export function mergeDetail(store:BookStore,actor:Actor,campaignId:string,id:string) {
  const {state,sequence}=store.read();
  const campaign=getCampaign(state.directory,campaignId);
  const merge=mergeAt(state.merges,campaign,id);
  permission(actor,"coordinator","reviewer","enumerator");
  inDistrict(actor,merge.district);
  if (actor.role==="enumerator") {
    const owns=merge.proposed.who===actor.id ||
      (merge.released ?? []).some(id=>state.roster.assignments[id]?.worker===actor.id) ||
      (merge.carried !== undefined && state.roster.assignments[merge.carried]?.worker===actor.id);
    need(owns,"MERGE_SCOPE","不能查看与本人无关的并案",403);
  }
  return {sequence,merge,members:merge.members.map(member=>{
    const target=targetAt(campaign,member);
    return {target,returns:targetReturns(state.records,campaign.id,member).map(entry=>
      ({entry,decision:decisionFor(state.review,entry)}))};
  })};
}
export function returnDetail(store:BookStore,actor:Actor,campaignId:string,id:string) {
  const {state,sequence}=store.read();
  const campaign=getCampaign(state.directory,campaignId);
  const entry=returnAt(state.records,campaign,id);
  inDistrict(actor,entry.district);
  permission(actor,"reviewer","coordinator","enumerator");
  if (actor.role==="enumerator") {
    need(actor.id===entry.agent,"RETURN_SCOPE","只能查看自己的回执",403);
  }
  return {sequence,entry,decision:decisionFor(state.review,entry)};
}
export function releaseView(store:BookStore,actor:Actor,campaignId:string,id:string,verify:boolean) {
  const {state,sequence}=store.read();
  const campaign=getCampaign(state.directory,campaignId);
  const result=releaseAt(state.publications,campaign,id,actor);
  return {sequence,result:verify ? compareRelease(state.publications,result) : result};
}
export function eventView(store:BookStore,actor:Actor,campaignId:string,district:string,after:number,limit:number) {
  permission(actor,"reviewer","coordinator","publisher");
  const {state,sequence}=store.read();
  const campaign=getCampaign(state.directory,campaignId);
  if (district) {
    present(campaign.districts[code(district)],"调查区");
    inDistrict(actor,district);
  } else {
    for (const id of Object.keys(campaign.districts)) {
      inDistrict(actor,id);
    }
  }
  const events=store.history(campaign.id,district,after,limit);
  return {sequence,items:events,next:events.at(-1)?.sequence ?? after};
}
