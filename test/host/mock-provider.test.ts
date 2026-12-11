import {expect,test} from "bun:test";
import {mockProvider} from "./mock-provider";

test("lead completion requests cannot consume child tools or held responses",async()=>{
 const provider=mockProvider();
 try{
  provider.setTool("write",{path:"same.txt",content:"child only"});
  const request=(content:string)=>fetch(provider.url+"/chat/completions",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({tools:[{type:"function"}],messages:[{role:"user",content}]})});
  const lead=await (await request("Ultracode workflow completed. Consolidated result follows.\n{}" )).text();
  expect(lead).not.toContain("tool_calls");expect(provider.requests).toBe(0);
  const child=await (await request("write child output")).text();
  expect(child).toContain("tool_calls");expect(child).toContain("same.txt");expect(provider.requests).toBe(1);
  provider.setMode("hold");
  const completed=await (await request("Ultracode workflow completed. Consolidated result follows.\n{}" )).text();
  expect(completed).toContain("[DONE]");expect(provider.requests).toBe(1);
 }finally{provider.close();}
});
