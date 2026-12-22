'use strict';
const {StringDecoder}=require('node:string_decoder');
const MAX_WIRE=64*1024,MAX_OUTPUT=3200;
const providerFailure=status=>Object.assign(Error('Provider stream failed'),{response:{status}});
async function consumeAnthropicStream(stream,{signal,onDelta=()=>{}}={}){
 if(!stream||typeof stream[Symbol.asyncIterator]!=='function')return null;
 let total=0,pending='',out='',started=false,block=false,blockStopped=false,stopped=false,reason=null;
 const decoder=new StringDecoder('utf8');
 const abort=()=>stream.destroy?.(Error('Cancelled'));
 const add=text=>{
  if(typeof text!=='string'||Buffer.byteLength(out+text,'utf8')>MAX_OUTPUT)throw Error('Invalid stream output');
  if(text){out+=text;onDelta(text);}
 };
 const event=frame=>{
  const lines=frame.split(/\r?\n/),data=lines.filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
  if(!data)return;
  const value=JSON.parse(data);
  if(!value||typeof value.type!=='string')throw Error('Invalid stream event');
  if(value.type==='ping')return;
  if(stopped)throw Error('Unexpected event after completion');
  if(value.type==='error'){
   const type=value.error?.type;throw providerFailure(type==='rate_limit_error'?429:type==='authentication_error'?401:type==='permission_error'?403:502);
  }
  switch(value.type){
   case 'message_start':if(started||!Array.isArray(value.message?.content)||value.message.content.length)throw Error('Unexpected message');started=true;break;
   case 'content_block_start':if(!started||block||value.index!==0||value.content_block?.type!=='text')throw Error('Unexpected block');block=true;add(value.content_block.text??'');break;
   case 'content_block_delta':if(!block||blockStopped||value.index!==0||value.delta?.type!=='text_delta')throw Error('Unexpected delta');add(value.delta.text);break;
   case 'content_block_stop':if(!block||blockStopped||value.index!==0)throw Error('Unexpected block end');blockStopped=true;break;
   case 'message_delta':if(!blockStopped)throw Error('Unexpected message end');if(value.delta?.stop_reason)reason=value.delta.stop_reason;break;
   case 'message_stop':if(!started||!blockStopped||!reason)throw Error('Incomplete message');stopped=true;break;
   default:break; // Provider may introduce harmless new events; core text sequence stays strict.
  }
 };
 signal?.addEventListener('abort',abort,{once:true});
 try{
  if(signal?.aborted){abort();throw Error('Cancelled');}
  for await(const chunk of stream){
   if(signal?.aborted)throw Error('Cancelled');
   const bytes=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
   total+=bytes.length;if(total>MAX_WIRE)throw Error('Stream exceeds limit');pending+=decoder.write(bytes);
   for(let match;(match=pending.match(/\r?\n\r?\n/));){const i=match.index;event(pending.slice(0,i));pending=pending.slice(i+match[0].length);}
  }
  pending+=decoder.end();if(pending.trim())throw Error('Truncated stream frame');
  return stopped&&reason==='end_turn'&&out.trim()?out:null;
 }finally{signal?.removeEventListener('abort',abort);if(!stopped)stream.destroy?.();}
}
module.exports={consumeAnthropicStream};
