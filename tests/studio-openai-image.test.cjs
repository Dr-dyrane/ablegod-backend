const {test}=require('node:test');
const assert=require('node:assert/strict');
const {makeStudioOpenAIImageGenerator,makeStudioCloudinaryPrivateStore,MODEL}=require('../api/lib/studioOpenAIImage');
const {makeStudioImageCandidate,makeStudioImageLedger}=require('../api/lib/studioImageCandidate');
const JPEG=Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD1aiiitDrP/9k=','base64');
const providerKey='fixture-studio-only-key';
const owner={id:'author-a',role:'author'};
const document={schemaVersion:1,documentId:'101',revision:2,blocks:[{id:'h1',type:'header',data:{text:'A quieter place'}}]};
const draft={ownerId:'author-a',status:'draft',title:'Studio announcement',document};
const request={requestId:'fixture-request-0001',documentId:'101',revision:2,confirmSpend:true};
function fakeCloudinary(overrides={}){
 const log=[];
 const sdk={
  config(options){log.push(['config',options]);},
  uploader:{upload_stream(options,cb){
   log.push(['upload',options]);return {on(){},end(bytes){log.push(['bytes',bytes]);cb(null,{public_id:options.public_id,type:'authenticated',resource_type:'image',format:'jpg',version:123,...overrides});},destroy(){}};
  }},
  url(id,options){log.push(['url',options]);return 'https://res.cloudinary.com/fixture/image/authenticated/s--signed--/v123/'+id+'.jpg';}
 };
 return {sdk,log};
}
test('GPT Image Flare request exactly one bounded JPEG with no automatic provider fallback',async()=>{
 const calls=[];const gen=makeStudioOpenAIImageGenerator(async(url,body,opts)=>{calls.push({url,body,opts});return {data:{data:[{b64_json:JPEG.toString('base64')}]}}},providerKey);
 const result=await gen({title:'Studio',headings:['Drafts']});
 assert.deepEqual(result.bytes,JPEG);assert.equal(result.contentType,'image/jpeg');
 assert.equal(calls[0].url,'https://api.openai.com/v1/images/generations');assert.equal(calls[0].body.model,MODEL);
 assert.equal(MODEL,'gpt-image-2.6-flare');assert.equal(calls[0].body.n,1);assert.equal(calls[0].body.quality,'low');assert.equal(calls[0].body.output_format,'jpeg');assert.equal(calls[0].opts.maxRedirects,0);
 assert.equal(calls[0].opts.headers.Authorization,'Bearer '+providerKey);assert.equal(calls.length,1);
});
test('invalid, oversized and unexpected multiple outputs fail closed; no URL fetch',async()=>{
 for(const data of [[],[{url:'https://example.invalid/temporary'}],[{b64_json:'foo!'}],[{b64_json:Buffer.from('not jpeg').toString('base64')}],[{b64_json:JPEG.toString('base64')},{b64_json:JPEG.toString('base64')}],[{b64_json:'A'.repeat(12*1024*1024)}]]){
  let count=0;const gen=makeStudioOpenAIImageGenerator(async()=>{count++;return {data:{data}}},providerKey);
  await assert.rejects(()=>gen({title:'Test',headings:[]}));assert.equal(count,1);
 }
});
test('private Cloudinary storage uses authenticated type and signed delivery only',async()=>{
 const {sdk,log}=fakeCloudinary();
 const store=makeStudioCloudinaryPrivateStore(sdk,{cloudName:'fixture',apiKey:'fake',apiSecret:'fake-secret'});
 const result=await store({bytes:JPEG,contentType:'image/jpeg'});
 assert.match(result.url,/^https:\/\/res\.cloudinary\.com\/fixture\/image\/authenticated\/s--signed--\/v123\/ablegod\/studio-private\//);
 const options=log.find(x=>x[0]==='upload')[1];
 assert.equal(options.type,'authenticated');assert.equal(options.overwrite,false);assert.equal(log.find(x=>x[0]==='url')[1].sign_url,true);
 assert.equal(result.url.includes('fake-secret'),false);
});
test('bad storage response or unsigned public URL cannot become a candidate',async()=>{
 const x=fakeCloudinary({type:'upload'});
 const store=makeStudioCloudinaryPrivateStore(x.sdk,{cloudName:'fixture',apiKey:'fake',apiSecret:'fake-secret'});
 await assert.rejects(()=>store({bytes:JPEG,contentType:'image/jpeg'}));
 const y=fakeCloudinary();y.sdk.url=()=> 'https://res.cloudinary.com/fixture/image/upload/public.jpg';
 await assert.rejects(()=>makeStudioCloudinaryPrivateStore(y.sdk,{cloudName:'fixture',apiKey:'fake',apiSecret:'fake-secret'})({bytes:JPEG,contentType:'image/jpeg'}));
});
test('disabled, non-owner, stale, no-consent, and replay never generate; valid candidate does not mutate draft',async()=>{
 let calls=0,stores=0,reserved=false;
 const dependencies={readDraft:async()=>draft,reserve:async()=>{if(reserved)return false;reserved=true;return true},generate:async()=>{calls++;return {bytes:JPEG,contentType:'image/jpeg'}},storePermanent:async()=>{stores++;return {url:'https://res.cloudinary.com/fixture/image/authenticated/s--signed--/v123/test.jpg'}},assetOrigin:'https://res.cloudinary.com',approvedLimit:1};
 assert.equal((await makeStudioImageCandidate(dependencies).propose(request,owner)).status,503);
 const service=makeStudioImageCandidate({...dependencies,enabled:true});
 assert.equal((await service.propose(request,{...owner,id:'other'})).status,404);
 assert.equal((await service.propose(request,{...owner,role:'user'})).status,403);
 assert.equal((await service.propose({...request,revision:1},owner)).status,409);
 assert.equal((await service.propose({...request,confirmSpend:false},owner)).status,400);
 assert.equal(calls,0);assert.equal(stores,0);
 const before=JSON.stringify(draft);const r=await service.propose(request,owner);
 assert.equal(r.status,200);assert.equal(r.body.candidate.revision,2);assert.equal(JSON.stringify(draft),before);
 assert.equal((await service.propose(request,owner)).status,429);assert.equal(calls,1);assert.equal(stores,1);
});
test('changed draft after generation stops private storage; credit and auth failures are redacted',async()=>{
 let reads=0,stores=0;
 const deps={enabled:true,approvedLimit:1,readDraft:async()=>{reads++;return reads===1?draft:{...draft,document:{...document,revision:3}}},reserve:async()=>true,generate:async()=>({bytes:JPEG,contentType:'image/jpeg'}),storePermanent:async()=>{stores++;throw Error('must not store')},assetOrigin:'https://res.cloudinary.com'};
 const s=makeStudioImageCandidate(deps);assert.equal((await s.propose(request,owner)).status,409);assert.equal(stores,0);
 for(const [status,expected] of [[401,'STUDIO_IMAGE_AUTH'],[403,'STUDIO_IMAGE_AUTH'],[402,'STUDIO_IMAGE_PROVIDER_LIMIT'],[429,'STUDIO_IMAGE_PROVIDER_LIMIT']]){
  const r=await makeStudioImageCandidate({...deps,readDraft:async()=>draft,generate:async()=>{throw Object.assign(Error('fake secret'),{response:{status,data:'private details'}})}}).propose(request,owner);
  assert.equal(r.body.code,expected);assert.ok(!JSON.stringify(r.body).includes('secret'));assert.equal(r.body.candidate,undefined);
 }
});
test('global image reserve is idempotent and stops at cap',async()=>{
 const state={used:0,keys:[]};
 const ledger=makeStudioImageLedger({async updateOne(query,update,opts){if(opts.upsert)return {modifiedCount:0};const k=query.requests.$ne;if(state.used>=query.used.$lt||state.keys.includes(k))return {modifiedCount:0};state.used++;state.keys.push(k);return {modifiedCount:1};}});
 const a={actorId:'one',requestId:'first',limit:1};
 assert.equal(await ledger(a),true);assert.equal(await ledger(a),false);assert.equal(await ledger({...a,actorId:'two',requestId:'second'}),false);assert.equal(state.used,1);
});
