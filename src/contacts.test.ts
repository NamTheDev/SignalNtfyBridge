import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { cleanName, contacts, menuKey, signalUsername } from "./contacts";
import { onlyAccount, rpc, sendText } from "./signal-rpc";
const us="11111111-1111-4111-8111-111111111111", alice="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", bob="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const other="cccccccc-cccc-4ccc-8ccc-cccccccccccc", blocked="dddddddd-dddd-4ddd-8ddd-dddddddddddd";
test("never displays a number, UUID, injected control or ambiguous contact label",()=>{
 const list=contacts([
  {uuid:alice,name:"Hòa +１２３４ ５６７ ８９０１",number:"+12025550100",username:"hoachat.02"},
  {uuid:bob,name:"Bình \u202e 123456789",number:"+12025550101",username:"+12025550101"},
  {uuid:other,name:"Lan",number:"+12025550102"}, {uuid:"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",name:"Lan"},
  {uuid:blocked,name:"Blocked",isBlocked:true}, {uuid:us,name:"Me"},
  {uuid:null,name:"Not eligible",number:"+12025550103"},
 ],us);
 expect(list).toEqual([{name:"Bình",aci:bob},{name:"Hòa (@hoachat.02)",aci:alice}]);
 expect(cleanName("+849 12 3456")).toBe("");
 expect(signalUsername("u:valid_7.02")).toBe("valid_7.02");
 expect(signalUsername("phone12025550101.02")).toBe("");
});
test("one key selects immediately; paging, cancellation and paste are safe",()=>{
 expect(menuKey("2",0,4)).toEqual({type:"select",index:1});
 expect(menuKey("2",1,10)).toEqual({type:"ignore"});
 expect(menuKey("N",0,13)).toEqual({type:"page",page:1});
 expect(menuKey("1",1,13)).toEqual({type:"select",index:9});
 expect(menuKey("12",0,4)).toEqual({type:"ignore"});
 expect(menuKey("\x03",0,4)).toEqual({type:"cancel"});
 expect(menuKey("q",0,4)).toEqual({type:"cancel"});
});
test("sender isolates one ACI over a mocked local Unix socket and ignores receive frames",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"signal-rpc-mock-"));
 const socket=join(dir,"rpc.sock");
 const requests:Record<string,unknown>[]=[];
 const listener=createServer(client=>{
   let pending="";
   client.setEncoding("utf8");
   client.on("data",chunk=>{
    pending+=chunk;
    const pos=pending.indexOf("\n");
    if(pos<0)return;
    const req=JSON.parse(pending.slice(0,pos));requests.push(req);
    // Do not use actual chats or contacts here.
    client.write(JSON.stringify({method:"receive",params:{sourceNumber:"+12025550161",message:"fake fixture"}})+"\n");
    const result=req.method==="listAccounts"?[{aci:us,number:"+12025550162"}]:{results:[{type:"SUCCESS"}]};
    client.write(JSON.stringify({jsonrpc:"2.0",id:req.id,result})+"\n");
   });
 });
 try{
   await new Promise<void>((resolve,reject)=>{listener.once("error",reject);listener.listen(socket,resolve);});
   const call=(method:string,params?:Record<string,unknown>)=>rpc(method,params,socket);
   const account=await onlyAccount(call);
   await sendText(call,account,"mock only",alice);
   await sendText(call,account,"mock self");
   expect(requests.map(r=>r.params)).toEqual([{}, {account:us,recipient:[alice],message:"mock only"},{account:us,noteToSelf:true,message:"mock self"}]);
   await expect(sendText(async()=>({results:[{type:"NETWORK_FAILURE"}]}),account,"mock only",alice)).rejects.toThrow("Send not confirmed");
 } finally { listener.close();rmSync(dir,{recursive:true,force:true}); }
});
