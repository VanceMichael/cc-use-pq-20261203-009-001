import { active, conflict, DeskError, expectRevision, find, insert, participants, refuse,
    type Actor,type Booking,type BookingCondition,type Lesson,type Minute,type State } from '../model.js';
import { eligibility } from '../program/eligibility.js';
import { overlapsLearner } from '../program/planner.js';
import { evaluateCondition, reviewConditions } from './conditions.js';
import { makeQuote, verifyPack } from './entitlements.js';
import { issueInvoice } from '../finance/billing.js';

export function flushExpired(state:State,now:Minute,only?:string) {
    const released=[];
    for (const row of Object.values(state.bookings)) {
        if (row.status!=='held' || row.condition!==undefined || row.expiresAt>now
            || (only!==undefined && row.lesson!==only)) {
            continue;
        }
        row.status='expired';
        row.endedAt=now;
        row.disposition='hold_expired';
        row.revision+=1;
        const lesson=find(state.lessons,row.lesson,'lesson');
        lesson.rosterRevision+=1;
        released.push(row.id);
    }
    return released;
}

function prepareCondition(state:State, lesson:Lesson, learnerId:string, basisId:string, now:Minute):BookingCondition {
    const basis=find(state.bookings,basisId,'booking');
    if (basis.learner!==learnerId) {
        refuse('condition_basis','衔接依据的前序学位须属于同一学员');
    }
    if (!active(basis,now)) {
        conflict('condition_basis_inactive','前序学位已失效，不能作为衔接依据');
    }
    const prior=find(state.lessons,basis.lesson,'lesson');
    if (prior.status==='closed' || prior.status==='cancelled' || prior.end<=now) {
        conflict('condition_basis_lesson','前序课次已结束或取消，不能作为衔接依据');
    }
    if (prior.start>=lesson.start) {
        refuse('condition_order','前序课程须先于本课程开始');
    }
    const declared=(lesson.product.prerequisites??[]).find(value=>value.product===prior.product.id);
    if (!declared) {
        refuse('condition_path','本课型未约定该前序课程作为达标路径');
    }
    if (declared.stage>=prior.product.stageLabels.length) {
        refuse('condition_stage','约定的前序教学阶段超出该课次大纲');
    }
    return {basis:basis.id,product:prior.product.id,stage:declared.stage,level:lesson.product.minimumLevel};
}

export function hold(state:State, id:string, lessonId:string, learnerId:string, pack:string|undefined,
    now:Minute, conditionalOn?:string) {
    const lesson=find(state.lessons,lessonId,'lesson');
    const learner=find(state.learners,learnerId,'learner');
    if (lesson.status!=='open' || lesson.start<=now) {
        conflict('enrollment_closed','课次已停止受理学位预约');
    }
    flushExpired(state,now,lessonId);
    reviewConditions(state,now);
    if (participants(state,lessonId,now).length>=lesson.seatCount) {
        conflict('lesson_full','当前可用学位不足');
    }
    if (overlapsLearner(state,learnerId,lesson,now)) {
        conflict('learner_overlap','学员已有全部或局部重叠的课程预约');
    }
    let condition:BookingCondition|undefined;
    let qualification;
    if (conditionalOn!==undefined) {
        condition=prepareCondition(state,lesson,learnerId,conditionalOn,now);
        try {
            eligibility(learner,lesson.product,lesson.start,lesson.end,now);
            refuse('condition_unneeded','学员当前已满足课型要求，请直接办理普通预约');
        } catch (error) {
            if (!(error instanceof DeskError) || error.code!=='required_level') {
                throw error;
            }
        }
        qualification=eligibility(learner,lesson.product,lesson.start,lesson.end,now,{skipLevel:true});
    } else {
        qualification=eligibility(learner,lesson.product,lesson.start,lesson.end,now);
    }
    const quote=makeQuote(state,lesson,learnerId,pack,now);
    const booking:Booking={
        id,lesson:lessonId,learner:learnerId,status:'held',createdAt:now,
        expiresAt:condition?lesson.start:Math.min(lesson.start,now+lesson.product.holdMinutes),
        eligibility:structuredClone(qualification),quote,revision:1,condition,
    };
    insert(state.bookings,id,booking);
    lesson.rosterRevision+=1;
    return booking;
}

export function confirmBooking(state:State,id:string,expected:number,now:Minute) {
    const booking=find(state.bookings,id,'booking');
    const lesson=find(state.lessons,booking.lesson,'lesson');
    expectRevision(booking.revision,expected);
    if (booking.status!=='held' || booking.expiresAt<=now || lesson.status!=='open' || now>=lesson.start) {
        conflict('hold_inactive','暂留学位已不可确认');
    }
    if (booking.condition) {
        const view=evaluateCondition(state,booking,now);
        if (view.state==='failed') {
            conflict('condition_failed','先修条件已不可能满足，该预留将被释放');
        }
        if (view.state!=='met') {
            conflict('condition_pending','先修条件尚未成立，暂不能确认学位');
        }
    }
    if (participants(state,lesson.id,now).length>lesson.seatCount) {
        conflict('lesson_full','场地容量不能兑现该预留');
    }
    if (overlapsLearner(state,booking.learner,lesson,now,booking.id)) {
        conflict('learner_overlap','学员还有同一时间的课程');
    }
    const learner=find(state.learners,booking.learner,'learner');
    const updated=eligibility(learner,lesson.product,lesson.start,lesson.end,now);
    if (booking.quote.pack) {
        verifyPack(state,booking.quote.pack,lesson,booking.learner,booking.quote.packUnits,now,booking.id);
    }
    booking.eligibility=structuredClone(updated);
    booking.status='enrolled';
    booking.confirmedAt=now;
    booking.revision+=1;
    lesson.rosterRevision+=1;
    return booking;
}

export function withdrawBooking(state:State,id:string,expected:number,reason:string, actor:Actor, now:Minute) {
    const booking=find(state.bookings,id,'booking');
    const lesson=find(state.lessons,booking.lesson,'lesson');
    expectRevision(booking.revision,expected);
    if (!active(booking,now) || lesson.status!=='open' || now>=lesson.start) {
        conflict('late_withdrawal','已停办、开课后的离场须由现场登记');
    }
    const bill=booking.status==='enrolled'
        ? issueInvoice(state,booking,'withdrawal',lesson.start-now<=booking.quote.lateMinutes
            ? booking.quote.lateBps : 0,actor,now)
        : undefined;
    booking.status='cancelled';
    booking.disposition=reason;
    booking.endedAt=now;
    booking.revision+=1;
    lesson.rosterRevision+=1;
    const conditionsReleased=reviewConditions(state,now);
    return {booking,invoice:bill,conditionsReleased};
}

export function cancelLesson(state:State,id:string,expected:number,reason:string,actor:Actor,now:Minute) {
    const lesson=find(state.lessons,id,'lesson');
    expectRevision(lesson.rosterRevision,expected);
    if (lesson.status!=='open' || (lesson.start<=now && now<lesson.end)) {
        conflict('cancel_after_start','班次授课期间不能按未开课取消，开课之后须登记实际交付和中断');
    }
    const affected=participants(state,id,now);
    const invoices=[];
    for (const entry of affected) {
        if (entry.status==='enrolled') {
            invoices.push(issueInvoice(state,entry,'operator',0,actor,now));
        }
        entry.status='cancelled';
        entry.disposition=reason;
        entry.endedAt=now;
        entry.revision+=1;
    }
    lesson.status='cancelled';
    lesson.cancellation=reason;
    lesson.closedAt=now;
    lesson.rosterRevision+=1;
    const conditionsReleased=reviewConditions(state,now);
    return {lesson,cancelled:affected.map(value=>value.id),invoices,conditionsReleased};
}
