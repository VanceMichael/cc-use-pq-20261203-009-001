import assert from 'node:assert/strict';
import test from 'node:test';
import { day, fixture } from './support.js';

const intro={
    id:'p-intro',track:'ski',minimumAge:9,minimumLevel:'first',
    stageLabels:['认识','滑行'],stageWeights:[4000,6000],seatMaximum:8,perCoach:4,
    cashPrice:10000,packUnits:10,lateMinutes:30,lateBps:1000,noShowBps:2000,holdMinutes:30,
};
const found={...intro,id:'p-found',minimumLevel:'foundation',prerequisites:[{product:'p-intro',stage:1}]};
const turns={...intro,id:'p-turns',minimumLevel:'turns',prerequisites:[{product:'p-found',stage:1}]};

const l1={id:'L1',product:'p-intro',venue:'north',start:day+60,end:day+120,coaches:['lin'],seatCount:4};
const l2={id:'L2',product:'p-found',venue:'north',start:day+150,end:day+210,coaches:['lin'],seatCount:4};
const l3={id:'L3',product:'p-turns',venue:'north',start:day+240,end:day+300,coaches:['lin'],seatCount:4};

async function chain(app:Awaited<ReturnType<typeof fixture>>,learners=['new']) {
    await app.defaults(learners);
    await app.command('/products',{...intro,expected:0});
    await app.command('/products',{...found,expected:0});
    await app.command('/products',{...turns,expected:0});
    await app.command('/lessons',l1);
    await app.command('/lessons',l2);
    await app.command('/lessons',l3);
}

async function deliver(app:Awaited<ReturnType<typeof fixture>>,lesson:string,booking:string,
    start:number,mid1:number,mid2:number,end:number) {
    app.setTime(start);
    const opened=await app.openClass(lesson);
    await app.command('/field/bookings/'+booking+'/checkin',{expected:1},{role:'coach'});
    app.setTime(mid1);
    await app.stage(booking,2,0,10000);
    app.setTime(mid2);
    await app.stage(booking,3,1,10000);
    await app.resolve(booking,4,'taught');
    app.setTime(end);
    return app.command('/field/lessons/'+lesson+'/close',{expected:opened.lesson.rosterRevision},{role:'coach'});
}

test('条件预留占用名额与课包课时并可查，普通预约仍须已达标',async t=>{
    const app=await fixture(t);
    await chain(app);
    await app.sell('pk','new',100);
    await app.enroll('b1','new','L1','pk');
    const direct=await app.request('/bookings',{id:'bx',lesson:'L2',learner:'new'},{expected:422});
    assert.equal(direct.code,'required_level');
    const options=await app.query('/lessons/options?learner=new&from='+day+'&to='+(day+300));
    const target=options.options.find((row:{id:string})=>row.id==='L2');
    assert.equal(target.available,false);
    assert.deepEqual(target.problems,['required_level']);
    assert.deepEqual(target.conditional,[{basis:'b1',lesson:'L1',product:'p-intro',stage:1}]);
    const held=await app.command('/bookings',{id:'b2',lesson:'L2',learner:'new',pack:'pk',conditionalOn:'b1'});
    assert.equal(held.status,'held');
    assert.equal(held.expiresAt,day+150);
    assert.deepEqual(held.condition,{basis:'b1',product:'p-intro',stage:1,level:'foundation'});
    const roster=await app.query('/lessons/L2/roster');
    assert.equal(roster.vacant,3);
    assert.equal(roster.holding[0].conditional,true);
    assert.equal(roster.holding[0].conditionState,'pending');
    const pack=await app.query('/packs/pk');
    assert.equal(pack.balance.held,20);
    assert.deepEqual(pack.balance.commitments,[
        {booking:'b1',lesson:'L1',units:10},
        {booking:'b2',lesson:'L2',units:10,conditional:true},
    ]);
    const detail=await app.query('/bookings/b2');
    assert.equal(detail.condition.state,'pending');
    assert.equal(detail.condition.reason,'awaiting_delivery');
    assert.equal(detail.condition.basisLesson,'L1');
    const itinerary=await app.query('/learners/new/itinerary');
    assert.equal(itinerary.calendar.find((row:{booking:string})=>row.booking==='b2').condition.state,'pending');
});

test('授课记录齐全不等于评定达标，签发实际评定后预留才可确认',async t=>{
    const app=await fixture(t);
    await chain(app);
    await app.sell('pk','new',100);
    await app.enroll('b1','new','L1','pk');
    await app.command('/bookings',{id:'b2',lesson:'L2',learner:'new',pack:'pk',conditionalOn:'b1'});
    const closed=await deliver(app,'L1','b1',day+60,day+80,day+100,day+120);
    assert.equal(closed.invoices[0].units,10);
    assert.deepEqual(closed.conditionsReleased,[]);
    let detail=await app.query('/bookings/b2');
    assert.equal(detail.condition.state,'pending');
    assert.equal(detail.condition.reason,'awaiting_assessment');
    const early=await app.request('/bookings/b2/confirm',{expected:1},{expected:409});
    assert.equal(early.code,'condition_pending');
    await app.command('/learners/new/assessments',
        {id:'a1',track:'ski',level:'foundation',at:day+120,source:'L1 实评'},{role:'coach'});
    detail=await app.query('/bookings/b2');
    assert.equal(detail.condition.state,'met');
    assert.equal(detail.condition.assessment,'a1');
    const confirmed=await app.command('/bookings/b2/confirm',{expected:1});
    assert.equal(confirmed.status,'enrolled');
    assert.equal(confirmed.eligibility.assessment.id,'a1');
});

test('多条衔接一起考虑，第三堂不能凭计划中的完成转正',async t=>{
    const app=await fixture(t);
    await chain(app);
    await app.enroll('b1','new','L1');
    await app.command('/bookings',{id:'b2',lesson:'L2',learner:'new',conditionalOn:'b1'});
    await app.command('/bookings',{id:'b3',lesson:'L3',learner:'new',conditionalOn:'b2'});
    let blocked=await app.request('/bookings/b3/confirm',{expected:1},{expected:409});
    assert.equal(blocked.code,'condition_pending');
    await deliver(app,'L1','b1',day+60,day+80,day+100,day+120);
    blocked=await app.request('/bookings/b2/confirm',{expected:1},{expected:409});
    assert.equal(blocked.code,'condition_pending');
    await app.command('/learners/new/assessments',
        {id:'a1',track:'ski',level:'foundation',at:day+120,source:'L1 实评'},{role:'coach'});
    const confirmed=await app.command('/bookings/b2/confirm',{expected:1});
    assert.equal(confirmed.status,'enrolled');
    blocked=await app.request('/bookings/b3/confirm',{expected:1},{expected:409});
    assert.equal(blocked.code,'condition_pending');
    await deliver(app,'L2','b2',day+150,day+170,day+190,day+210);
    blocked=await app.request('/bookings/b3/confirm',{expected:1},{expected:409});
    assert.equal(blocked.code,'condition_pending');
    await app.command('/learners/new/assessments',
        {id:'a2',track:'ski',level:'turns',at:day+210,source:'L2 实评'},{role:'coach'});
    const final=await app.command('/bookings/b3/confirm',{expected:1});
    assert.equal(final.status,'enrolled');
});

test('前序失效逐级释放衔接预留，名额与课时交还，其他预约不受影响',async t=>{
    const app=await fixture(t);
    await chain(app,['new','keep']);
    await app.sell('pk','new',100);
    await app.enroll('b1','new','L1','pk');
    await app.command('/bookings',{id:'b2',lesson:'L2',learner:'new',pack:'pk',conditionalOn:'b1'});
    await app.command('/bookings',{id:'b3',lesson:'L3',learner:'new',conditionalOn:'b2'});
    await app.command('/learners/keep/assessments',
        {id:'ak',track:'ski',level:'independent',at:day,source:'以往考核'},{role:'coach'});
    await app.command('/bookings',{id:'kb',lesson:'L2',learner:'keep'});
    const withdrawn=await app.command('/bookings/b1/withdraw',{expected:2,reason:'学员改期'});
    assert.equal(withdrawn.invoice.recognized,0);
    assert.deepEqual([...withdrawn.conditionsReleased].sort(),['b2','b3']);
    const b2=await app.query('/bookings/b2');
    assert.equal(b2.booking.status,'expired');
    assert.equal(b2.booking.disposition,'condition_failed');
    assert.equal((await app.query('/bookings/b3')).booking.disposition,'condition_failed');
    const pack=await app.query('/packs/pk');
    assert.deepEqual([pack.balance.consumed,pack.balance.held,pack.balance.available],[0,0,100]);
    const roster=await app.query('/lessons/L2/roster');
    assert.equal(roster.vacant,3);
    assert.deepEqual(roster.holding.map((row:{booking:string})=>row.booking),['kb']);
    const confirmed=await app.command('/bookings/kb/confirm',{expected:1});
    assert.equal(confirmed.status,'enrolled');
});

test('前提来自另一项已核对评定时，前序课记录更正不取消资格',async t=>{
    const app=await fixture(t);
    await chain(app);
    await app.enroll('b1','new','L1');
    await app.command('/bookings',{id:'b2',lesson:'L2',learner:'new',conditionalOn:'b1'});
    await deliver(app,'L1','b1',day+60,day+80,day+100,day+120);
    await app.command('/learners/new/assessments',
        {id:'a1',track:'ski',level:'foundation',at:day+120,source:'L1 实评'},{role:'coach'});
    await app.command('/bookings/b2/confirm',{expected:1});
    await app.command('/bookings',{id:'b3',lesson:'L3',learner:'new',conditionalOn:'b2'});
    app.setTime(day+150);
    await app.openClass('L2');
    await app.command('/field/bookings/b2/checkin',{expected:1},{role:'coach'});
    app.setTime(day+170);
    await app.stage('b2',2,0,10000);
    app.setTime(day+190);
    await app.stage('b2',3,1,10000);
    await app.command('/learners/new/assessments',
        {id:'a2',track:'ski',level:'turns',at:day+190,source:'L2 实评'},{role:'coach'});
    let detail=await app.query('/bookings/b3');
    assert.equal(detail.condition.state,'met');
    const amended=await app.command('/field/bookings/b2/correct-stage',
        {expected:4,stage:1,units:5000,note:'复核完成量'},{role:'coach'});
    assert.equal(amended.previous.units,10000);
    detail=await app.query('/bookings/b3');
    assert.equal(detail.condition.state,'met');
    assert.equal(detail.condition.assessment,'a2');
    const confirmed=await app.command('/bookings/b3/confirm',{expected:1});
    assert.equal(confirmed.status,'enrolled');
});

test('评定更正使条件不再成立，确认与更正的先后只产生可解释结果',async t=>{
    const app=await fixture(t);
    await chain(app);
    await app.enroll('b1','new','L1');
    await app.command('/bookings',{id:'b2',lesson:'L2',learner:'new',conditionalOn:'b1'});
    await deliver(app,'L1','b1',day+60,day+80,day+100,day+120);
    await app.command('/learners/new/assessments',
        {id:'a1',track:'ski',level:'foundation',at:day+120,source:'L1 实评'},{role:'coach'});
    await app.command('/learners/new/assessments',
        {id:'a1c',track:'ski',level:'first',at:day+120,source:'复核后更正',supersedes:'a1'},{role:'coach'});
    const detail=await app.query('/bookings/b2');
    assert.equal(detail.condition.state,'pending');
    assert.equal(detail.condition.reason,'awaiting_assessment');
    const blocked=await app.request('/bookings/b2/confirm',{expected:1},{expected:409});
    assert.equal(blocked.code,'condition_pending');
    app.setTime(day+150);
    const swept=await app.command('/maintenance/expire-holds',{});
    assert.deepEqual(swept.conditionsReleased,['b2']);
    const after=await app.query('/bookings/b2');
    assert.equal(after.booking.status,'expired');
    assert.equal(after.booking.disposition,'condition_failed');
    assert.equal((await app.query('/lessons/L2/roster')).vacant,4);
});

test('确认在先更正在后不倒改学位，开课按实际签到与交付处理',async t=>{
    const app=await fixture(t);
    await chain(app);
    await app.sell('pk','new',100);
    await app.enroll('b1','new','L1','pk');
    await app.command('/bookings',{id:'b2',lesson:'L2',learner:'new',pack:'pk',conditionalOn:'b1'});
    await deliver(app,'L1','b1',day+60,day+80,day+100,day+120);
    await app.command('/learners/new/assessments',
        {id:'a1',track:'ski',level:'foundation',at:day+120,source:'L1 实评'},{role:'coach'});
    await app.command('/bookings/b2/confirm',{expected:1});
    await app.command('/learners/new/assessments',
        {id:'a1c',track:'ski',level:'first',at:day+120,source:'复核更正',supersedes:'a1'},{role:'coach'});
    assert.equal((await app.query('/bookings/b2')).booking.status,'enrolled');
    app.setTime(day+150);
    const opened=await app.openClass('L2');
    const denied=await app.request('/field/bookings/b2/checkin',{expected:1},{role:'coach',expected:422});
    assert.equal(denied.code,'required_level');
    await app.resolve('b2',1,'excused');
    app.setTime(day+210);
    const closed=await app.command('/field/lessons/L2/close',
        {expected:opened.lesson.rosterRevision},{role:'coach'});
    assert.equal(closed.invoices[0].reason,'teaching');
    assert.equal(closed.invoices[0].units,0);
    const pack=await app.query('/packs/pk');
    assert.equal(pack.balance.consumed,10);
    assert.equal((await app.query('/finance/reconcile','finance')).ok,true);
});

test('财务可分清已交付课时、条件未成释放与主动退出费用',async t=>{
    const app=await fixture(t);
    await chain(app,['new','walk']);
    await app.sell('pk','new',100);
    await app.enroll('b1','new','L1','pk');
    await app.command('/bookings',{id:'b2',lesson:'L2',learner:'new',pack:'pk',conditionalOn:'b1'});
    await app.enroll('w1','walk','L1');
    app.setTime(day+50);
    const withdrawn=await app.command('/bookings/w1/withdraw',{expected:2,reason:'临时改期'});
    assert.equal(withdrawn.invoice.recognized,1000);
    assert.equal(withdrawn.invoice.cash,1000);
    await deliver(app,'L1','b1',day+60,day+80,day+100,day+120);
    app.setTime(day+150);
    const swept=await app.command('/maintenance/expire-holds',{});
    assert.deepEqual(swept.conditionsReleased,['b2']);
    const first=await app.query('/lessons/L1/charges','finance');
    const rows=Object.fromEntries(first.rows.map((row:{booking:string})=>[row.booking,row]));
    assert.equal(rows.b1.reason,'stage');
    assert.equal(rows.b1.units,10);
    assert.equal(rows.w1.reason,'withdrawal');
    assert.equal(rows.w1.invoiced,1000);
    assert.equal(rows.w1.disposition,'临时改期');
    const second=await app.query('/lessons/L2/charges','finance');
    const released=second.rows.find((row:{booking:string})=>row.booking==='b2');
    assert.equal(released.enrollment,'expired');
    assert.equal(released.disposition,'condition_failed');
    assert.equal(released.invoiced,0);
    assert.equal(released.units,0);
    const pack=await app.query('/packs/pk');
    assert.deepEqual([pack.balance.consumed,pack.balance.held,pack.balance.available],[10,0,90]);
    assert.equal((await app.query('/finance/reconcile','finance')).ok,true);
});

test('前序约定与衔接办理须通过校验',async t=>{
    const app=await fixture(t);
    await app.defaults(['new','other']);
    await app.command('/products',{...intro,expected:0});
    const self=await app.request('/products',
        {...found,expected:0,prerequisites:[{product:'p-found',stage:1}]},{expected:422});
    assert.equal(self.code,'prerequisite_self');
    const unknown=await app.request('/products',
        {...found,expected:0,prerequisites:[{product:'p-none',stage:0}]},{expected:404});
    assert.equal(unknown.code,'missing_product');
    const level=await app.request('/products',
        {...intro,id:'p-again',expected:0,prerequisites:[{product:'p-intro',stage:1}]},{expected:422});
    assert.equal(level.code,'prerequisite_level');
    const stage=await app.request('/products',
        {...found,expected:0,prerequisites:[{product:'p-intro',stage:2}]},{expected:422});
    assert.equal(stage.code,'prerequisite_stage');
    await app.command('/products',{...intro,id:'p-board',track:'board',expected:0});
    const track=await app.request('/products',{...found,id:'p-found-b',track:'board',expected:0,
        prerequisites:[{product:'p-intro',stage:1}]},{expected:422});
    assert.equal(track.code,'prerequisite_track');
    await app.command('/products',{...found,expected:0});
    await app.command('/lessons',l1);
    await app.command('/lessons',l2);
    await app.command('/lessons',{id:'L0',product:'ski',venue:'south',
        start:day+10,end:day+50,coaches:['song'],seatCount:2});
    await app.enroll('b1','new','L1');
    await app.enroll('o1','other','L1');
    await app.enroll('b0','new','L0');
    const other=await app.request('/bookings',{id:'x1',lesson:'L2',learner:'new',conditionalOn:'o1'},{expected:422});
    assert.equal(other.code,'condition_basis');
    const missing=await app.request('/bookings',{id:'x2',lesson:'L2',learner:'new',conditionalOn:'none'},{expected:404});
    assert.equal(missing.code,'missing_booking');
    const path=await app.request('/bookings',{id:'x3',lesson:'L2',learner:'new',conditionalOn:'b0'},{expected:422});
    assert.equal(path.code,'condition_path');
    const order=await app.request('/bookings',{id:'x4',lesson:'L0',learner:'other',conditionalOn:'o1'},{expected:422});
    assert.equal(order.code,'condition_order');
    await app.command('/learners/new/assessments',
        {id:'a9',track:'ski',level:'foundation',at:day,source:'以往考核'},{role:'coach'});
    const unneeded=await app.request('/bookings',{id:'x5',lesson:'L2',learner:'new',conditionalOn:'b1'},{expected:422});
    assert.equal(unneeded.code,'condition_unneeded');
    const normal=await app.command('/bookings',{id:'x6',lesson:'L2',learner:'new'});
    assert.equal(normal.status,'held');
    assert.equal(normal.condition,undefined);
    assert.equal(normal.expiresAt,day+30);
    await app.command('/bookings/b1/withdraw',{expected:2,reason:'改期'});
    await app.command('/bookings/o1/withdraw',{expected:2,reason:'改期'});
    const inactive=await app.request('/bookings',{id:'x7',lesson:'L2',learner:'other',conditionalOn:'o1'},{expected:409});
    assert.equal(inactive.code,'condition_basis_inactive');
});

test('前序课未开班即过时，衔接预留按不可能满足释放',async t=>{
    const app=await fixture(t);
    await chain(app);
    await app.enroll('b1','new','L1');
    await app.command('/bookings',{id:'b2',lesson:'L2',learner:'new',conditionalOn:'b1'});
    app.setTime(day+121);
    const detail=await app.query('/bookings/b2');
    assert.equal(detail.condition.state,'failed');
    assert.equal(detail.condition.reason,'basis_not_delivered');
    const swept=await app.command('/maintenance/expire-holds',{});
    assert.deepEqual(swept.conditionsReleased,['b2']);
    assert.equal((await app.query('/bookings/b2')).booking.disposition,'condition_failed');
    assert.equal((await app.query('/lessons/L2/roster')).vacant,4);
});

test('评定更正须指向本人有效评定且保持板种',async t=>{
    const app=await fixture(t);
    await chain(app);
    await app.command('/learners/new/assessments',
        {id:'a1',track:'ski',level:'foundation',at:day,source:'初始'},{role:'coach'});
    const missing=await app.request('/learners/new/assessments',
        {id:'a2',track:'ski',level:'first',at:day,source:'更正',supersedes:'none'},{role:'coach',expected:422});
    assert.equal(missing.code,'assessment_missing');
    const track=await app.request('/learners/new/assessments',
        {id:'a3',track:'board',level:'first',at:day,source:'更正',supersedes:'a1'},{role:'coach',expected:422});
    assert.equal(track.code,'assessment_track');
    await app.command('/learners/new/assessments',
        {id:'a4',track:'ski',level:'first',at:day,source:'复核更正',supersedes:'a1'},{role:'coach'});
    const again=await app.request('/learners/new/assessments',
        {id:'a5',track:'ski',level:'first',at:day,source:'再更正',supersedes:'a1'},{role:'coach',expected:409});
    assert.equal(again.code,'assessment_corrected');
    assert.equal((await app.query('/learners/new')).assessments.length,2);
});
