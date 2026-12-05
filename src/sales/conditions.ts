import {
    active, effectiveAssessments, find, levels,
    type Booking, type Minute, type State,
} from '../model.js';

export type ConditionState = 'pending' | 'met' | 'failed';

export interface ConditionView {
    state: ConditionState;
    reason: string;
    assessment?: string;
}

function qualifyingAssessment(state: State, booking: Booking, cutoff: Minute) {
    const lesson = find(state.lessons, booking.lesson, 'lesson');
    const learner = find(state.learners, booking.learner, 'learner');
    return effectiveAssessments(learner)
        .filter(value => value.track === lesson.product.track && value.at <= cutoff
            && levels.indexOf(value.level) >= levels.indexOf(lesson.product.minimumLevel))
        .sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))[0];
}

function stagesDelivered(state: State, basis: Booking, stage: number) {
    const record = state.field[basis.id];
    if (!record) {
        return false;
    }
    const mark = record.marks.find(value => value.stage === stage);
    return mark !== undefined && mark.units === 10000;
}

// A conditional hold is satisfied only by an actual qualifying assessment issued by an
// authorized coach. Complete teaching records alone never prove attainment, and a planned
// completion of the basis course never does either; records only decide whether the linked
// path is still alive once the basis lesson is over.
export function evaluateCondition(state: State, booking: Booking, now: Minute): ConditionView {
    const condition = booking.condition;
    const lesson = find(state.lessons, booking.lesson, 'lesson');
    if (!condition) {
        return { state: 'met', reason: 'not_conditional' };
    }
    const proof = qualifyingAssessment(state, booking, Math.min(now, lesson.start));
    if (proof) {
        return { state: 'met', reason: 'assessment_verified', assessment: proof.id };
    }
    if (now >= lesson.start) {
        return { state: 'failed', reason: 'lesson_starting' };
    }
    const basis = find(state.bookings, condition.basis, 'booking');
    if (!active(basis, now)) {
        return { state: 'failed', reason: 'basis_released' };
    }
    const prior = find(state.lessons, basis.lesson, 'lesson');
    if (prior.status === 'cancelled') {
        return { state: 'failed', reason: 'basis_cancelled' };
    }
    if (prior.status === 'closed') {
        return stagesDelivered(state, basis, condition.stage)
            ? { state: 'pending', reason: 'awaiting_assessment' }
            : { state: 'failed', reason: 'stages_incomplete' };
    }
    if (prior.status === 'open' && prior.end <= now) {
        return { state: 'failed', reason: 'basis_not_delivered' };
    }
    return { state: 'pending', reason: prior.status === 'running' ? 'delivery_running' : 'awaiting_delivery' };
}

export function describeCondition(state: State, booking: Booking, now: Minute) {
    const condition = booking.condition;
    if (!condition) {
        return undefined;
    }
    const basis = state.bookings[condition.basis];
    const view = booking.status === 'held' ? evaluateCondition(state, booking, now) : undefined;
    return {
        basis: condition.basis,
        basisLesson: basis?.lesson,
        product: condition.product,
        stage: condition.stage,
        level: condition.level,
        state: view?.state,
        reason: view?.reason,
        assessment: view?.assessment,
    };
}

// Releases conditional holds whose precondition can no longer be satisfied. Releasing one
// hold may break the basis of a downstream hold, so the sweep repeats until no more move.
export function reviewConditions(state: State, now: Minute, only?: string) {
    const released: string[] = [];
    for (;;) {
        const failed = Object.values(state.bookings).filter(booking => booking.status === 'held'
            && booking.condition !== undefined
            && (only === undefined || booking.lesson === only)
            && evaluateCondition(state, booking, now).state === 'failed');
        if (!failed.length) {
            return released;
        }
        for (const booking of failed) {
            booking.status = 'expired';
            booking.endedAt = now;
            booking.disposition = 'condition_failed';
            booking.revision += 1;
            find(state.lessons, booking.lesson, 'lesson').rosterRevision += 1;
            released.push(booking.id);
        }
    }
}
