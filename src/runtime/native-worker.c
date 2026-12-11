/* Ultracode native worker. Public QuickJS-NG API only; no quickjs-libc. */
#include "quickjs.h"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/resource.h>
#include <dirent.h>
#define MAX_FRAME 1048576
#define MAX_CALLS 4096
#define MAX_REJECTIONS 4096
/* Saved-workflow catalog page requests use their own id range so they never shift agent call ordinals. */
#define LOOKUP_BASE 1073741823
struct rejection { JSValue promise, reason; };
struct call { int id, used; JSValue resolve, reject; };
static struct rejection rejections[MAX_REJECTIONS];
static struct call calls[MAX_CALLS];
static int rejection_count, registry_fault, started, terminal, failed, last_id, last_lookup=LOOKUP_BASE;
static double spent_ms, slice_start, slice_ms=250, cpu_ms=30000;
static double turn_begin_spent,turn_grant=30000;
static int call_limit=MAX_CALLS;
static JSRuntime *rt;
static JSContext *ctx;
static char *run_id;
static JSValue terminal_payload;
static double now_ms(void) { struct timespec t; if(clock_gettime(CLOCK_MONOTONIC,&t)) exit(71); return t.tv_sec*1000.0+t.tv_nsec/1000000.0; }
static int interrupt_reason; /* Sticky mechanism evidence, not a generic exception. */
static int interrupt(JSRuntime *runtime, void *opaque) { (void)runtime;(void)opaque;double elapsed=now_ms()-slice_start;if(spent_ms+elapsed>=cpu_ms||spent_ms-turn_begin_spent+elapsed>=turn_grant){interrupt_reason=1;return 1;}if(elapsed>=slice_ms){interrupt_reason=2;return 1;}return 0;}
static void track(JSContext *context,JSValueConst promise,JSValueConst reason,bool handled,void *opaque) {
 (void)opaque;int i;for(i=0;i<rejection_count;i++)if(JS_VALUE_GET_PTR(rejections[i].promise)==JS_VALUE_GET_PTR(promise))break;
 if(handled){if(i<rejection_count){JS_FreeValue(context,rejections[i].promise);JS_FreeValue(context,rejections[i].reason);rejections[i]=rejections[--rejection_count];}}
 else if(i==rejection_count){if(rejection_count==MAX_REJECTIONS){registry_fault=1;return;}rejections[rejection_count++]=(struct rejection){JS_DupValue(context,promise),JS_DupValue(context,reason)};}
}
static int put(JSValue obj,const char *key,JSValue value){return JS_SetPropertyStr(ctx,obj,key,value)<0;}
static int send_payload(const char *type,JSValueConst payload){
 JSValue envelope=JS_NewObject(ctx);if(JS_IsException(envelope))return 1;
 int error=put(envelope,"v",JS_NewInt32(ctx,1))|put(envelope,"runId",JS_NewString(ctx,run_id?run_id:""))|put(envelope,"type",JS_NewString(ctx,type))|put(envelope,"payload",JS_DupValue(ctx,payload));
 JSValue encoded=error?JS_EXCEPTION:JS_JSONStringify(ctx,envelope,JS_UNDEFINED,JS_UNDEFINED);JS_FreeValue(ctx,envelope);
 if(JS_IsException(encoded))return 1;
 size_t n;const char *s=JS_ToCStringLen(ctx,&n,encoded);if(!s){JS_FreeValue(ctx,encoded);return 1;}
 if(n>MAX_FRAME){JS_FreeCString(ctx,s);JS_FreeValue(ctx,encoded);return 1;}
 unsigned char h[4]={(unsigned char)(n>>24),(unsigned char)(n>>16),(unsigned char)(n>>8),(unsigned char)n};
 error=fwrite(h,1,4,stdout)!=4||fwrite(s,1,n,stdout)!=n||fflush(stdout)!=0;
 JS_FreeCString(ctx,s);JS_FreeValue(ctx,encoded);return error;
}
static int event(const char *type){JSValue p=JS_NewObject(ctx);int e=JS_IsException(p)||send_payload(type,p);JS_FreeValue(ctx,p);return e;}
static void fatal(const char *message){
 if(failed)return;failed=1;JSValue p=JS_NewObject(ctx);
 if(!JS_IsException(p)){put(p,"message",JS_NewString(ctx,message));send_payload("fatal",p);}JS_FreeValue(ctx,p);
}
static int get_int(JSValueConst obj,const char *key,int *out){JSValue v=JS_GetPropertyStr(ctx,obj,key);double number=0;int e=!JS_IsNumber(v)||JS_ToFloat64(ctx,&number,v)||number<1||number>2147483647||(double)(int)number!=number;if(!e)*out=(int)number;JS_FreeValue(ctx,v);return e;}

static int json_depth(const char *text,size_t length){
 int depth=0,quoted=0,escaped=0;
 for(size_t i=0;i<length;i++){unsigned char c=text[i];if(quoted){if(escaped)escaped=0;else if(c==92)escaped=1;else if(c==34)quoted=0;}else if(c==34)quoted=1;else if(c=='{'||c=='['){if(++depth>65)return 0;}else if(c=='}'||c==']')depth--;}
 return 1;
}

static int exact_keys(JSValueConst obj,const char **allowed,int count){
 if(!JS_IsObject(obj)||JS_IsArray(obj))return 0;
 JSPropertyEnum *properties=NULL;uint32_t length=0;
 if(JS_GetOwnPropertyNames(ctx,&properties,&length,obj,JS_GPN_STRING_MASK|JS_GPN_ENUM_ONLY)<0)return 0;
 int good=(int)length==count;
 for(uint32_t i=0;i<length;i++){
  const char *key=JS_AtomToCString(ctx,properties[i].atom);int found=0;
  if(key){for(int j=0;j<count;j++)if(!strcmp(key,allowed[j]))found=1;JS_FreeCString(ctx,key);}
  if(!found)good=0;JS_FreeAtom(ctx,properties[i].atom);
 }
 js_free(ctx,properties);return good;
}
static JSValue bridge(JSContext *context,JSValueConst self,int argc,JSValueConst *argv){
 (void)context;(void)self;if(argc!=2||failed||terminal)return JS_ThrowTypeError(ctx,"ADMISSION_CLOSED");
 const char *type=JS_ToCString(ctx,argv[0]);const char *text=JS_ToCString(ctx,argv[1]);if(!type||!text){if(type)JS_FreeCString(ctx,type);if(text)JS_FreeCString(ctx,text);return JS_EXCEPTION;}
 if(strlen(text)>MAX_FRAME){JS_FreeCString(ctx,type);JS_FreeCString(ctx,text);return JS_ThrowRangeError(ctx,"JSON_SIZE");}
 JSValue payload=JS_ParseJSON(ctx,text,strlen(text),"bridge.json");JS_FreeCString(ctx,text);JSValue result=JS_UNDEFINED;
 if(JS_IsException(payload)){JS_FreeCString(ctx,type);return payload;}
 if(!strcmp(type,"call")||!strcmp(type,"script")||!strcmp(type,"catalog")){
  int lookup=!strcmp(type,"catalog");
  int id=0;if(get_int(payload,"id",&id)||id!=(lookup?last_lookup:last_id)+1||(!lookup&&id>LOOKUP_BASE)){result=JS_ThrowTypeError(ctx,"CALL_SEQUENCE");goto done;}
  int i;for(i=0;i<call_limit;i++)if(!calls[i].used)break;
  if(i==call_limit){fatal("CALL_LIMIT");result=JS_ThrowRangeError(ctx,"CALL_LIMIT");goto done;}
  JSValue funcs[2];result=JS_NewPromiseCapability(ctx,funcs);if(JS_IsException(result))goto done;
  if(lookup)last_lookup=id;else last_id=id;calls[i]=(struct call){id,1,funcs[0],funcs[1]};
  if(send_payload(type,payload)){fatal("PROTOCOL_WRITE");}
 }else if(!strcmp(type,"result")) {terminal=1;terminal_payload=JS_DupValue(ctx,payload);}
 else if(!strcmp(type,"fatal")){fatal("CALLBACK_REJECTED");}
 else if(!strcmp(type,"phase")||!strcmp(type,"log")){if(send_payload(type,payload))fatal("PROTOCOL_WRITE");}
 else result=JS_ThrowTypeError(ctx,"UNKNOWN_OPERATION");
 done:JS_FreeValue(ctx,payload);JS_FreeCString(ctx,type);return result;
}
static int checkpoint(void){
 while(JS_IsJobPending(rt)&&!failed){
  double begin=now_ms();slice_start=begin;
  JSContext *job_ctx=NULL;int n=JS_ExecutePendingJob(rt,&job_ctx);spent_ms+=now_ms()-begin;
  if(n<0){if(job_ctx){JSValue e=JS_GetException(job_ctx);JS_FreeValue(job_ctx,e);}fatal(interrupt_reason==1?"CPU_LIMIT":interrupt_reason==2?"SLICE_LIMIT":"GUEST_JOB_ERROR");break;}
  if(spent_ms>=cpu_ms||spent_ms-turn_begin_spent>=turn_grant){fatal("CPU_LIMIT");break;}
 }
 if(registry_fault)fatal("REJECTION_REGISTRY_LIMIT");
 else if(rejection_count)fatal("UNHANDLED_REJECTION");
 if(failed)return 1;
 if(terminal){for(int i=0;i<MAX_CALLS;i++)if(calls[i].used){fatal("UNJOINED_WORK");return 1;}}
 if(terminal){if(send_payload("result",terminal_payload)){fatal("RESULT_SIZE_OR_WRITE");return 1;}}
 JSValue usage=JS_NewObject(ctx);if(JS_IsException(usage)||put(usage,"spentMs",JS_NewFloat64(ctx,spent_ms-turn_begin_spent))){JS_FreeValue(ctx,usage);fatal("ALLOCATION_FAILURE");return 1;}int sent=send_payload("idle",usage);JS_FreeValue(ctx,usage);return sent;
}
static int start(JSValueConst payload){
 JSValue source=JS_GetPropertyStr(ctx,payload,"source"),boot=JS_GetPropertyStr(ctx,payload,"bootstrap"),input=JS_GetPropertyStr(ctx,payload,"input"),limits=JS_GetPropertyStr(ctx,input,"limits");
 if(!JS_IsString(source)||!JS_IsString(boot)||!exact_keys(input,(const char*[]){"args","limits","info"},3)){fatal("START_TYPE");JS_FreeValue(ctx,source);JS_FreeValue(ctx,boot);JS_FreeValue(ctx,input);JS_FreeValue(ctx,limits);return 1;}
 int heap=0,stack=0,validate_only=0,next_calls=0,next_cpu=0,next_slice=0;
 int invalid=get_int(limits,"heap",&heap)|get_int(limits,"stack",&stack)|get_int(limits,"calls",&next_calls)|get_int(limits,"cpuMs",&next_cpu)|get_int(limits,"sliceMs",&next_slice);
 if(invalid||heap>268435456||stack>524288||next_calls>MAX_CALLS||next_cpu>30000||next_slice>250){fatal("LIMIT_CONFIG");JS_FreeValue(ctx,source);JS_FreeValue(ctx,boot);JS_FreeValue(ctx,input);JS_FreeValue(ctx,limits);return 1;}
 call_limit=next_calls;cpu_ms=next_cpu;slice_ms=next_slice;
 JS_SetMemoryLimit(rt,(size_t)heap);JS_SetMaxStackSize(rt,(size_t)stack);
 size_t len=0;const char *body=JS_ToCStringLen(ctx,&len,source);const char *bootstrap=JS_ToCString(ctx,boot);
 int error=0;if(!body||!bootstrap||len>262144||call_limit<1||call_limit>MAX_CALLS||heap<1||stack<1){fatal("START_INVALID");error=1;goto done;}
 char *wrapped=malloc(len+64);if(!wrapped){fatal("ALLOCATION_FAILURE");error=1;goto done;}
 int written=snprintf(wrapped,len+64,"(async function(args){'use strict';\n%.*s\n})",(int)len,body);
 if(written<0||(size_t)written>=len+64){free(wrapped);fatal("SOURCE_SIZE");error=1;goto done;}
 double begin=now_ms();slice_start=begin;
 JSValue compiled=JS_Eval(ctx,wrapped,strlen(wrapped),"workflow.js",JS_EVAL_TYPE_GLOBAL|JS_EVAL_FLAG_COMPILE_ONLY);free(wrapped);
 if(JS_IsException(compiled)){fatal("SYNTAX_INVALID");error=1;goto done;}
 JSValue only=JS_GetPropertyStr(ctx,payload,"validateOnly");validate_only=JS_ToBool(ctx,only);JS_FreeValue(ctx,only);
 if(validate_only){JS_FreeValue(ctx,compiled);terminal=1;terminal_payload=JS_NewObject(ctx);if(JS_IsException(terminal_payload)||put(terminal_payload,"ok",JS_TRUE)||put(terminal_payload,"value",JS_NULL))fatal("ALLOCATION_FAILURE");}
 else {
  JSValue fn=JS_EvalFunction(ctx,compiled);
  JSValue factory=JS_Eval(ctx,bootstrap,strlen(bootstrap),"bootstrap.js",JS_EVAL_TYPE_GLOBAL);
  JSValue native=JS_NewCFunction(ctx,bridge,"bridge",2),argv[2]={native,input};
  JSValue runner=JS_IsException(factory)?JS_EXCEPTION:JS_Call(ctx,factory,JS_UNDEFINED,2,argv);
  JSValue run=JS_IsException(fn)||JS_IsException(factory)||JS_IsException(native)||JS_IsException(runner)?JS_EXCEPTION:JS_Call(ctx,runner,JS_UNDEFINED,1,&fn);
  if(JS_IsException(fn)||JS_IsException(factory)||JS_IsException(native)||JS_IsException(runner)||JS_IsException(run)){fatal("BOOTSTRAP_OR_SOURCE_ERROR");error=1;}
  JS_FreeValue(ctx,run);JS_FreeValue(ctx,runner);JS_FreeValue(ctx,native);JS_FreeValue(ctx,factory);JS_FreeValue(ctx,fn);
 }
 spent_ms+=now_ms()-begin;if(spent_ms>=cpu_ms)fatal("CPU_LIMIT");
 done:if(body)JS_FreeCString(ctx,body);if(bootstrap)JS_FreeCString(ctx,bootstrap);
 JS_FreeValue(ctx,source);JS_FreeValue(ctx,boot);JS_FreeValue(ctx,input);JS_FreeValue(ctx,limits);return error;
}
static int reply(JSValueConst p){
 int id=0;get_int(p,"id",&id);int i;for(i=0;i<call_limit;i++)if(calls[i].used&&calls[i].id==id)break;
 if(i==call_limit){fatal("UNKNOWN_REPLY");return 1;}
 JSValue value=JS_GetPropertyStr(ctx,p,"text");if(!JS_IsString(value)){JS_FreeValue(ctx,value);fatal("REPLY_TYPE");return 1;}double begin=now_ms();slice_start=begin;
 JSValue result=JS_Call(ctx,calls[i].resolve,JS_UNDEFINED,1,&value);spent_ms+=now_ms()-begin;
 calls[i].used=0;JS_FreeValue(ctx,calls[i].resolve);JS_FreeValue(ctx,calls[i].reject);JS_FreeValue(ctx,value);
 if(JS_IsException(result))fatal("REPLY_ERROR");JS_FreeValue(ctx,result);return failed;
}
int main(void){
 /* Enumerate open FDs instead of issuing up to a million close syscalls.
  * Do not spend the guest watchdog on empty descriptor slots under load. */
 DIR *fds=opendir("/dev/fd");if(!fds)return 70;
 int inventory_fd=dirfd(fds);struct dirent *entry;
 while((entry=readdir(fds))){char *end;long fd=strtol(entry->d_name,&end,10);if(*entry->d_name&&!*end&&fd>2&&fd!=inventory_fd)close((int)fd);}
 if(closedir(fds))return 70;
 struct rlimit core={0,0};if(setrlimit(RLIMIT_CORE,&core))return 70;
 rt=JS_NewRuntime();if(!rt)return 70;
 ctx=JS_NewContext(rt);if(!ctx){JS_FreeRuntime(rt);return 70;}terminal_payload=JS_UNDEFINED;
 JS_SetCanBlock(rt,false);JS_SetInterruptHandler(rt,interrupt,NULL);JS_SetHostPromiseRejectionTracker(rt,track,NULL);
 if(event("ready")){JS_SetHostPromiseRejectionTracker(rt,NULL,NULL);JS_FreeContext(ctx);JS_FreeRuntime(rt);return 70;}
 while(!failed){
  unsigned char h[4];size_t n=fread(h,1,4,stdin);if(!n)break;if(n!=4){fatal("TRUNCATED_FRAME");break;}
  uint32_t size=((uint32_t)h[0]<<24)|((uint32_t)h[1]<<16)|((uint32_t)h[2]<<8)|h[3];if(!size||size>MAX_FRAME){fatal("FRAME_LIMIT");break;}
  char *data=malloc((size_t)size+1);if(!data){fatal("ALLOCATION_FAILURE");break;}
  if(fread(data,1,size,stdin)!=size){free(data);fatal("TRUNCATED_FRAME");break;}data[size]=0;
  if(!json_depth(data,size)){free(data);fatal("JSON_DEPTH");break;}
  JSValue envelope=JS_ParseJSON(ctx,data,size,"protocol.json");free(data);if(JS_IsException(envelope)){fatal("PROTOCOL_JSON");break;}
  JSValue v=JS_GetPropertyStr(ctx,envelope,"v"),r=JS_GetPropertyStr(ctx,envelope,"runId"),t=JS_GetPropertyStr(ctx,envelope,"type"),p=JS_GetPropertyStr(ctx,envelope,"payload");
  int version=0;JS_ToInt32(ctx,&version,v);const char *rid=JS_ToCString(ctx,r),*type=JS_ToCString(ctx,t);
  if(!rid||!type||version!=1||!JS_IsObject(p)){fatal("PROTOCOL");}
  else if(!exact_keys(envelope,(const char*[]){"v","runId","type","payload"},4)){fatal("PROTOCOL_FIELDS");}
  else if(!started&&!strcmp(type,"start")&&exact_keys(p,(const char*[]){"source","bootstrap","input","validateOnly","cpuGrant"},5)){int grant=0;if(get_int(p,"cpuGrant",&grant)||grant>30000)fatal("CPU_GRANT");else{turn_begin_spent=spent_ms;turn_grant=grant;run_id=strdup(rid);if(!run_id)fatal("ALLOCATION_FAILURE");else{started=1;start(p);}}}
  else if(started&&!terminal&&!strcmp(rid,run_id)&&!strcmp(type,"reply")&&exact_keys(p,(const char*[]){"id","text","cpuGrant"},3)){int grant=0;if(get_int(p,"cpuGrant",&grant)||grant>30000)fatal("CPU_GRANT");else{turn_begin_spent=spent_ms;turn_grant=grant;reply(p);}}
  else fatal("PROTOCOL_STATE");
  if(rid)JS_FreeCString(ctx,rid);if(type)JS_FreeCString(ctx,type);JS_FreeValue(ctx,v);JS_FreeValue(ctx,r);JS_FreeValue(ctx,t);JS_FreeValue(ctx,p);JS_FreeValue(ctx,envelope);
  if(checkpoint())break;
 }
 JS_SetHostPromiseRejectionTracker(rt,NULL,NULL);
 for(int i=0;i<rejection_count;i++){JS_FreeValue(ctx,rejections[i].promise);JS_FreeValue(ctx,rejections[i].reason);}
 for(int i=0;i<MAX_CALLS;i++)if(calls[i].used){JS_FreeValue(ctx,calls[i].resolve);JS_FreeValue(ctx,calls[i].reject);}
 JS_FreeValue(ctx,terminal_payload);JS_FreeContext(ctx);JS_FreeRuntime(rt);free(run_id);return failed?1:0;
}
