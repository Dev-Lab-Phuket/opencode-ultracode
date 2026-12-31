/** Deterministic loopback OpenAI-compatible fixture; no paid provider. */
export function mockProvider() {
  let mode: "success" | "hold" | "write" | "prohibited" = "success";
  let tool: { name: string; input: unknown } | undefined;
  let forceNextTool=false;
  let requests = 0;let responseText='{"ok":true,"fixture":"m0"}';let lastBody:unknown;
  let responses:string[]=[];let holdAfter=Infinity;
  let responder:((body:any)=>{text?:string;tool?:{name:string;input:unknown}})|undefined;
  let holdWhen:((body:any)=>boolean)|undefined;
  let summarize:(()=>Promise<string>)|undefined;
  const held=new Set<()=>void>();
  let limit:{remaining:number;status:number;headers:Record<string,string>;body:unknown;match?:(body:any)=>boolean}|undefined;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const body = await request.json() as any;
      // Completion delivery resumes the lead with its original tools. It must not
      // consume child instructions or mutate the origin workspace with a fixture tool.
      // OpenCode >=2.3.0 also wakes the parent with a host report after each child idles: `<subagent ...>` on 2.3,
      // `<background-result kind="subagent" ...>` from 2.4. Match the report, not one exact wrapper.
      // That turn belongs to the parent, not the child under test, so it must not count as a primary request.
      const completion = (body.messages ?? []).some((message: any) => { const text = JSON.stringify(message.content); return text.includes("Ultracode workflow completed. Consolidated result follows.") || (message.role === "user" && /<subagent sessionID=|<background-result [^>]*kind=\\?"subagent\\?"/.test(text)); });
      const summary=summarize&&JSON.stringify(body.messages??[]).includes('You MUST summarize the conversation above')?summarize():undefined;
      const primary = (body.tools?.length ?? 0) > 0 && !completion && !summary;
      if (primary) {requests++;lastBody=body;}
      if(primary&&limit&&(!limit.match||limit.match(body))&&limit.remaining-->0)return new Response(JSON.stringify(typeof limit.body==='function'?limit.body():limit.body),{status:limit.status,headers:{'content-type':'application/json',...limit.headers}});
      if (primary && (mode === "hold" || requests>holdAfter || holdWhen?.(body))) {
        return new Response(new ReadableStream({ start(controller) {
          // Establish an actual assistant turn before cancellation; an empty HTTP
          // stream alone does not prove native model execution has begun.
          controller.enqueue(new TextEncoder().encode('data: '+JSON.stringify({id:"chatcmpl-held",object:"chat.completion.chunk",created:1,model:"fixture",choices:[{index:0,delta:{role:"assistant",content:"fixture held turn"},finish_reason:null}]})+"\n\n"));
          const finish=()=>{try{controller.enqueue(new TextEncoder().encode('data: '+JSON.stringify({id:'chatcmpl-held',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta:{content:' done'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n'));controller.close();}catch{}held.delete(finish);};held.add(finish);request.signal.addEventListener('abort',()=>held.delete(finish),{once:true});
          request.signal.addEventListener("abort", () => { try { controller.close(); } catch {} }, { once: true });
        } }), { headers: { "content-type": "text/event-stream" } });
      }
      const hadTool = (body.messages ?? []).some((message: any) => message.role === "tool");
      const custom=primary?responder?.(body):undefined;const selected = custom?.tool ?? tool ?? (mode === "write"
        ? { name: "write", input: { path: "fixture.txt", content: "native writer proof" } }
        : mode === "prohibited" ? { name: "shell", input: { command: "touch forbidden.txt", description: "M0 deny" } } : undefined);
      const call = primary && selected && (!hadTool||forceNextTool);if(call)forceNextTool=false;
      const delta = call ? { tool_calls: [{ index: 0, id: "call_m0", type: "function", function: {
        name: selected.name, arguments: JSON.stringify(selected.input),
      } }] } : { content: summary?await summary:primary?(custom?.text??responses.shift()??responseText):responseText };
      const chunks = [
        { choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
        { choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 } },
      ].map((chunk) => ({ id: "chatcmpl-m0", object: "chat.completion.chunk", created: 1, model: "fixture", ...chunk }));
      return new Response(chunks.map((chunk) => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return { url: "http://127.0.0.1:" + server.port + "/v1",
    /** Pass a function when the body holds a reset time, so a slow launch cannot use up the wait before it starts. */
    setLimit(count:number,status:number,body:unknown,headers:Record<string,string>={},match?:(body:any)=>boolean){limit={remaining:count,status,body,headers,match};},
    setResponder(value:typeof responder){responder=value;},
    setSummary(value:typeof summarize){summarize=value;},
    holdWhen(predicate:(body:any)=>boolean){holdWhen=predicate;},
    setMode(value: typeof mode) { mode = value; tool = undefined; },
    setTool(name: string, input: unknown) { mode = "success"; tool = { name, input }; },
    holdAfterNextRequest(){holdAfter=requests+1;},
    release(){holdWhen=undefined;holdAfter=Infinity;mode="success";tool=undefined;},
    finishHeld(){for(const finish of held)finish();held.clear();},
    retryTool(name:string,input:unknown){mode="success";tool={name,input};forceNextTool=true;},
    setResponse(text:string){responseText=text;mode='success';tool=undefined;},get lastBody(){return lastBody;},
    setResponses(texts:string[],hold=false){responses=[...texts];responseText=texts.at(-1)??'';holdAfter=hold?requests+texts.length:Infinity;mode='success';tool=undefined;},
    get requests() { return requests; }, close() { server.stop(true); } };
}
