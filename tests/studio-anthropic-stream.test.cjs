const {test}=require('node:test');
const assert=require('node:assert/strict');
const {Readable}=require('node:stream');
const {consumeAnthropicStream}=require('../api/lib/studioAnthropicStream');
const {makeAnthropicStudioGenerator,makeStudioEditorial}=require('../api/lib/studioEditorial');
const sse=e=>'event: '+e.type+'\r\ndata: '+JSON.stringify(e)+'\r\n\r\n';
const messages=(reason='end_turn')=>[
 {type:'message_start',message:{content:[]}},
 {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
 {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'A quieter '}},
 {type:'ping'},
 {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'résumé.'}},
 {type:'content_block_stop',index:0},
 {type:'message_delta',delta:{stop_reason:reason}},
 {type:'message_stop'},
];
const wire=events=>Buffer.from(events.map(sse).join(''));
const fragmented=events=>Readable.from([...wire(events)].map(n=>Buffer.from([n])));
test('stream parser handles one-byte chunks and UTF-8; only final end_turn is valid',async()=>{
 const deltas=[];assert.equal(await consumeAnthropicStream(fragmented(messages()),{onDelta:x=>deltas.push(x)}),'A quieter résumé.');
 assert.deepEqual(deltas,['A quieter ','résumé.']);
 assert.equal(await consumeAnthropicStream(fragmented(messages('max_tokens'))),null);
 assert.equal(await consumeAnthropicStream(fragmented(messages('refusal'))),null);
 assert.equal(await consumeAnthropicStream(fragmented(messages().slice(0,-1))),null);
});
test('bad stream errors, wrong block, oversize and provider limit never create complete output',async()=>{
 let list=messages();list[2]={type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'unsafe'}};
 await assert.rejects(()=>consumeAnthropicStream(fragmented(list)));
 list=messages();list[2].delta.text='x'.repeat(3201);await assert.rejects(()=>consumeAnthropicStream(Readable.from([wire(list)])));
 await assert.rejects(()=>consumeAnthropicStream(Readable.from([Buffer.from('x'.repeat(65537))])));
 await assert.rejects(()=>consumeAnthropicStream(Readable.from([wire([{type:'error',error:{type:'rate_limit_error',message:'SECRET'}}])])),e=>e.response.status===429&&!e.message.includes('SECRET'));
});
test('streaming adapter makes exactly one bounded provider request, passes escaped-safe deltas',async()=>{
 const calls=[],deltas=[];
 const gen=makeAnthropicStudioGenerator(async(url,payload,options)=>{calls.push({url,payload,options});return {data:fragmented(messages())}},'fixture',{stream:true});
 assert.equal(await gen('Source',{action:'tighten',onDelta:d=>deltas.push(d)}),'A quieter résumé.');
 assert.equal(calls.length,1);assert.equal(calls[0].payload.stream,true);assert.equal(calls[0].options.responseType,'stream');assert.equal(calls[0].options.maxRedirects,0);assert.equal(calls[0].payload.max_tokens,320);
 assert.deepEqual(deltas,['A quieter ','résumé.']);
});
test('abort while streaming and stale final result remain unapplyable; no retry',async()=>{
 const document={schemaVersion:1,documentId:'123',revision:1,blocks:[{id:'a',type:'paragraph',data:{text:'Source'}}]};
 const draft={ownerId:'author',status:'draft',document};
 const gen=makeAnthropicStudioGenerator(async()=>({data:fragmented(messages())}),'fixture',{stream:true});
 let reads=0;
 const service=makeStudioEditorial({readDraft:async()=>++reads===1?draft:{...draft,document:{...document,revision:2}},generate:gen,reservePaid:async()=>true,approvedLimit:1});
 const request={requestId:'fixture-stream',documentId:'123',revision:1,blockId:'a',action:'tighten',confirmSpend:true};
 const result=await service.propose(request,{id:'author',role:'author'},undefined,()=>{});
 assert.equal(result.status,409);assert.equal(result.body.proposal,undefined);
 const controller=new AbortController();let deltas=0;
 const service2=makeStudioEditorial({readDraft:async()=>draft,generate:gen,reservePaid:async()=>true,approvedLimit:1});
 const aborted=await service2.propose(request,{id:'author',role:'author'},controller.signal,()=>{deltas++;controller.abort();});
 assert.equal(deltas,1);assert.equal(aborted.body.code,'STUDIO_CANCELLED');assert.equal(aborted.body.proposal,undefined);
});
