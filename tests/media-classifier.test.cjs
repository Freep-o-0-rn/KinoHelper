'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const core=require('../stats-core.js');
const backup=require('../data-backup.js');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');

const source=fs.readFileSync(path.join(__dirname,'..','background.js'),'utf8');
const a=source.indexOf('const MediaClassifier = (() => {');
const b=source.indexOf("const RESUME_STORAGE_KEY = 'kinoPlaybackProgressV1';",a);
assert.ok(a>=0&&b>a);
function classifier(fetch){
  const local={};
  const chrome={storage:{local:{
    get:async key=>({[key]:local[key]}),
    set:async data=>Object.assign(local,data)
  }}};
  const context={chrome,URL,Date,AbortSignal,fetch,KINOPOISK_BASE:'https://www.kinopoisk.ru'};
  vm.createContext(context);
  vm.runInContext(source.slice(a,b)+'\nthis.api=MediaClassifier;',context);
  return {api:context.api,local};
}
test('official canonical page verifies same ID, never infers from request URL alone',()=>{
  const {api}=classifier();
  const base='https://www.kinopoisk.ru';
  assert.equal(api.pageType('<link rel="canonical" href="'+base+'/film/468581/"><h2>О фильме</h2>',base+'/film/468581/',468581),'film');
  assert.equal(api.pageType('<link rel="canonical" href="'+base+'/series/464963/"><h2>О сериале</h2>',base+'/series/464963/',464963),'series');
  assert.equal(api.pageType('<h1>Captcha</h1>',base+'/film/468581/',468581),null);
  assert.equal(api.pageType('<link rel="canonical" href="'+base+'/series/464963/">',base+'/series/464963/',468581),null);
  assert.equal(api.pageType('<link rel="canonical" href="'+base+'/film/468581/"><h2>О сериале</h2>',base+'/film/468581/',468581),null);
});
test('player evidence is durable and beats conflicting catalog film',async()=>{
  const {api}=classifier();
  await api.remember('464963','series','player');
  await api.remember('464963','film','catalog');
  const result=await api.get('464963');
  assert.equal(result.type,'series');
  assert.equal(result.conflict,true);
});
test('parallel catalog checks coalesce and use cooldown',async()=>{
  let requests=0;
  const {api}=classifier(async()=>{requests++;return{
    status:200,ok:true,url:'https://www.kinopoisk.ru/series/464963/',
    text:async()=>'<link rel="canonical" href="https://www.kinopoisk.ru/series/464963/">'
  }});
  await Promise.all([api.check('464963'),api.check('464963'),api.check('464963')]);
  await api.check('464963');
  assert.equal(requests,1);
  assert.equal((await api.get('464963')).type,'series');
});
test('unknown and previously misclassified time redistribute without adding seconds or episodes',()=>{
  const time={'film:1343910':{seconds:28800},'unknown:1343910':{seconds:5},'series:1343910':{seconds:10}};
  const result=core.summarize({watchTime:time,mediaTypes:{'1343910':{type:'series'}}});
  assert.equal(result.seriesSeconds,28815);
  assert.equal(result.filmSeconds,0);
  assert.equal(result.unknownSeconds,0);
  assert.equal(result.totalSeconds,28815);
  assert.equal(result.finishedEpisodes,0);
  const corrected=core.summarize({watchTime:{'series:468581':{seconds:120},'unknown:468581':{seconds:30}},mediaTypes:{'468581':{type:'film'}}});
  assert.equal(corrected.filmSeconds,150);
  assert.equal(corrected.seriesSeconds,0);
  assert.equal(corrected.totalSeconds,150);
  const pending=core.summarize({watchTime:{'unknown:468581':{seconds:20}}});
  assert.equal(pending.unknownSeconds,20);
  assert.equal(pending.totalSeconds,20);
});
test('backup keeps unclassified seconds and durable media types',()=>{
  const old={'unknown:464963':{seconds:10,updatedAt:1}};
  const incoming={'unknown:464963':{seconds:10,updatedAt:2},'series:464963':{seconds:20,updatedAt:3}};
  const result=backup.mergeStorageValue('kinoStatsWatchTimeV1',old,incoming);
  assert.equal(result['unknown:464963'].seconds,10);
  assert.equal(result['series:464963'].seconds,20);
  const types=backup.mergeStorageValue('kinoMediaTypesV1',
    {'464963':{type:'series',playerSeries:true,updatedAt:1}},
    {'464963':{type:'film',catalogType:'film',updatedAt:2}});
  assert.equal(types['464963'].type,'series');
});
