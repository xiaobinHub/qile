const assert=require('node:assert/strict'),fs=require('node:fs'),ts=require('typescript');
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText,f);
const d=require('../../frontend/parent/src/domain/calendar.ts'),{printEngine}=require('../../frontend/parent/src/domain/print.ts'),legacy=require('../fixtures/calendar-legacy.cjs');
const task={id:'reading',title:'阅读',note:'',startDate:'2026-01-31',startTime:'17:00',endTime:'17:30',categoryId:'study',points:10,recurrence:null};
const make=(series=[])=>({schemaVersion:2,settings:{childName:'测试',weekStartsOn:1},categories:[{id:'study',name:'学习',color:'#123456',active:true}],series,exceptions:[],completions:[],ledger:[],gifts:[],taskPresets:[],operationLog:[]});
let cases=0;function compare(data,from='2026-01-01',to='2027-03-31'){assert.deepEqual(d.occurrences(data,from,to),legacy(data).occurrences(from,to));cases++}
compare(make([task]));
for(const freq of ['daily','weekly','monthly'])for(const interval of [1,2,5])for(const endType of ['never','until','count'])compare(make([{...task,recurrence:{freq,interval,endType,until:'2026-08-31',count:13,weekdays:[0,3,6],monthDay:31}}]));
const series={...task,recurrence:{freq:'weekly',interval:1,endType:'never',weekdays:[0,3]},revisions:[{...task,id:'v1',effectiveFrom:'2026-01-31',recurrence:{freq:'weekly',interval:1,endType:'never',weekdays:[0,3]}},{...task,id:'v2',effectiveFrom:'2026-03-01',title:'新版任务',points:20,recurrence:{freq:'daily',interval:2,endType:'count',count:8}}]};
const data=make([series]);compare(data);const moved=d.occurrences(data,'2026-03-01','2026-03-20')[0];data.exceptions.push({id:'ex',seriesId:series.id,originalDate:moved.originalDate,action:'override',data:{...moved,date:'2026-04-10',title:'改期'}});compare(data);data.exceptions.push({seriesId:series.id,originalDate:'2026-03-03',action:'cancel'});compare(data);data.completions.push({occurrenceKey:moved.occurrenceKey,completed:true,snapshot:{...moved,date:'2026-04-12',title:'冻结快照',points:99}});compare(data);data.series=[];data.exceptions=[];compare(data);assert.equal(d.occurrences(data,'2026-04-12','2026-04-12')[0].points,99);
assert.equal(d.addDays('2024-02-28',1),'2024-02-29');assert.equal(d.addDays('2024-02-29',1),'2024-03-01');assert.equal(d.startWeek('2026-10-18'),'2026-10-12');assert.equal(d.balance({...data,ledger:[{amount:10},{amount:-5},{amount:0}]}),5);
const print=printEngine(data);assert.deepEqual(print.isoWeek('2021-01-01'),{year:2020,week:53});assert.equal(print.printWeeks('2026-04-12','2026-04-13').length,2);assert.equal(print.printWeeks('2026-04-12','2026-04-12')[0].items[0].title,'冻结快照');assert.equal(print.printDensity(Array.from({length:40},()=>({...moved,title:'很长的任务名称'}))),'overflow');
const {normalizeBusinessData}=require('../../frontend/parent/src/domain/normalize.ts');const old=make([task]);old.schemaVersion=1;delete old.gifts;delete old.taskPresets;delete old.operationLog;const normalized=normalizeBusinessData(old);assert.equal(normalized.schemaVersion,2);assert.deepEqual(normalized.gifts,[]);assert.deepEqual(normalized.taskPresets,[]);assert.equal(old.schemaVersion,1);
const monthly={...task,startDate:'2026-10-20',recurrence:{freq:'monthly',interval:1,monthDay:1,endType:'count',count:3}};
assert.deepEqual(d.expandRevision(monthly,'2026-10-20','2027-03-01').map(o=>o.date),['2026-11-01','2026-12-01','2027-01-01']);
assert.deepEqual(d.expandRevision(monthly,'2026-12-01','2027-03-01').map(o=>o.date),['2026-12-01','2027-01-01']);
assert.deepEqual(d.expandRevision({...monthly,recurrence:{...monthly.recurrence,interval:2}},'2026-10-20','2027-08-01').map(o=>o.date),['2026-12-01','2027-02-01','2027-04-01']);
console.log(JSON.stringify({passed:true,legacyComparisons:cases,timezone:process.env.TZ||'system',checks:['month clamping','rule versions','date movement','frozen completion','deleted-series history','balance','A4 grouping','density','ISO week']}));
// Independent expectations: the newest rule must never hide earlier segments.
const stopped={...task,startDate:'2026-10-05',recurrence:null,revisions:[
  {...task,id:'daily-rule',effectiveFrom:'2026-10-01',recurrence:{freq:'daily',interval:1,endType:'never'}},
  {...task,id:'single-rule',effectiveFrom:'2026-10-05',recurrence:null},
]};
const history=make([stopped]);
assert.deepEqual(d.occurrences(history,'2026-10-01','2026-10-10').map(o=>o.date),['2026-10-01','2026-10-02','2026-10-03','2026-10-04','2026-10-05']);
assert.ok(d.occurrences(history,'2026-10-05','2026-10-05')[0].recurring);
assert.equal(printEngine(history).printWeeks('2026-10-01','2026-10-05').reduce((n,w)=>n+w.items.length,0),5);
const frozen=d.occurrences(history,'2026-10-02','2026-10-02')[0];
history.completions=[{occurrenceKey:frozen.occurrenceKey,completed:true,snapshot:{...frozen,title:'冻结历史'}}];
assert.equal(d.occurrences(history,'2026-10-02','2026-10-02')[0].title,'冻结历史');
history.completions[0].completed=false;
assert.equal(d.occurrences(history,'2026-10-02','2026-10-02')[0].title,'阅读');
const resumed={...stopped,recurrence:{freq:'daily',interval:1,endType:'count',count:2},revisions:[stopped.revisions[0],{...stopped.revisions[1],recurrence:{freq:'daily',interval:1,endType:'count',count:2}}]};
assert.deepEqual(d.occurrences(make([resumed]),'2026-10-01','2026-10-10').map(o=>o.date),['2026-10-01','2026-10-02','2026-10-03','2026-10-04','2026-10-05','2026-10-06']);
const singleThenRepeated={...resumed,revisions:[{...stopped.revisions[0],recurrence:null},resumed.revisions[1]]};
assert.deepEqual(d.occurrences(make([singleThenRepeated]),'2026-10-01','2026-10-10').map(o=>o.date),['2026-10-01','2026-10-05','2026-10-06']);
console.log('Independent recurrence history, stop/resume, completion reversal and print expectations passed.');

const exceptionHistory = make([task]);
const original = d.makeOcc(task, task.startDate);
const movedDate = d.addDays(original.date, 1);
const cancel = {id: 'named', seriesId: task.id, originalDate: original.date, action: 'cancel'};
const override = {seriesId: task.id, originalDate: original.date, action: 'override',
  data: {...original, date: movedDate, title: '补课', points: 11}};
exceptionHistory.exceptions = [override, cancel];
assert.deepEqual(d.occurrences(exceptionHistory, original.date, original.date), []);
assert.deepEqual(d.occurrences(exceptionHistory, movedDate, movedDate), [{...override.data, recurring: true}]);
exceptionHistory.exceptions = [cancel, override];
assert.deepEqual(d.occurrences(exceptionHistory, original.date, movedDate), []);
console.log('Legacy same-day exceptions use the first stored record for both rescheduling and cancellation.');

// Only dates explicitly covered by a notice have a national badge.
{
  const { createHolidayCalendar } = require('../../frontend/parent/src/domain/calendar-holidays.ts')
  const day = createHolidayCalendar('lele')
  for (const [date, kind, name] of [
    ['2026-01-04', 'makeup', '元旦'],
    ['2026-02-15', 'break', '春节'],
    ['2026-02-16', 'holiday', '春节'],
    ['2026-09-20', 'makeup', '国庆节'],
    ['2026-09-25', 'holiday', '中秋节'],
    ['2027-01-01', 'holiday', '元旦'],
    ['2027-01-31', 'makeup', '春节'],
    ['2027-02-06', 'holiday', '春节'],
    ['2027-02-10', 'break', '春节'],
    ['2027-02-13', 'break', '春节'],
    ['2027-02-14', 'makeup', '春节'],
    ['2027-05-08', 'makeup', '劳动节'],
    ['2027-06-09', 'holiday', '端午节'],
    ['2027-10-09', 'makeup', '国庆节'],
  ]) assert.deepEqual(day(date).national, { kind, name }, date)
  for (const date of ['2026-12-31', '2027-02-15', '2027-02-20', '2027-02-21', '2099-01-03']) {
    assert.equal(day(date).national, null, date)
  }
  for (const [year, breaks, makeup] of [[2026, 20, 6], [2027, 16, 5]]) {
    const days = d.rangeDates(year + '-01-01', year + '-12-31').map(day)
    assert.equal(days.filter(x => x.national?.kind === 'holiday').length, 13)
    assert.equal(days.filter(x => x.national?.kind === 'break').length, breaks)
    assert.equal(days.filter(x => x.national?.kind === 'makeup').length, makeup)
    assert.equal(days.filter(x => !x.national).length, days.length - 13 - breaks - makeup)
  }

  // Future child-specific ranges must coexist with, never replace, national dates.
  const winter = { id: 'winter', childId: 'lele', name: '寒假', startDate: '2027-02-01', endDate: '2027-02-14' }
  const withWinter = createHolidayCalendar('lele', [winter])
  assert.deepEqual(withWinter('2027-01-31').custom, [])
  assert.deepEqual(withWinter('2027-02-01').custom, [winter])
  assert.deepEqual(withWinter('2027-02-14'), { national: day('2027-02-14').national, custom: [winter] })
  assert.deepEqual(withWinter('2027-02-15').custom, [])
  assert.deepEqual(createHolidayCalendar('other', [winter])('2027-02-06'), day('2027-02-06'))
  console.log('National holidays, unmarked weekends and independent child holiday ranges passed.')
}
