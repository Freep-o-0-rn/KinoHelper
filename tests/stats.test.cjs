'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const core = require('../stats-core.js');
const film = (id, completed) => ({
  type:'film',id:String(id),position:100,duration:200,completed
});
const ep = (id,s,e,completed) => ({
  type:'series',id:String(id),season:s,episode:e,
  position:100,duration:200,completed
});

test('movies and series episodes remain separate and unique', () => {
  const data = core.summarize({
    films:{'film:101':film(101,true),'film:202':film(202,false)},
    episodes:{'series:55:1:1':ep(55,1,1,true),
      'series:55:1:2':ep(55,1,2,false)},
  });
  assert.equal(data.finishedFilms,1);
  assert.equal(data.unfinishedFilms,1);
  assert.equal(data.startedSeries,1);
  assert.equal(data.startedEpisodes,2);
  assert.equal(data.finishedEpisodes,1);
  assert.equal(data.completedSeries,0,'episodes alone must not create a Kinopoisk watched mark');
});

test('historical catalog retains completion after checkpoint eviction or rewatch', () => {
  const data = core.summarize({
    films:{'film:101':film(101,false)},
    episodes:{},
    library:{'film:101':{completed:true},
      'film:202':{completed:true},
      'series:55:1:1':{completed:true},
      'series:55:1:2':{completed:false}}
  });
  assert.equal(data.finishedFilms,2);
  assert.equal(data.unfinishedFilms,0);
  assert.equal(data.startedSeries,1);
  assert.equal(data.finishedEpisodes,1);
  assert.equal(data.startedEpisodes,2);
});

test('only confirmed personal ratings contribute to mean', () => {
  const data = core.summarize({
    ratings:{
      'film:101':{rating:9},
      'film:202':{rating:7},
      'film:303':{rating:0},
      'film:404':{rating:10.5},
      'film:505':{rating:'not a vote'}
    }
  });
  assert.equal(data.ratingsCount,2);
  assert.equal(data.meanRating,8);
  assert.equal(data.buckets.length,10);
  assert.equal(data.buckets[8].name,'9');
  assert.equal(data.buckets[8].count,1);
  assert.equal(data.buckets[6].name,'7');
  assert.equal(data.buckets[6].count,1);
  assert.equal(data.buckets.filter(x=>x.count).length,2);
});

test('genre membership works with multiple genres and watched-only ID', () => {
  const data = core.summarize({
    films:{'film:101':film(101,true)},
    episodes:{'series:55:1:1':ep(55,1,1,true)},
    genres:{
      'film:101':{genres:['драма','триллер']},
      'series:55':{genres:['драма']},
      'film:999':{genres:['фантастика']}
    }
  });
  assert.equal(data.taggedTitles,2);
  assert.equal(data.genreRows[0].name,'драма');
  assert.equal(data.genreRows[0].count,2);
  assert.equal(data.genreRows.length,2);
});

test('actual playback time never derived from checkpoint position', () => {
  const data = core.summarize({
    films:{'film:101':film(101,false)}, watchTime:{}
  });
  assert.equal(data.totalSeconds,0);
  const later = core.summarize({
    watchTime:{'film:101':{seconds:35},'series:55':{seconds:80}}
  });
  assert.equal(later.filmSeconds,35);
  assert.equal(later.seriesSeconds,80);
  assert.equal(later.totalSeconds,115);
});

test('profile link validation accepts personal ID but rejects foreign host', () => {
  assert.equal(core.validateProfile(
    'https://www.kinopoisk.ru/user/1234567/movies/voted-watched/'),'1234567');
  assert.equal(core.validateProfile('1234567'),'1234567');
  assert.equal(core.validateProfile('https://evil.test/user/1234567/'),'');
});

// Verify actual background aggregation code (not a copied algorithm).
function runtime() {
  const source = fs.readFileSync(path.join(__dirname,'..','background.js'),'utf8');
  const start = source.indexOf('// KinoHelper 1.558: wall-clock');
  assert.ok(start >= 0);
  const data = {local:{},session:{}};
  const area = kind => ({
    get:async key=>({[key]:data[kind][key]}),
    set:async obj=>Object.assign(data[kind],obj)
  });
  const chrome = {storage:{local:area('local'),session:area('session')},runtime:{onMessage:{addListener(){}}}};
  const functions = new Function('chrome','importScripts',source.slice(start) +
    ';return {statsRecordVerifiedTime,statsRememberCompletion};')(chrome,()=>{});
  return {...functions,data};
}

test('watch time is deduplicated, capped and movie-isolated', async () => {
  const api = runtime();
  const token = 'A'.repeat(32);
  const payload = sec=>({playedSeconds:sec,statsTrackingId:token});
  await api.statsRecordVerifiedTime('film:101',payload(5));
  await api.statsRecordVerifiedTime('film:101',payload(5));
  await api.statsRecordVerifiedTime('film:101',payload(12));
  assert.equal(api.data.local.kinoStatsWatchTimeV1['film:101'].seconds,12);
  await api.statsRecordVerifiedTime('film:101',payload(200));
  assert.equal(api.data.local.kinoStatsWatchTimeV1['film:101'].seconds,27);
  await api.statsRecordVerifiedTime('series:101',payload(205));
  assert.equal(api.data.local.kinoStatsWatchTimeV1['series:101'].seconds,5);
  await api.statsRecordVerifiedTime('film:101',payload(210));
  await api.statsRecordVerifiedTime('series:202',payload(210));
  assert.equal(api.data.local.kinoStatsWatchTimeV1['film:101'].seconds,27);
  assert.equal(api.data.local.kinoStatsWatchTimeV1['series:202'],undefined);
});

test('completed content cannot be undone by a later checkpoint', async () => {
  const api = runtime();
  await api.statsRememberCompletion('film:101',true);
  await api.statsRememberCompletion('film:101',false);
  await api.statsRememberCompletion('series:101:1:1',true);
  await api.statsRememberCompletion('series:101:1:1',false);
  const records=api.data.local.kinoStatsLibraryV1;
  assert.equal(records['film:101'].completed,true);
  assert.equal(records['series:101:1:1'].completed,true);
  assert.equal(Object.keys(records).length,2);
});


test('a series served on /film/ does not inflate film counts or lose its time', () => {
  const data = core.summarize({
    films:{'film:404900':film(404900,false)},
    episodes:{'series:404900:1:4':ep(404900,1,4,true)},
    watchTime:{'film:404900':{seconds:30},'series:404900':{seconds:120}},
    genres:{'film:404900':{genres:['драма']}}
  });
  assert.equal(data.finishedFilms,0);
  assert.equal(data.unfinishedFilms,0);
  assert.equal(data.startedSeries,1);
  assert.equal(data.finishedEpisodes,1);
  assert.equal(data.seriesSeconds,150);
  assert.equal(data.filmSeconds,0);
  assert.equal(data.taggedTitles,1);
});


test('personal score histogram has one row for each grade 1 through 10',()=>{
  const ratings=Object.fromEntries([
    1,1,2,3,4,5,6,7,8,9,10,10,10
  ].map((n,index)=>['film:'+(index+1),{rating:n}]));
  const result=core.summarize({ratings});
  assert.equal(result.buckets.length,10);
  assert.deepEqual(result.buckets.map(x=>x.name),
    ['1','2','3','4','5','6','7','8','9','10']);
  assert.deepEqual(result.buckets.map(x=>x.count),
    [2,1,1,1,1,1,1,1,1,3]);
  assert.equal(result.buckets.reduce((n,x)=>n+x.count,0),13);
  assert.equal(result.ratingsCount,13);
  assert.equal(new Set(result.buckets.map(x=>x.color)).size,10);
});

test('missing personal ratings still render all ten categories with zeros',()=>{
  const result=core.summarize({ratings:{}});
  assert.equal(result.ratingsCount,0);
  assert.equal(result.meanRating,null);
  assert.ok(result.buckets.every(x=>x.count===0));
});


test('Kinopoisk watched marks and KinoHelper playback are combined once',()=>{
  const data=core.summarize({
    films:{'film:101':film(101,true),'film:202':film(202,false)},
    episodes:{'series:777:1:1':ep(777,1,1,false)},
    watched:{
      'film:101':{watched:true,genres:['триллер']},
      'film:202':{watched:true,genres:['драма']},
      'film:303':{watched:true,genres:['драма']},
      'series:777':{watched:true,genres:['драма']},
      'series:888':{watched:true,genres:['детектив']}
    },
    ratings:{'film:999':{rating:10}},
    watchTime:{'film:101':{seconds:30}}
  });
  assert.equal(data.finishedFilms,3);
  assert.equal(data.unfinishedFilms,0);
  assert.equal(data.kpFilmCount,3);
  assert.equal(data.localFilmCount,1);
  assert.equal(data.filmOverlap,1);
  assert.equal(data.startedSeries,2);
  assert.equal(data.completedSeries,2);
  assert.equal(data.ratingsCount,1);
  assert.equal(data.filmSeconds,30);
  assert.equal(data.finishedEpisodes,0);
  assert.equal(data.taggedTitles,5);
});

test('rated-only titles do not create watched films or series',()=>{
  const data=core.summarize({ratings:{
    'film:999':{rating:8},
    'series:555':{rating:9}
  }});
  assert.equal(data.finishedFilms,0);
  assert.equal(data.startedSeries,0);
  assert.equal(data.completedSeries,0);
});


test('all genres remain individual: never collapse the tail into Другие',()=>{
  const films={},genres={};
  for(let i=0;i<30;i++){
    const id=String(1000+i);
    films['film:'+id]=film(id,true);
    genres['film:'+id]={genres:['драма','жанр '+(i+1)]};
  }
  const model=core.summarize({films,genres});
  assert.equal(model.genreRows.length,31);
  assert.equal(model.genreRows[0].name,'драма');
  assert.equal(model.genreRows[0].count,30);
  assert.equal(model.genreRows.reduce((sum,item)=>sum+item.count,0),60);
  assert.equal(model.genreRows.some(item=>item.name==='Другие'),false);
  assert.equal(model.genreRows.some(item=>item.name==='жанр 30'),true);
  assert.equal(new Set(model.genreRows.map(item=>item.color)).size,31);
  assert.equal(model.taggedTitles,30);
});


test('known series metadata repairs film-shaped playback time without invented episodes',()=>{
  const model=core.summarize({
    films:{'film:1343910':film(1343910,true)},
    genres:{'series:1343910':{genres:['драма']}},
    watched:{'film:1343910':{watched:true}},
    watchTime:{'film:1343910':{seconds:28800}}
  });
  assert.equal(model.filmSeconds,0);
  assert.equal(model.seriesSeconds,28800);
  assert.equal(model.finishedFilms,0);
  assert.equal(model.startedSeries,1);
  assert.equal(model.completedSeries,1);
  assert.equal(model.finishedEpisodes,0);
});

test('old film-shaped time is reclassified by typed history or existing series time without duplication',()=>{
  const input={watchTime:{'film:14610135':{seconds:28000},'series:14610135':{seconds:120},
    'film:1343910':{seconds:3600},'film:101':{seconds:1800}},
    history:[{url:'https://brogiro.top/series/1343910/'},{url:'https://evil.test/series/101/'}]};
  const first=core.summarize(input), second=core.summarize(input);
  assert.equal(first.seriesSeconds,31720);
  assert.equal(first.filmSeconds,1800);
  assert.equal(first.totalSeconds,33520);
  assert.equal(first.reclassifiedSeconds,31600);
  assert.equal(first.finishedEpisodes,0);
  assert.deepEqual(first,second);
  assert.equal(input.watchTime['film:14610135'].seconds,28000);
});
