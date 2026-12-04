import { checkIntakeRows } from "../frame/import_receipts.js";
import { digest } from "../core/values.js";
import { targetReturns } from "../field/returns.js";
import type { Campaign } from "../frame/directory.js";
import type { Book } from "../store/book.js";
import { approvedMerges, isAbsorbed } from "../field/merges.js";
import type { Merge } from "../field/merges.js";

export interface Finding {
  campaign:string;
  subject:string;
  code:string;
}
function verifyFrame(campaign:Campaign):boolean {
  return !campaign.sealed || campaign.sealed.digest===digest({
    id:campaign.id,districts:campaign.districts,targets:campaign.targets});
}
function verifyMerge(merge:Merge):boolean {
  const decision=merge.decision;
  const proposal=digest({id:merge.id,campaign:merge.campaign,district:merge.district,
    members:merge.members,evidence:merge.evidence,note:merge.note,proposed:merge.proposed});
  if (merge.hash!==proposal) {
    return false;
  }
  if (!decision) {
    return merge.status==="pending" && merge.retained===undefined && merge.absorbed===undefined;
  }
  const {hash:decisionHash,...body}=decision;
  if (decisionHash!==digest(body) || decision.merge!==merge.id || decision.result!==(
    merge.status==="approved" ? "accept" : merge.status==="rejected" ? "send-back" : "")) {
    return false;
  }
  return merge.status==="approved" ? merge.retained===decision.retained : true;
}
export function verifyBook(state:Book):Finding[] {
  const output:Finding[]=[];
  const shifts=Object.values(state.roster.shifts);
  const assignments=Object.values(state.roster.assignments);
  const packets=Object.values(state.roster.packets);
  const returns=Object.values(state.records.entries);
  const decisions=Object.values(state.review.decisions);
  const closures=Object.values(state.publications.closures);
  function flag(ok:unknown,campaign:string,subject:string,code:string):void {
    if (!ok) {
      output.push({campaign,subject,code});
    }
  }
  const merges=Object.values(state.merges.items);
  for (const merge of merges) {
    flag(verifyMerge(merge),merge.campaign,merge.id,"MERGE_HASH");
    const campaign=state.directory.campaigns[merge.campaign];
    if (!campaign) {
      flag(false,merge.campaign,merge.id,"MERGE_SCOPE");
      continue;
    }
    flag(merge.members.every(id=>campaign.targets[id]?.district===merge.district &&
      campaign.districts[merge.district]!==undefined),merge.campaign,merge.id,"MERGE_DISTRICT");
    if (merge.status==="approved") {
      const absorbed=new Set(merge.absorbed ?? []);
      flag(merge.members.length===(merge.absorbed?.length ?? 0)+1 && merge.members.includes(merge.retained ?? ""),
        merge.campaign,merge.id,"MERGE_SCOPE");
      flag(merge.members.every(id=>merge.retained===id || absorbed.has(id)),
        merge.campaign,merge.id,"MERGE_SCOPE");
      flag(!Object.values(state.merges.items).some(other=>other.id!==merge.id && other.status==="approved" &&
        other.members.some(id=>merge.members.includes(id))),merge.campaign,merge.id,"MERGE_CONFLICT");
      for (const id of merge.absorbed ?? []) {
        flag(isAbsorbed(state.merges,merge.campaign,id),merge.campaign,merge.id,"MERGE_ABSORBED");
      }
      for (const task of (merge.released ?? [])) {
        flag(state.roster.assignments[task]?.released?.merge===merge.id,merge.campaign,merge.id,"MERGE_RELEASE");
      }
      if (merge.carried) {
        flag(state.roster.assignments[merge.carried]?.target===merge.retained &&
          state.roster.assignments[merge.carried]?.carried?.merge===merge.id,merge.campaign,merge.id,"MERGE_CARRY");
      }
    }
  }
  for (const campaign of Object.values(state.directory.campaigns)) {
    const id=campaign.id;
    flag(verifyFrame(campaign),id,id,"FRAME_HASH");
    for (const issue of checkIntakeRows(campaign,state.intakes)) {
      output.push({campaign:id,subject:issue.id,code:issue.problem});
    }
    for (const target of Object.values(campaign.targets)) {
      const absorbed=isAbsorbed(state.merges,id,target.id);
      const assigned=assignments.filter(x=>x.campaign===id && x.target===target.id &&
        !x.withdrawn && !x.released);
      const results=targetReturns(state.records,id,target.id);
      const current=results.filter(x=>x.status==="accepted" || x.status==="pending");
      // An absorbed number keeps its own return for provenance but must have no
      // open visit task and stays out of the counted coverage.
      flag((absorbed ? assigned.filter(x=>!x.completed).length===0 : assigned.length<=1),
        id,target.id,"ASSIGNMENT_OVERLAP");
      flag(current.length<=1,id,target.id,"RETURN_OVERLAP");
      flag(campaign.districts[target.district],id,target.id,"TARGET_DISTRICT");
      if (assigned[0]?.completed) {
        flag(current[0]?.status==="accepted" && current[0].assignment===assigned[0].id,id,target.id,"COMPLETE_WITHOUT_ACCEPT");
      }
    }
    for (const shift of shifts.filter(x=>x.campaign===id)) {
      const load=assignments.filter(x=>x.shift===shift.id && !x.withdrawn);
      flag(load.length<=shift.capacity,id,shift.id,"OVER_CAPACITY");
      flag(load.every(x=>x.worker===shift.worker && x.district===shift.district && x.campaign===id),id,shift.id,"SHIFT_SCOPE");
    }
  }
  for (const packet of packets) {
    const {digest:hash,...terms}=packet;
    flag(hash===digest(terms),packet.campaign,packet.id,"PACKET_HASH");
    flag(state.directory.campaigns[packet.campaign]?.sealed?.digest===packet.frame,
      packet.campaign,packet.id,"PACKET_FRAME");
    flag(state.forms.versions[packet.schema]?.campaign===packet.campaign,packet.campaign,packet.id,"PACKET_FORM");
    for (const row of packet.entries) {
      const task=state.roster.assignments[row.assignment];
      flag(task?.target===row.target && task.campaign===packet.campaign &&
        task.shift===packet.shift && task.worker===packet.worker,packet.campaign,packet.id,"PACKET_ASSIGNMENT");
    }
  }
  for (const row of returns) {
    const {hash,status,...terms}=row;
    flag(hash===digest(terms),row.campaign,row.id,"RETURN_HASH");
    const packet=state.roster.packets[row.packet];
    flag(packet?.entries.some(x=>x.target===row.target && x.assignment===row.assignment) &&
      packet.worker===row.agent,row.campaign,row.id,"RETURN_PACKET");
    if (status==="accepted" || status==="returned") {
      const votes=decisions.filter(x=>x.submission===row.id);
      flag(votes.length===1 && votes[0]?.submissionHash===hash &&
        votes[0].result===(status==="accepted" ? "accept" : "send-back"),row.campaign,row.id,"RETURN_REVIEW");
    }
    if (row.replaces) {
      const parent=state.records.entries[row.replaces];
      flag(parent?.target===row.target && parent.assignment===row.assignment &&
        parent.status==="returned",row.campaign,row.id,"RETURN_PREDECESSOR");
    }
  }
  for (const decision of decisions) {
    const {hash,...terms}=decision;
    flag(hash===digest(terms) && state.records.entries[decision.submission]?.hash===decision.submissionHash,
      decision.campaign,decision.id,"DECISION_LINK");
  }
  for (const closure of closures) {
    const {hash,...terms}=closure;
    flag(hash===digest(terms),closure.campaign,closure.id,"CLOSURE_HASH");
    flag((closure.merges ?? []).every(record=>{
      const merge=state.merges.items[record.id];
      return merge?.status==="approved" && merge.retained===record.retained &&
        merge.decision?.id===record.decision;
    }),closure.campaign,closure.id,"CLOSURE_MERGE");
    flag(closure.coverage.every(row=>{
      const merge=approvedMerges(state.merges,closure.campaign,closure.district)
        .find(item=>item.retained===row.target);
      return merge===undefined || merge.decision?.submission===undefined ||
        merge.decision.submission===row.submission;
    }),closure.campaign,closure.id,"CLOSURE_MERGE");
    flag(state.directory.campaigns[closure.campaign]?.sealed?.digest===closure.frame,
      closure.campaign,closure.id,"CLOSURE_FRAME");
    for (const item of closure.coverage) {
      flag(state.records.entries[item.submission]?.hash===item.returnHash &&
        state.review.decisions[item.decision]?.hash===item.reviewHash,closure.campaign,closure.id,"CLOSURE_LINK");
    }
  }
  for (const release of Object.values(state.publications.releases)) {
    const {hash,...terms}=release;
    flag(hash===digest(terms),release.campaign,release.id,"RELEASE_HASH");
    flag(release.districts.every(item=>state.publications.closures[item.closure]?.hash===item.digest),
      release.campaign,release.id,"RELEASE_LINK");
  }
  return output.sort((a,b)=>a.campaign.localeCompare(b.campaign) || a.subject.localeCompare(b.subject) || a.code.localeCompare(b.code));
}
