import { strict as assert } from "node:assert";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { Actor } from "../core/values.js";
import { digest } from "../core/values.js";
import { BookStore } from "../store/book.js";
import { serve } from "../http/server.js";
import { verifyBook } from "./verify.js";
import { exportRelease } from "../release/export.js";
import { getCampaign } from "../frame/directory.js";
import {
  actors, campaign, collected, demoCampaign, end, exceptional, firstForm, north,
  northShift, northTargets, origin, south, southShift, southTargets,
} from "./example.js";


interface ResponseValue {
  value?: unknown;
  code?: string;
  replayed?: boolean;
}
interface ReturnKeys {
  items: {id:string;hash:string}[];
}
export async function acceptance() {
  let clock=origin-60_000;
  const store=new BookStore(":memory:",()=>clock);
  const listener=serve(store);
  listener.listen(0,"127.0.0.1");
  try {
    await once(listener,"listening");
    const root="http://127.0.0.1:"+(listener.address() as AddressInfo).port;
    let serial=0;
    const headers=(actor:Actor)=>({
      "x-census-user":actor.id,"x-census-role":actor.role,"x-census-districts":actor.districts.join(","),
    });
    async function post<T>(command:string,actor:Actor,data:object,status=201,key="demo-"+ ++serial):Promise<T> {
      const reply=await fetch(root+"/commands",{
        method:"POST",headers:{...headers(actor),"content-type":"application/json"},
        body:JSON.stringify({key,command,data:{campaign,...data}}),signal:AbortSignal.timeout(4000),
      });
      const json=await reply.json() as ResponseValue;
      assert.equal(reply.status,status,JSON.stringify(json));
      return (reply.status===201 ? json.value : json) as T;
    }
    const {desk,northField,southField,reviewer,publisher}=actors;
    await post("campaign.open",desk,demoCampaign);
    await post("frame.import",desk,{id:"import-n",label:"北区现场清单",fromHash:digest("north"),district:north,rows:northTargets});
    await post("frame.import",desk,{id:"import-s",label:"南区现场清单",fromHash:digest("south"),district:south,rows:southTargets});
    await post("frame.seal",desk,{});
    await post("form.publish",desk,firstForm);
    await post("shift.create",desk,northShift);
    await post("shift.create",desk,southShift);
    await post("assignment.create",desk,{id:"a1",shift:northShift.id,target:"house"});
    await post("assignment.create",desk,{id:"a2",shift:northShift.id,target:"unit"});
    await post("assignment.create",desk,{id:"a3",shift:southShift.id,target:"village"});
    const n=await post<{packet:{id:string;digest:string}}>("packet.issue",northField,
      {id:"np",shift:northShift.id,forTime:origin,targets:["house","unit"]});
    const s=await post<{packet:{id:string;digest:string}}>("packet.issue",southField,
      {id:"sp",shift:southShift.id,forTime:origin,targets:["village"]});
    clock=origin+20;
    const malformed=await post<ResponseValue>("return.ingest",northField,{
      id:"mixed",packet:n.packet.id,packetHash:n.packet.digest,rows:[
        collected("home-r","house",clock,{areaSqm:700}),
        collected("unit-r","unit",clock,{areaSqm:900}),
      ],
    },400);
    assert.equal(malformed.code,"FORM_REQUIRED");
    const southPayload={
      id:"drop-s",packet:s.packet.id,packetHash:s.packet.digest,
      rows:[exceptional("v-r","village",clock,"outside-scope","现场无该类经营活动")],
    };
    const northPayload={
      id:"drop-n",packet:n.packet.id,packetHash:n.packet.digest,rows:[
        collected("home-r","house",clock,{areaSqm:700}),
        collected("unit-r","unit",clock,{areaSqm:900,workers:0}),
      ],
    };
    const received=await post<ReturnKeys>("return.ingest",northField,northPayload,201,"upload");
    const replay=await post<ResponseValue>("return.ingest",northField,northPayload,200,"upload");
    assert.equal(replay.replayed,true);
    const other=await post<ReturnKeys>("return.ingest",southField,southPayload);
    for(const [index,item] of received.items.entries()) {
      await post("review.decide",reviewer,{id:"review-n"+index,submission:item.id,hash:item.hash,
        result:"accept",reason:"已核对合成登记材料"});
    }
    const outside=other.items[0]!;
    const withoutProof=await post<ResponseValue>("review.decide",reviewer,{
      id:"review-s",submission:outside.id,hash:outside.hash,result:"accept",reason:"复核范围",
    },409);
    assert.equal(withoutProof.code,"OUTSIDE_EVIDENCE");
    await post("review.decide",reviewer,{
      id:"review-s",submission:outside.id,hash:outside.hash,result:"accept",reason:"已核对独立凭证",
      evidence:digest("范围审核凭证"),
    });
    // A late-discovered duplicate in the north district: the same operator was
    // listed once by gate and once by trading site. A merge with field evidence
    // keeps one counted object and the reviewer picks the retained registration.
    const second=await post<{id:string;hash:string}>("merge.open",desk,{
      id:"m-north",targets:["house","unit"],evidence:[digest("并案现场证据")],note:"院门与场地指向同一经营户",
    });
    const disputed=await post<ResponseValue>("merge.decide",reviewer,{
      id:"merge-choice-missing",merge:second.id,hash:second.hash,result:"accept",
      reason:"两份回答都有效",
    },409);
    assert.equal(disputed.code,"MERGE_CHOICE");
    const merged=await post<{retained:string;absorbed:string[];decision:{submission:string};
      released:string[];needsVisit:string[]}>("merge.decide",reviewer,{
      id:"merge-north",merge:second.id,hash:second.hash,result:"accept",
      retained:"house",submission:"unit-r",answers:{areaSqm:700},reason:"按本次证据保留院门登记",
    });
    assert.deepEqual(merged.absorbed,["unit"]);
    // Both prior visits were already reviewed; the merge releases what is left open.
    assert.deepEqual(merged.released,[]);
    assert.deepEqual(merged.needsVisit,[]);
    assert.equal(merged.decision.submission,"unit-r");
    const trace=await fetch(root+"/campaigns/pilot/merge/m-north",{headers:headers(desk)});
    const traced=await trace.json() as {members:{target:{id:string}}[]};
    assert.equal(trace.status,200);
    assert.deepEqual(traced.members.map(x=>x.target.id),["house","unit"]);
    clock=end;
    await post("district.close",desk,{id:"north-close",district:north});
    const beforeSouth=await post<ResponseValue>("release.publish",publisher,{id:"first",label:"首期"},404);
    assert.equal(beforeSouth.code,"MISSING");
    await post("district.close",desk,{id:"south-close",district:south});
    await post("release.publish",publisher,{id:"first",label:"首期"});
    const released=await fetch(root+"/campaigns/pilot/release/first",{headers:headers(publisher)});
    const published=await released.json() as {result:{totals:{count:number;outsideScope:number;
      sums:{areaSqm:number}};merged:{groups:number;absorbed:number}}};
    assert.equal(released.status,200);
    assert.equal(published.result.totals.count,2);
    assert.equal(published.result.totals.outsideScope,1);
    assert.equal(published.result.totals.sums.areaSqm,700);
    assert.deepEqual(published.result.merged,{groups:1,absorbed:1});
    const verified=await fetch(root+"/campaigns/pilot/release/first/verify",{headers:headers(reviewer)});
    assert.equal((await verified.json() as {result:{verified:boolean}}).result.verified,true);
    const state=store.read().state;
    // Original numbers and both source vouchers stay inspectable after sealing.
    assert.ok(state.directory.campaigns.pilot!.targets.unit);
    assert.deepEqual(state.intakes["import-n"]?.targets,["house","unit"]);
    const exported=exportRelease(state.publications,getCampaign(state.directory,campaign),"first",publisher);
    const northRow=exported.csv.split("\r\n").find(x=>x.startsWith("district,north,"));
    // The reviewer kept areaSqm 700 for the household; unset metrics stay blank.
    assert.equal(northRow,"district,north,1,1,0,0,0,700,1,,,,");
    assert.deepEqual(verifyBook(state),[]);
    return {总对象:3,并案后对象:2,采集失败无部分入库:true,重试回执一致:true,范围外须独立复核:true,
      合计平方米:700,并案减少可复核:true,发布可复核:true};
  } finally {
    await new Promise<void>(resolve=>listener.close(()=>resolve()));
    store.close();
  }
}
