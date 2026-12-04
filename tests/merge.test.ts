import test from "node:test";
import { strict as assert } from "node:assert";
import { digest } from "../src/core/values.js";
import { actors,campaign,collected,demoCampaign,end,firstForm,origin,north,south } from "../src/operations/example.js";
import { mergeDetail, mergeView, districtStatus, targetMerge } from "../src/service/queries.js";
import { coverageFor } from "../src/release/publication.js";
import { incidentView } from "../src/field/incidents.js";
import { targetHistory } from "../src/service/queries.js";
import { verifyBook } from "../src/operations/verify.js";
import { scenario } from "./setup.js";
import type { Merge } from "../src/field/merges.js";

const {desk,northField,reviewer,publisher}=actors;

// The same operator arrives twice: once by courtyard gate ("house"), once by
// trading site ("stall"), through two different source lists in one district.
const northFrame=[
  {id:"house",district:north,kind:"household",sector:"crop",locator:"北区院门虚拟路点"},
  {id:"unit",district:north,kind:"enterprise",sector:"livestock",locator:"北区虚拟路点二"},
  {id:"stall",district:north,kind:"enterprise",sector:"livestock",locator:"北区场地虚拟路点"},
];
const southFrame=[{id:"village",district:south,kind:"committee",sector:"support",locator:"南区虚拟路点一"}];

function sources(collect=true) {
  const s=scenario();
  s.act("campaign.open",desk,demoCampaign);
  s.act("frame.import",desk,{id:"i-gate",label:"按院门的清查清单",fromHash:digest("gate list"),
    district:north,rows:[northFrame[0]!]});
  s.act("frame.import",desk,{id:"i-site",label:"按场地的清查清单",fromHash:digest("site list"),
    district:north,rows:[northFrame[1]!,northFrame[2]!]});
  s.act("frame.import",desk,{id:"i-south",label:"南区清单",fromHash:digest("south list"),
    district:south,rows:southFrame});
  s.act("frame.seal",desk,{});
  s.act("form.publish",desk,firstForm);
  s.act("shift.create",desk,{id:"shift-n",district:north,worker:northField.id,start:origin,end,capacity:3});
  s.act("shift.create",desk,{id:"shift-s",district:south,worker:"runner2",start:origin,end,capacity:1});
  s.act("assignment.create",desk,{id:"a-k",shift:"shift-n",target:"house"});
  s.act("assignment.create",desk,{id:"a-s",shift:"shift-n",target:"stall"});
  s.act("assignment.create",desk,{id:"a-u",shift:"shift-n",target:"unit"});
  s.act("assignment.create",desk,{id:"a-v",shift:"shift-s",target:"village"});
  const packet=s.packet("pk-n",northField,"shift-n",["house","stall","unit"],origin);
  const southPacket=s.packet("pk-s",actors.southField,"shift-s",["village"],origin);
  if (collect) {
    s.clock(origin+20);
    s.upload("dk",northField,packet,[
      collected("rh","house",origin+20,{areaSqm:200,headCount:0}),
      collected("rs","stall",origin+20,{areaSqm:340,workers:3}),
      collected("ru","unit",origin+20,{areaSqm:700,workers:8}),
    ]);
    s.upload("ds",actors.southField,southPacket,[
      collected("rv","village",origin+20,{areaSqm:1,workers:1}),
    ]);
  }
  return {s,packet};
}

test("按区门与场地登记的两个号可附证据并案，核准后只保留一个对象并释放重复派工",t=>{
  const {s}=sources();
  t.after(()=>s.db.close());
  const open=s.act<Merge>("merge.open",desk,{id:"m1",targets:["house","stall"],
    evidence:[digest("同一经营场地照片")],note:"院门与场地指向同一户"});
  assert.equal(open.value.status,"pending");
  assert.throws(()=>s.act("merge.decide",reviewer,{id:"d1",merge:"m1",result:"accept",
    hash:open.value.hash,retained:"unit",reason:"外地号码"}),{code:"MERGE_SCOPE"});
  const decided=s.act<Merge>("merge.decide",reviewer,{id:"d1",merge:"m1",result:"accept",
    hash:open.value.hash,retained:"house",reason:"现场证据一致"});
  assert.equal(decided.value.status,"approved");
  assert.deepEqual(decided.value.absorbed,["stall"]);
  assert.deepEqual(decided.value.released,["a-s"]);
  assert.deepEqual(decided.value.needsVisit,["house"]);
  const status=districtStatus(s.db,desk,campaign,north);
  assert.equal(status.items.find(x=>x.id==="stall")?.status,"merged");
  assert.equal(status.total,2);
  assert.equal(status.known,3);
  assert.throws(()=>s.act("assignment.create",desk,{id:"late",shift:"shift-n",target:"stall"}),
    {code:"MERGE_ABSORBED"});
  assert.deepEqual(verifyBook(s.db.read().state),[]);
});

test("两号都有已核准回答时必须指定保留的登记和值，不得合并面积或取最新",t=>{
  const {s}=sources();
  t.after(()=>s.db.close());
  s.review("v1","rh","accept");
  s.review("v2","rs","accept");
  const open=s.act<Merge>("merge.open",desk,{id:"m2",targets:["house","stall"],
    evidence:[digest("两份原始清查凭证")],note:"两个来源都登记了回答"}).value;
  assert.throws(()=>s.act("merge.decide",reviewer,{id:"dx",merge:"m2",result:"accept",
    hash:open.hash,reason:"按最新"}),{code:"MERGE_CHOICE"});
  const chosen=s.act<Merge>("merge.decide",reviewer,{id:"dx2",merge:"m2",result:"accept",hash:open.hash,
    retained:"house",submission:"rs",reason:"以场地登记为准"}).value;
  assert.equal(chosen.decision?.submission,"rs");
  const state=s.db.read().state;
  const coverage=coverageFor(state.directory.campaigns.pilot!,north,state.records,state.review,state.merges);
  assert.deepEqual(coverage.rows.map(row=>[row.target,row.submission,row.answers.areaSqm]),
    [["house","rs",340]]);
  // The absorbed registration is retained for provenance, not added on.
  assert.equal(state.records.entries.rh?.status,"accepted");
  assert.equal(state.records.entries.rh?.answers.areaSqm,200);
  assert.deepEqual(verifyBook(state),[]);
});

test("并案核准可让审核员按本次证据设定保留值，面积不合并不叠加",t=>{
  const {s}=sources();
  t.after(()=>s.db.close());
  s.review("v1","rh","accept");
  s.review("v2","rs","accept");
  const open=s.act<Merge>("merge.open",desk,{id:"m3",targets:["house","stall"],
    evidence:[digest("复核记录")],note:"面积需按本次复核"}).value;
  const decided=s.act<Merge>("merge.decide",reviewer,{id:"d3",merge:"m3",result:"accept",hash:open.hash,
    retained:"house",submission:"rs",answers:{areaSqm:300,headCount:0},reason:"复核员定值"}).value;
  assert.deepEqual(decided.decision?.answers,{areaSqm:300,headCount:0});
  assert.throws(()=>s.act("merge.decide",reviewer,{id:"d4",merge:"m3",result:"accept",hash:open.hash,
    retained:"house",submission:"rs",answers:{areaSqm:9999}}),{code:"MERGE_STATE"});
  const state=s.db.read().state;
  const merged=coverageFor(state.directory.campaigns.pilot!,north,state.records,state.review,state.merges);
  const retainedRow=merged.rows.find(row=>row.target==="house");
  assert.deepEqual(retainedRow?.answers,{areaSqm:300,headCount:0});
  assert.equal(merged.rows.length,1);
  // A third case over the same numbers cannot be opened after approval.
  assert.throws(()=>s.act("merge.open",desk,{id:"m3b",targets:["house","stall"],
    evidence:[digest("复核记录二")],note:"另案"}),{code:"MERGE_CONFLICT"});
});

test("待审并案不参与覆盖，未核准前区域不能封存",t=>{
  const {s}=sources();
  t.after(()=>s.db.close());
  s.review("v1","rh","accept");
  s.review("v2","rs","accept");
  const open=s.act<Merge>("merge.open",desk,{id:"m4",targets:["house","stall"],
    evidence:[digest("复核证据")],note:"待审核"}).value;
  s.clock(end);
  const state=s.db.read().state;
  const cover=coverageFor(state.directory.campaigns.pilot!,north,state.records,state.review,state.merges);
  assert.deepEqual(cover.rows.map(row=>row.target).sort(),["house","stall"]);
  assert.ok(cover.missing.includes("unit"));
  assert.throws(()=>s.act("district.close",desk,{id:"c1",district:north}),{code:"MERGE_PENDING"});
  s.act("merge.decide",reviewer,{id:"d4",merge:"m4",result:"send-back",hash:open.hash,reason:"证据不足"});
  assert.throws(()=>s.act("district.close",desk,{id:"c2",district:north}),{code:"COVERAGE_OPEN"});
  const rejected=s.db.read().state;
  assert.equal(rejected.merges.items.m4?.status,"rejected");
  assert.deepEqual(verifyBook(rejected),[]);
});

test("未生效回答的并案只留下一份可上门的工作",t=>{
  const {s}=sources(false);
  t.after(()=>s.db.close());
  const open=s.act<Merge>("merge.open",desk,{id:"m5",targets:["house","stall"],
    evidence:[digest("待访证据")],note:"两个号都未生效"}).value;
  const decided=s.act<Merge>("merge.decide",reviewer,{id:"d5",merge:"m5",result:"accept",hash:open.hash,
    retained:"house",reason:"保留院门号，仍需一次上门"}).value;
  assert.deepEqual(decided.needsVisit,["house"]);
  assert.deepEqual(decided.released,["a-s"]);
  const tasks=Object.values(s.db.read().state.roster.assignments).filter(x=>x.target==="house" &&
    !x.withdrawn && !x.released);
  assert.deepEqual(tasks.map(x=>x.id),["a-k"]);
});

test("保留号没有有效派工时，并案把仍在班内的重复派工转为一份可上门的工作",t=>{
  const {s}=sources(false);
  t.after(()=>s.db.close());
  // Retire the retained number's own task; only the absorbed number has a live one.
  s.act("assignment.withdraw",desk,{assignment:"a-k",reason:"原登记员离队"});
  const open=s.act<Merge>("merge.open",desk,{id:"m9",targets:["house","stall"],
    evidence:[digest("改派证据")],note:"保留号待上门"}).value;
  const decided=s.act<Merge>("merge.decide",reviewer,{id:"d9",merge:"m9",result:"accept",hash:open.hash,
    retained:"house",reason:"由场地派工继续上门"}).value;
  assert.deepEqual(decided.released,["a-s"]);
  assert.equal(decided.carried,"m9-a-s");
  const carried=s.db.read().state.roster.assignments["m9-a-s"]!;
  assert.equal(carried.target,"house");
  assert.deepEqual(carried.carried,{from:"a-s",merge:"m9"});
  // A fresh packet issued for the retained number can carry out that visit.
  const packet=s.packet("pk-carry",northField,"shift-n",["house"],origin);
  s.clock(origin+25);
  s.upload("dk-carry",northField,packet,[collected("rh2","house",origin+25,{areaSqm:210})]);
  assert.equal(s.db.read().state.records.entries.rh2?.target,"house");
  assert.deepEqual(verifyBook(s.db.read().state),[]);
});

test("同区封存列明并案减少的对象并保留原名录，封存后仍可追溯两号来源",t=>{
  const {s}=sources();
  t.after(()=>s.db.close());
  s.review("v1","rh","accept");
  s.review("v2","rs","accept");
  s.review("v3","ru","accept");
  const open=s.act<Merge>("merge.open",desk,{id:"m6",targets:["house","stall"],
    evidence:[digest("两份原始凭证")],note:"并案"}).value;
  s.act("merge.decide",reviewer,{id:"d6",merge:"m6",result:"accept",hash:open.hash,
    retained:"house",submission:"rs",reason:"以现场证据保留场地登记"});
  s.clock(end);
  const closure=s.act<{merges:{id:string;retained:string;absorbed:string[]}[]}>("district.close",desk,
    {id:"north-seal",district:north}).value;
  assert.equal(closure.merges.length,1);
  const seal=s.db.read().state.publications.closures["north-seal"]!;
  assert.deepEqual(seal.merges.map(m=>[m.id,m.retained,m.absorbed]),[["m6","house",["stall"]]]);
  assert.equal(seal.merged.groups,1);
  assert.equal(seal.merged.absorbed,1);
  assert.deepEqual(seal.coverage.map(row=>row.target),["house","unit"]);
  const state=s.db.read().state;
  // Original numbers and both source vouchers remain inspectable.
  assert.ok(state.directory.campaigns.pilot!.targets.stall);
  assert.deepEqual(state.intakes["i-site"]?.targets,["stall","unit"]);
  assert.deepEqual(state.intakes["i-gate"]?.targets,["house"]);
  const detail=mergeDetail(s.db,desk,campaign,"m6");
  assert.deepEqual(detail.members.map(m=>m.target.id),["house","stall"]);
  assert.equal(targetMerge(s.db,reviewer,campaign,"stall").merge?.retained,"house");
  assert.deepEqual(verifyBook(state),[]);
});

test("两条并案指向同一号码同时受理时不能留下冲突归属，旧包重传不能恢复已并对象",t=>{
  const {s,packet}=sources(false);
  t.after(()=>s.db.close());
  const first=s.act<Merge>("merge.open",desk,{id:"ma",targets:["house","stall"],
    evidence:[digest("证据甲")],note:"甲"}).value;
  s.act("merge.open",desk,{id:"mb",targets:["stall","unit"],evidence:[digest("证据乙")],note:"乙"});
  s.act("merge.decide",reviewer,{id:"da",merge:"ma",result:"accept",hash:first.hash,
    retained:"house",reason:"先定"});
  assert.throws(()=>s.act("merge.decide",reviewer,{id:"db",merge:"mb",result:"accept",
    hash:s.db.read().state.merges.items.mb!.hash,retained:"unit",reason:"后到"}),{code:"MERGE_CONFLICT"});
  assert.throws(()=>s.act("merge.open",desk,{id:"mc",targets:["stall","village"],
    evidence:[digest("证据丙")],note:"跨区"}),{code:"MERGE_DISTRICT"});
  // A packet issued before the merge cannot re-create an absorbed return.
  s.clock(origin+30);
  assert.throws(()=>s.upload("old-bag",northField,packet,
    [collected("late-r","stall",origin+30,{areaSqm:999,workers:1})]),{code:"MERGE_ABSORBED"});
  assert.equal(s.db.read().state.records.entries["late-r"],undefined);
  // The other rows of the same stale bag do not land either.
  assert.equal(s.db.read().state.records.deliveries["old-bag"],undefined);
  assert.deepEqual(verifyBook(s.db.read().state),[]);
});

test("发起并案必须附现场证据，重复号码和跨区号码都被拒绝",t=>{
  const {s}=sources(false);
  t.after(()=>s.db.close());
  assert.throws(()=>s.act("merge.open",desk,{id:"me",targets:["house","stall"],note:"没有证据"}),
    {code:"MERGE_EVIDENCE"});
  assert.throws(()=>s.act("merge.open",desk,{id:"md",targets:["house","house"],
    evidence:[digest("重复")],note:"重复号码"}),{code:"DUPLICATE"});
  assert.throws(()=>s.act("merge.open",desk,{id:"mx",targets:["house","village"],
    evidence:[digest("跨区")],note:"跨区"}),{code:"MERGE_DISTRICT"});
  assert.equal(s.db.read().state.intakes["i-gate"]?.targets.length,1);
});

test("并案核准后可追溯原巡访异常和能从原授权核对的访问",t=>{
  const {s}=sources();
  t.after(()=>s.db.close());
  s.review("v1","rh","accept");
  s.review("v2","rs","accept");
  const open=s.act<Merge>("merge.open",desk,{id:"m10",targets:["house","stall"],
    evidence:[digest("异常证据")],note:"有巡访异常"}).value;
  s.act("merge.decide",reviewer,{id:"d10",merge:"m10",result:"accept",hash:open.hash,
    retained:"house",submission:"rs",reason:"按场地"});
  s.clock(origin+30);
  const mergedDetail=mergeDetail(s.db,desk,campaign,"m10");
  assert.deepEqual(mergedDetail.members.map(m=>m.target.id),["house","stall"]);
  assert.equal(mergedDetail.members[1]?.returns[0]?.entry.id,"rs");
  assert.equal(mergedDetail.members[1]?.returns[0]?.decision?.result,"accept");
  const history=targetHistory(s.db,reviewer,campaign,"stall");
  assert.equal(history.items[0]?.entry.status,"accepted");
  // The review queue for the district only offers work still outstanding.
  assert.equal(s.db.read().state.records.entries.rs?.status,"accepted");
});

test("现场异常的原有记录在并案后仍能由原区域授权核对",t=>{
  const {s}=sources(false);
  t.after(()=>s.db.close());
  // An incident on the absorbed number opened before the merge.
  s.act("incident.open",desk,{id:"loc-stall",target:"stall",kind:"location",note:"场地位置待复核"});
  s.act("incident.claim",desk,{id:"loc-stall",deadline:origin+100});
  const open=s.act<Merge>("merge.open",desk,{id:"m11",targets:["house","stall"],
    evidence:[digest("异常并案证据")],note:"异常仍在处理"}).value;
  s.act("merge.decide",reviewer,{id:"d11",merge:"m11",result:"accept",hash:open.hash,
    retained:"house",reason:"保留院门，仍需上门"});
  const before=s.db.read().state;
  assert.equal(before.incidents.items["loc-stall"]?.target,"stall");
  assert.equal(before.incidents.items["loc-stall"]?.status,"assigned");
  const snapshot=s.db.read().state;
  const incidents=incidentView(snapshot.incidents,snapshot.roster,snapshot.directory.campaigns.pilot!,
    desk,north,origin+30);
  assert.equal(incidents.length,1);
  assert.equal(incidents[0]?.id,"loc-stall");
  assert.deepEqual(verifyBook(s.db.read().state),[]);
});

test("并案核准后，另一号的待审回执不能再核准，但可退回或撤回并保留可查",t=>{
  const {s}=sources();
  t.after(()=>s.db.close());
  // Both rows arrive, but the reviewer only settles the gate row first.
  s.review("v1","rh","accept");
  const open=s.act<Merge>("merge.open",desk,{id:"m12",targets:["house","stall"],
    evidence:[digest("待审证据")],note:"另一条还在审核队列"}).value;
  s.act("merge.decide",reviewer,{id:"d12",merge:"m12",result:"accept",hash:open.hash,
    retained:"house",submission:"rh",reason:"保留院门"});
  assert.throws(()=>s.review("v2","rs","accept"),{code:"MERGE_ABSORBED"});
  s.review("v2b","rs","send-back");
  const detail=mergeDetail(s.db,desk,campaign,"m12");
  assert.equal(detail.members[1]?.returns[0]?.entry.status,"returned");
  assert.deepEqual(verifyBook(s.db.read().state),[]);
});

test("并案查询按区域列出，未授权区域不能查看",t=>{
  const {s}=sources(false);
  t.after(()=>s.db.close());
  s.act("merge.open",desk,{id:"m7",targets:["house","stall"],evidence:[digest("查看证据")],note:"查询"});
  const view=mergeView(s.db,desk,campaign,north);
  assert.deepEqual(view.items.map(x=>x.id),["m7"]);
  assert.throws(()=>mergeView(s.db,{...desk,districts:[north]},campaign,south),{code:"DISTRICT"});
  assert.throws(()=>mergeView(s.db,actors.southField,campaign,north),{code:"DISTRICT"});
});

test("封存后发布件列明并案减少的对象并保留每个保留号的登记来源",t=>{
  const {s}=sources();
  t.after(()=>s.db.close());
  s.review("v1","rh","accept");
  s.review("v2","rs","accept");
  s.review("v3","ru","accept");
  s.review("v4","rv","accept");
  const open=s.act<Merge>("merge.open",desk,{id:"m8",targets:["house","stall"],
    evidence:[digest("发布证据")],note:"发布并案"}).value;
  s.act("merge.decide",reviewer,{id:"d8",merge:"m8",result:"accept",hash:open.hash,
    retained:"house",submission:"rs",reason:"按场地"});
  s.clock(end);
  s.act("district.close",desk,{id:"seal-n2",district:north});
  s.act("district.close",desk,{id:"seal-s2",district:south});
  const release=s.act<{merged:{groups:number;absorbed:number};merges:{id:string}[]}>("release.publish",
    publisher,{id:"p8",label:"并案发布"}).value;
  assert.deepEqual(release.merged,{groups:1,absorbed:1});
  assert.deepEqual(release.merges.map(x=>x.id),["m8"]);
  assert.deepEqual(verifyBook(s.db.read().state),[]);
});
