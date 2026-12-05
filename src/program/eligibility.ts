import {
    conflict, effectiveAssessments, find, insert, levels, refuse,
    type Actor, type Assessment, type Consent, type Eligibility, type Learner, type Minute,
    type Product, type State,
} from '../model.js';
import { reviewConditions } from '../sales/conditions.js';

function ageOn(birth: string, at: Minute) {
    // Dates reflect the teaching desk's local UTC+8 day.
    const day = new Date((at + 8 * 60) * 60000).toISOString().slice(0,10);
    let years = Number(day.slice(0,4)) - Number(birth.slice(0,4));
    if (day.slice(5) < birth.slice(5)) {
        years -= 1;
    }
    return years;
}

export function registerLearner(state: State, id: string, name: string, birth: string, now: Minute): Learner {
    if (ageOn(birth,now) < 0 || ageOn(birth,now) > 110) {
        refuse('age', '出生日期超出办理范围');
    }
    return insert(state.learners,id,{id,name,birth,assessments:[],consents:[]});
}

export function recordAssessment(state: State, learnerId: string, entry: Omit<Assessment,'coach'>,
    actor: Actor, now: Minute) {
    if (entry.at > now) {
        refuse('assessment_time', '评定时间不能晚于当前时间');
    }
    const learner = find(state.learners,learnerId,'learner');
    const coach = find(state.coaches,actor.id,'coach');
    if (!coach.endorsements.includes(entry.track) || levels.indexOf(coach.highest) < levels.indexOf(entry.level)) {
        refuse('assessment_authority','教练不能为此板种或等级签发记录');
    }
    const corrected = new Set(learner.assessments.map(value => value.supersedes)
        .filter((id): id is string => id !== undefined));
    if (entry.supersedes !== undefined) {
        const original = learner.assessments.find(value => value.id === entry.supersedes);
        if (!original) {
            refuse('assessment_missing','找不到待更正的评定');
        }
        if (corrected.has(original.id)) {
            conflict('assessment_corrected','该评定已有更正记录');
        }
        if (original.track !== entry.track) {
            refuse('assessment_track','更正评定须保持原有板种');
        }
        corrected.add(original.id);
    }
    if (learner.assessments.some(value => value.id === entry.id
        || value.track === entry.track && value.at === entry.at && !corrected.has(value.id))) {
        conflict('assessment_conflict','同一评定编号或同板种同一时间已有记录');
    }
    const stored = { ...entry,coach:actor.id };
    learner.assessments.push(stored);
    if (stored.supersedes !== undefined) {
        // A correction can break a precondition that rested on the original assessment.
        reviewConditions(state,now);
    }
    return stored;
}

export function addConsent(state: State, learnerId: string, value: Consent, now: Minute) {
    const learner = find(state.learners,learnerId,'learner');
    if (value.until <= value.from || value.until <= now) {
        refuse('consent_window','同意授权期限需要覆盖未来的有效课程');
    }
    if (learner.consents.some(entry => entry.id === value.id)) {
        conflict('consent_id','授权编号已使用');
    }
    learner.consents.push(value);
    return value;
}

export function revokeConsent(state: State, learnerId: string, id: string, guardian: string, now: Minute) {
    const learner = find(state.learners,learnerId,'learner');
    const value = learner.consents.find(item => item.id === id);
    if (!value || value.guardian !== guardian) {
        refuse('consent_guardian','找不到由该监护人签发的授权');
    }
    if (value.revokedAt !== undefined) {
        conflict('consent_revoked','授权已经撤回');
    }
    value.revokedAt = now;
    return value;
}

export function eligibility(
    learner: Learner, product: Product, start: Minute, end: Minute, now: Minute,
    options?: { skipLevel?: boolean },
): Eligibility {
    const age = ageOn(learner.birth,start);
    if (age < product.minimumAge) {
        refuse('minimum_age','学员未达到课型最低年龄');
    }
    const assessments = effectiveAssessments(learner)
        .filter(value => value.track === product.track && value.at <= Math.min(now,start));
    const assessment = assessments.sort((a,b) => b.at - a.at)[0];
    if (!options?.skipLevel
        && levels.indexOf(assessment?.level ?? 'first') < levels.indexOf(product.minimumLevel)) {
        refuse('required_level','当前有效的同板种水平记录未达到课型要求');
    }
    if (age >= 18) {
        return {age,assessment};
    }
    const consent = learner.consents.filter(value => value.from <= start && value.until >= end
        && value.revokedAt === undefined)
        .sort((a,b) => b.until - a.until || a.id.localeCompare(b.id))[0];
    if (!consent) {
        refuse('guardian_required','未成年学员需要覆盖本节课程的有效监护授权');
    }
    return {age,assessment,consent};
}

export function profile(state: State, learnerId: string) {
    const learner = find(state.learners,learnerId,'learner');
    return {
        ...learner,
        assessments:[...learner.assessments].sort((a,b) => b.at - a.at || a.id.localeCompare(b.id)),
        consents:[...learner.consents].sort((a,b) => b.from - a.from || a.id.localeCompare(b.id)),
    };
}
