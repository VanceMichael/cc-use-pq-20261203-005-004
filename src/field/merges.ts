import { code, digest, enumeration, inDistrict, list, need, object, permission, present, sha, string, unique } from "../core/values.js";
import type { Actor, Mark } from "../core/values.js";
import { districtTargets, frameReady, targetAt } from "../frame/directory.js";
import type { Campaign } from "../frame/directory.js";
import type { Answers, Forms } from "../forms/schema.js";
import { formAt, validateAnswers } from "../forms/schema.js";
import { approved } from "../review/decisions.js";
import type { Review } from "../review/decisions.js";
import { liveAssignment, shiftLoad } from "./roster.js";
import type { Assignment, Roster } from "./roster.js";
import { returnAt, targetReturns } from "./returns.js";
import type { FieldReturn, Returns } from "./returns.js";

export type MergeStatus = "pending" | "approved" | "rejected";
export interface MergeDecision {
  id: string;
  merge: string;
  campaign: string;
  district: string;
  result: "accept" | "send-back";
  retained: string;
  submission?: string;
  /** Reviewer-set retained values; when absent the retained registration keeps its own values. */
  answers?: Answers;
  reason: string;
  evidence: string[];
  stamp: Mark;
  hash: string;
}
export interface Merge {
  id: string;
  campaign: string;
  district: string;
  members: string[];
  evidence: string[];
  note: string;
  proposed: Mark;
  status: MergeStatus;
  hash: string;
  retained?: string;
  absorbed?: string[];
  decision?: MergeDecision;
  /** Duplicate visit assignments released by the approved merge. */
  released?: string[];
  /** Assignment created for the retained number when no effective one survived. */
  carried?: string;
  /** Numbers that still need a visit after the merge (at most the retained number). */
  needsVisit?: string[];
}
export interface Merges {
  items: Record<string, Merge>;
}

function memberIds(raw: Record<string, unknown>): string[] {
  const value = raw.members ?? raw.targets ?? raw.numbers ?? raw.ids;
  return list(value, "并案对象", item => {
    if (typeof item === "string") {
      return code(item, "对象号码");
    }
    const row = object(item, "并案对象");
    return code(row.id ?? row.target, "对象号码");
  }, 2, 20);
}
function evidenceOf(raw: Record<string, unknown>, label: string): string[] {
  const value = raw.evidence ?? raw.proofs ?? raw.proof;
  if (value === undefined) {
    return [];
  }
  if (typeof value === "string") {
    return [sha(value, label)];
  }
  const result = list(value, label, item => {
    if (typeof item === "string") {
      return sha(item, label);
    }
    const row = object(item, label);
    return sha(row.hash ?? row.digest, label);
  }, 0, 12);
  unique(result, label);
  return result;
}
function proposalHash(merge: Pick<Merge, "id" | "campaign" | "district" | "members" | "evidence" | "note" | "proposed">): string {
  return digest({id: merge.id, campaign: merge.campaign, district: merge.district,
    members: merge.members, evidence: merge.evidence, note: merge.note, proposed: merge.proposed});
}
function chosenScope(raw: Record<string, unknown>, book: Merges): string {
  const explicit = raw.merge ?? raw.case ?? raw.caseId;
  if (explicit !== undefined) {
    return code(explicit, "并案编号");
  }
  // `id` alone is ambiguous: it may be the case number or the decision number.
  const candidates = [raw.id, raw.target].filter(value => value !== undefined)
    .map(value => code(value, "并案编号"))
    .filter(value => book.items[value] !== undefined);
  need(candidates.length === 1, "INPUT", "须明确并案编号", 400);
  return candidates[0]!;
}
function decisionIdOf(raw: Record<string, unknown>, caseId: string, book: Merges): string {
  const explicit = raw.decision ?? raw.decisionId;
  if (explicit !== undefined) {
    return code(explicit, "复核决定号");
  }
  if (raw.id !== undefined && String(raw.id) !== caseId) {
    return code(raw.id, "复核决定号");
  }
  const base = caseId + "-d";
  let candidate = base;
  let suffix = 0;
  while (Object.values(book.items).some(item => item.decision?.id === candidate)) {
    suffix++;
    candidate = (caseId.slice(0, 48) + "-d" + suffix).slice(0, 56);
  }
  return candidate;
}

export function openMerge(book: Merges, campaign: Campaign, raw: unknown, actor: Actor, stamp: Mark): Merge {
  permission(actor, "coordinator");
  const data = object(raw, "并案发起");
  const id = code(data.id ?? data.merge ?? data.case ?? data.caseId, "并案编号");
  need(!book.items[id], "MERGE_EXISTS", "并案编号已经使用");
  frameReady(campaign);
  const members = memberIds(data);
  unique(members, "并案对象");
  const evidence = evidenceOf(data, "现场证据");
  need(evidence.length > 0, "MERGE_EVIDENCE", "发起并案须附现场证据摘要", 400);
  const note = string(data.note ?? data.reason ?? data.description, "并案说明", 800);
  const rows = members.map(member => targetAt(campaign, member));
  const districts = new Set(rows.map(row => row.district));
  need(districts.size === 1, "MERGE_DISTRICT", "并案对象须在同一调查区", 400);
  const district = rows[0]!.district;
  if (data.district !== undefined) {
    need(code(data.district, "调查区") === district, "MERGE_DISTRICT", "并案对象与所填区域不一致", 400);
  }
  inDistrict(actor, district);
  for (const member of members) {
    need(!Object.values(book.items).some(item => item.campaign === campaign.id &&
      item.status === "approved" && item.members.includes(member)),
      "MERGE_CONFLICT", "对象已归属另一宗已核准并案：" + member);
  }
  const terms = {id, campaign: campaign.id, district, members, evidence, note, proposed: stamp};
  const merge: Merge = {...terms, status: "pending", hash: proposalHash(terms)};
  book.items[id] = merge;
  return merge;
}

export function decideMerge(
  book: Merges, records: Returns, review: Review, roster: Roster, forms: Forms, campaign: Campaign,
  raw: unknown, actor: Actor, stamp: Mark,
): Merge {
  permission(actor, "reviewer");
  const data = object(raw, "并案复核");
  const caseId = chosenScope(data, book);
  const merge = present(book.items[caseId], "并案");
  need(merge.campaign === campaign.id, "MERGE_SCOPE", "该并案不属于此批次");
  inDistrict(actor, merge.district);
  need(merge.status === "pending", "MERGE_STATE", "只可复核待审核的并案");
  need(data.hash !== undefined, "MERGE_HASH", "缺少并案摘要", 400);
  need(sha(data.hash, "并案摘要") === merge.hash, "MERGE_HASH", "收到的并案摘要已过时");
  const id = decisionIdOf(data, caseId, book);
  need(!Object.values(book.items).some(item => item.decision?.id === id),
    "MERGE_DECISION_EXISTS", "并案复核决定号已被使用");
  const result = enumeration(data.result, ["accept", "send-back"] as const, "复核决定");
  const reason = string(data.reason, "复核说明");
  const evidence = evidenceOf(data, "复核证据");
  const retainedInput = data.retained === undefined ? undefined
    : code(data.retained, "保留对象号码");
  const submissionInput = data.submission === undefined ? undefined
    : code(data.submission, "保留回执编号");
  const overrides = data.answers === undefined ? undefined : object(data.answers, "保留指标值") as Answers;
  if (retainedInput !== undefined) {
    need(merge.members.includes(retainedInput), "MERGE_SCOPE", "保留对象不属于本并案", 400);
  }

  if (result === "send-back") {
    const terms = {id, merge: merge.id, campaign: campaign.id, district: merge.district,
      result, retained: retainedInput ?? merge.members[0]!, reason, evidence, stamp};
    merge.decision = {...terms, hash: digest(terms)};
    merge.status = "rejected";
    return merge;
  }

  for (const member of merge.members) {
    const conflict = Object.values(book.items).find(item => item.id !== merge.id &&
      item.status === "approved" && item.members.includes(member));
    need(!conflict, "MERGE_CONFLICT", "对象已归属另一宗并案：" + member);
  }

  const accepted = merge.members.flatMap(member =>
    acceptedFor(records, review, campaign.id, member).map(row => ({member, row})));
  let submission: FieldReturn | undefined;
  if (submissionInput) {
    submission = returnAt(records, campaign, submissionInput);
    need(merge.members.includes(submission.target), "MERGE_SCOPE", "保留回执不属于本并案对象", 400);
    need(submission.status === "accepted", "MERGE_SUBMISSION", "保留回执尚未核准");
    approved(review, submission);
  }
  const retained = retainedInput ?? submission?.target ??
    (accepted.length === 1 ? accepted[0]!.member : merge.members[0]!);
  need(merge.members.includes(retained), "MERGE_SCOPE", "保留对象不属于本并案", 400);
  if (submission) {
    need(submission.target === retained || accepted.some(item => item.row === submission),
      "MERGE_SCOPE", "保留回执须属于本并案对象", 400);
  }
  if (accepted.length > 1 && !submission) {
    need(false, "MERGE_CHOICE", "两个对象都有已核准登记，须明确保留的登记和值");
  }
  if (!submission) {
    submission = accepted.find(item => item.member === retained)?.row;
  }
  let answers: Answers | undefined;
  if (overrides) {
    need(submission !== undefined, "MERGE_SUBMISSION", "调整保留值须指定已核准登记", 400);
    answers = validateAnswers(formAt(forms, campaign, submission.schema),
      targetAt(campaign, retained).kind, overrides);
  }

  const absorbed = merge.members.filter(member => member !== retained);
  const changes = reconcileAssignments(roster, campaign, merge, retained, absorbed, submission, stamp);
  const terms = {id, merge: merge.id, campaign: campaign.id, district: merge.district,
    result, retained, submission: submission?.id, answers, reason, evidence, stamp};
  // An approval may name a registration from the absorbed number, but the
  // counted target is always the retained number.
  merge.decision = {...terms, hash: digest(terms)};
  merge.status = "approved";
  merge.retained = retained;
  merge.absorbed = absorbed;
  merge.released = changes.released;
  merge.carried = changes.carried;
  merge.needsVisit = submission ? [] : [retained];
  return merge;
}

function acceptedFor(records: Returns, review: Review, campaign: string, member: string): FieldReturn[] {
  return targetReturns(records, campaign, member).filter(row =>
    row.status === "accepted" && approved(review, row).result === "accept");
}
function uniqueAssignmentId(roster: Roster, base: string): string {
  let candidate = base.slice(0, 56);
  let suffix = 0;
  while (roster.assignments[candidate]) {
    suffix++;
    candidate = (base.slice(0, 50) + "-" + suffix).slice(0, 56);
  }
  return candidate;
}
interface AssignmentChange {released: string[]; carried?: string}
function reconcileAssignments(
  roster: Roster, campaign: Campaign, merge: Merge, retained: string, absorbed: string[],
  submission: FieldReturn | undefined, stamp: Mark,
): AssignmentChange {
  const survivor = liveAssignment(roster, campaign.id, retained);
  // Work already captured for the retained number is never released.
  const open = (item: Assignment) => isLive(item) &&
    !(item.target === retained && submission !== undefined &&
      submission.assignment === item.id);
  const duplicates = absorbed.flatMap(target => Object.values(roster.assignments).filter(item =>
    item.campaign === campaign.id && item.target === target && open(item)))
    .sort((a, b) => a.assigned.when - b.assigned.when || a.id.localeCompare(b.id));
  const released = duplicates.map(item => item.id);
  if (survivor || submittedTask(roster, retained, submission)) {
    for (const duplicate of duplicates) {
      releaseAssignment(duplicate, merge, stamp);
    }
    return {released};
  }
  const [source] = duplicates;
  if (!source) {
    return {released};
  }
  for (const duplicate of duplicates) {
    releaseAssignment(duplicate, merge, stamp);
  }
  const shift = present(roster.shifts[source.shift], "原派工班次");
  if (stamp.when >= shift.end) {
    // The source shift is over; leave the retained number unassigned so a
    // coordinator can route a fresh visit in a future shift.
    return {released};
  }
  if (shiftLoad(roster, shift.id).length >= shift.capacity) {
    // Full shift: release the duplicates but keep the retained number open for
    // reassignment instead of silently dropping its visit.
    return {released};
  }
  const carried = uniqueAssignmentId(roster, merge.id + "-" + source.id);
  const assignment: Assignment = {
    id: carried, campaign: campaign.id, district: shift.district, target: retained,
    worker: source.worker, shift: source.shift, assigned: stamp,
    carried: {from: source.id, merge: merge.id},
  };
  roster.assignments[carried] = assignment;
  return {released, carried};
}
function submittedTask(roster: Roster, retained: string, submission?: FieldReturn): boolean {
  return submission !== undefined && Object.values(roster.assignments).some(item =>
    item.id === submission.assignment && item.target === retained && !item.withdrawn && !item.released);
}
function isLive(assignment: Assignment): boolean {
  return !assignment.withdrawn && !assignment.released && !assignment.completed;
}
function releaseAssignment(assignment: Assignment, merge: Merge, stamp: Mark): void {
  assignment.released = {reason: "并案释放重复派工", mark: stamp, merge: merge.id};
}

export function approvedMerge(book: Merges, campaign: string, target: string): Merge | undefined {
  return Object.values(book.items).find(item => item.campaign === campaign &&
    item.status === "approved" && (item.retained === target || item.absorbed?.includes(target)));
}
export function pendingMerge(book: Merges, campaign: string, target: string): Merge | undefined {
  return Object.values(book.items).find(item => item.campaign === campaign &&
    item.status === "pending" && item.members.includes(target));
}
export function isAbsorbed(book: Merges, campaign: string, target: string): boolean {
  return Boolean(approvedMerge(book, campaign, target)?.absorbed?.includes(target));
}

export function mergeForTarget(book: Merges, campaign: string, target: string): Merge | undefined {
  return approvedMerge(book, campaign, target) ?? pendingMerge(book, campaign, target);
}
export function countedTargets(book: Merges, campaign: Campaign, district: string): string[] {
  return districtTargets(campaign, district)
    .filter(target => !isAbsorbed(book, campaign.id, target.id))
    .map(target => target.id);
}
export function approvedMerges(book: Merges, campaign: string, district: string): Merge[] {
  return Object.values(book.items).filter(item => item.campaign === campaign &&
    item.district === district && item.status === "approved")
    .sort((a, b) => (a.decision?.stamp.when ?? 0) - (b.decision?.stamp.when ?? 0) || a.id.localeCompare(b.id));
}
export function mergeList(book: Merges, campaign: string, district: string): Merge[] {
  return Object.values(book.items).filter(item => item.campaign === campaign && item.district === district)
    .sort((a, b) => a.proposed.when - b.proposed.when || a.id.localeCompare(b.id));
}
export function mergeAt(book: Merges, campaign: Campaign, id: unknown): Merge {
  const found = present(book.items[code(id, "并案编号")], "并案");
  need(found.campaign === campaign.id, "MERGE_SCOPE", "该并案不属于此批次");
  return found;
}
