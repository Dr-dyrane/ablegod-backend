const {test}=require('node:test');
const assert=require('node:assert/strict');
const {v2:cloudinary}=require('cloudinary');
const {makeStudioPrivateImageTransform,transformations}=require('../api/lib/studioPrivateImageTransform');
const owner={id:'author-1',role:'author'}, admin={id:'admin-1',role:'admin'};
const identity={actorId:owner.id,documentId:'101',revision:2,requestId:'fixture-crop-0001',publicId:'ablegod/studio-private/12345678-1234-4234-8234-123456789abc',version:123,width:1536,height:1024};
const draft={ownerId:owner.id,status:'draft',document:{schemaVersion:1,documentId:'101',revision:2}};
const clock=()=>100000;
const make=(extra={})=>{
 cloudinary.config({cloud_name:'fixture',api_key:'fake-key',api_secret:'fake-secret',secure:true});
 return makeStudioPrivateImageTransform({secret:'fake-secret',cloudName:'fixture',cloudinary,readDraft:async()=>draft,now:clock,...extra});
};
const payload=(s,extra={})=>({cropToken:s.issue(identity),documentId:'101',revision:2,aspect:'1:1',turns:1,...extra});
test('local Cloudinary SDK signs rotation and exact center crop in sequence; no network',async()=>{
 const s=make();const result=await s.transform(payload(s),owner);
 assert.equal(result.status,200);
 const url=result.body.candidate.url;
 assert.match(url,/^https:\/\/res\.cloudinary\.com\/fixture\/image\/authenticated\/s--[^/]+--\/a_90\/c_crop,g_center,h_1024,w_1024\/v123\/ablegod\/studio-private\//);
 assert.equal(result.body.candidate.requestId,identity.requestId);
 assert.ok(!url.includes('fake-secret'));
 assert.notEqual((await s.transform(payload(s,{aspect:'4:5',turns:0}),owner)).body.candidate.url,url);
 assert.deepEqual(transformations(1536,1024,'Original',0),[]);
});
test('bounds and exact dimensions: 5 ratios, four rotations, no arbitrary transformations',()=>{
 for(const ratio of ['Original','1:1','4:3','4:5','16:9'])for(let turn=0;turn<4;turn++){
  const steps=transformations(1536,1024,ratio,turn);
  assert.ok(steps.length<=2);
  if(ratio!=='Original'){const crop=steps.at(-1);assert.ok(crop.width<=(turn%2?1024:1536));assert.ok(crop.height<=(turn%2?1536:1024));assert.equal(crop.gravity,'center');}
 }
 for(const invalid of ['__proto__','constructor','raw','3:7'])assert.throws(()=>transformations(1536,1024,invalid,0));
 assert.throws(()=>transformations(100,100,'1:1',4));
});
test('no token forgery, actor crossover, expired asset, arbitrary asset ID, revision mismatch or extra parameters',async()=>{
 const s=make();const valid=payload(s);const [raw,sig]=valid.cropToken.split('.');
 const tampered=Buffer.from(JSON.stringify({...identity,publicId:'someone-elses-asset',expires:clock()+1000})).toString('base64url')+'.'+sig;
 for(const [request,actor,status] of [
  [{...valid,cropToken:tampered},owner,404],[{...valid,cropToken:raw+'.'+'A'.repeat(43)},owner,404],
  [valid,{...owner,id:'author-2'},404],[valid,admin,404],[valid,{...owner,role:'user'},403],
  [{...valid,revision:3},owner,404],[{...valid,documentId:'102'},owner,404],
  [{...valid,aspect:'__proto__'},owner,400],[{...valid,turns:-1},owner,400],[{...valid,url:'https://example.invalid'},owner,400],
 ])assert.equal((await s.transform(request,actor)).status,status);
 const expired=make({now:()=>clock()+31*60*1000});assert.equal((await expired.transform(valid,owner)).status,404);
 assert.throws(()=>s.issue({...identity,publicId:'other'}));
});
test('draft ownership and revision rechecked; cancellation and unsigned storage fail closed',async()=>{
 for(const [fresh,status] of [[null,404],[{...draft,ownerId:'other'},404],[{...draft,status:'published'},404],[{...draft,document:{...draft.document,revision:3}},409]]){
  const s=make({readDraft:async()=>fresh});assert.equal((await s.transform(payload(s),owner)).status,status);
 }
 const s=make({cloudinary:{url:()=> 'https://res.cloudinary.com/fixture/image/upload/public.jpg'}});assert.equal((await s.transform(payload(s),owner)).status,502);
 const ac=new AbortController();ac.abort();assert.equal((await s.transform(payload(s),owner,ac.signal)).status,409);
});
test('real SDK original authenticated URL is query-free and returns verified metadata for crop token',async()=>{
 const {makeStudioCloudinaryPrivateStore}=require('../api/lib/studioOpenAIImage');
 const sdk={config:cloudinary.config.bind(cloudinary),url:cloudinary.url.bind(cloudinary),uploader:{upload_stream(opt,cb){return {on(){},end(){cb(null,{public_id:opt.public_id,type:'authenticated',resource_type:'image',format:'jpg',version:123,width:1536,height:1024});}};}}};
 const store=makeStudioCloudinaryPrivateStore(sdk,{cloudName:'fixture',apiKey:'fake-key',apiSecret:'fake-secret'});
 const asset=await store({bytes:Buffer.from([255,216,255,0,255,217]),contentType:'image/jpeg'});
 assert.equal(new URL(asset.url).search,'');
 assert.match(asset.url,/\/image\/authenticated\/s--[^/]+--\/v123\//);
 const s=make();assert.equal(typeof s.issue({...identity,...asset}),'string');
});

test('saved private cover reopens at the latest revision, using only an exact recorded cover URL',async()=>{
 let record;
 const original='https://res.cloudinary.com/fixture/image/authenticated/s--original--/v123/'+identity.publicId+'.jpg';
 const transformed='https://res.cloudinary.com/fixture/image/authenticated/s--crop--/a_90/v123/'+identity.publicId+'.jpg';
 const latest={...draft,image:transformed,document:{...draft.document,revision:3}};
 const s=make({readDraft:async()=>latest,findSavedAsset:async({documentId,url})=>documentId==='101'&&url===transformed?record:null});
 record={...identity,originalUrl:original,variants:[{url:original,aspect:'Original',turns:0},{url:transformed,aspect:'1:1',turns:1}]};
 const result=await s.reopen({documentId:'101',revision:3},owner);
 assert.equal(result.status,200);
 assert.equal(result.body.candidate.url,original);
 assert.equal(result.body.candidate.savedUrl,transformed);
 assert.equal(result.body.candidate.aspect,'1:1');
 assert.equal(result.body.candidate.turns,1);
 assert.equal((await s.transform({cropToken:result.body.candidate.cropToken,documentId:'101',revision:3,aspect:'Original',turns:0},owner)).status,200);
 assert.equal((await s.reopen({documentId:'101',revision:2},owner)).status,409);
 assert.equal((await s.reopen({documentId:'101',revision:3,url:original},owner)).status,400);
 assert.equal((await s.reopen({documentId:'101',revision:3},{...owner,id:'other'})).status,404);
 record={...record,documentId:'102'};
 assert.equal((await s.reopen({documentId:'101',revision:3},owner)).status,404);
});

test('recorded transformations are bounded and fail closed when durable registration fails',async()=>{
 let recorded;
 const s=make({recordVariant:async(value)=>{recorded=value;return true}});
 const result=await s.transform(payload(s),owner);
 assert.equal(result.status,200);
 assert.equal(recorded.documentId,'101');
 assert.equal(recorded.publicId,identity.publicId);
 assert.equal(recorded.variant.url,result.body.candidate.url);
 assert.equal(recorded.variant.aspect,'1:1');
 assert.equal(recorded.variant.turns,1);
 const failed=make({recordVariant:async()=>false});
 assert.equal((await failed.transform(payload(failed),owner)).status,502);
});
