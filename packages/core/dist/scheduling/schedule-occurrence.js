/**
 * Schedule occurrence identity, enumeration and startup reconciliation.
 *
 * Issue #5763: a fixed-time periodic task whose original instant fell inside a
 * service restart left no trace — cron computes the NEXT fire time from the
 * restore instant, so the straddled occurrence is neither executed nor
 * recorded, and the existing failure/skip records only ever come from the
 * tick path. This module is the pure, I/O-free core of the ledger that makes
 * such occurrences queryable:
 *
 * - an occurrence is identified by `(taskId, scheduledFor)` where
 *   `scheduledFor` is the UTC instant of the cron fire time in the TASK's
 *   timezone (the zone is kept on the record so the instant can be re-derived
 *   and displayed with its offset);
 * - `enumerateOccurrences` walks cron forward over a lifecycle gap using the
 *   same `CronTime` the production CronJob uses (no timer is created);
 * - `reconcileStartup` compares that enumeration against what is already
 *   recorded. An occurrence is marked `missed` ONLY when both lifecycle
 *   boundaries are known (previous lifetime stopped before the instant, this
 *   lifetime started after it) and nothing records a fire; with a missing
 *   boundary the result is `unknown` with the gap reported — never silently
 *   promoted to a success or a definite failure;
 * - reconciliation is idempotent: a key already recorded is never registered
 *   again, so consecutive restarts do not duplicate one result.
 *
 * Persistence and the tick-path recording are layered on top of this module
 * (see the Scheduler wiring); nothing here reads or writes files.
 *
 * @module @disclaude/core/scheduling
 */
import { CronTime } from 'cron';
import { DEFAULT_TIMEZONE } from './scheduled-task.js';
/** Stable identity of an occurrence across restarts. */
export function occurrenceKey(taskId, scheduledFor) {
    return `${taskId}@${scheduledFor}`;
}
const definitionOf = (task) => task.timezone || DEFAULT_TIMEZONE;
/**
 * Upper bound on occurrences enumerated for one task over one gap. A
 * every-minute cron across a month-long outage would otherwise yield ~43k
 * records; the cut is reported, not hidden.
 */
export const MAX_ENUMERATED_OCCURRENCES = 5000;
/**
 * Enumerate the fire instants of `task` in the half-open interval
 * `(from, to]` — every instant after the previous lifetime stopped and no
 * later than this lifetime's start. Pure time arithmetic via `CronTime`; no
 * timer, job, agent or channel is touched.
 */
export function enumerateOccurrences(task, from, to) {
    const timezone = definitionOf(task);
    const occurrences = [];
    if (!(from.getTime() < to.getTime())) {
        return { occurrences, truncated: false };
    }
    let cronTime;
    try {
        cronTime = new CronTime(task.cron, timezone);
    }
    catch {
        return { occurrences, truncated: false, error: 'invalid-definition' };
    }
    // cron has one-second resolution: anything within `from`'s second is not
    // "after" it. +1ms lands in the next second, which CronTime normalizes.
    let cursor = new Date(from.getTime() + 1);
    while (occurrences.length < MAX_ENUMERATED_OCCURRENCES) {
        let next;
        let nextLocal;
        try {
            // Zone must be passed explicitly: `getNextDateFrom` walks in the system
            // zone otherwise. `sendAt()` does the same `setZone(this.timeZone)` before
            // walking, so this matches the production CronJob's next-fire arithmetic.
            const dateTime = cronTime.getNextDateFrom(cursor, timezone);
            next = dateTime.toJSDate();
            nextLocal = dateTime.toISO() ?? next.toISOString();
        }
        catch {
            // cron throws when no fire time exists within 8 years (e.g. a dated
            // one-shot that already passed) — that is an empty remainder, not an error.
            break;
        }
        if (next.getTime() > to.getTime()) {
            break;
        }
        occurrences.push({ scheduledFor: next.toISOString(), scheduledForLocal: nextLocal });
        cursor = new Date(next.getTime() + 1000);
    }
    return { occurrences, truncated: occurrences.length >= MAX_ENUMERATED_OCCURRENCES };
}
/**
 * Evidence code carried by every `missed` record. The instants are enumerated
 * under the task's CURRENT cron/timezone: if the definition (or its enabled
 * state) was edited during the lifecycle gap, the set of fire instants that
 * existed back then is not knowable from here — the record says so instead of
 * presenting the enumeration as exact.
 */
const MISSED_EVIDENCE = 'previous-lifetime-stopped-before-and-this-started-after-instant'
    + ' (enumerated under the current cron/timezone; definition changes during the gap are not knowable)';
/**
 * Startup reconciliation (Issue #5763): walk each enabled task over the
 * lifecycle gap and register only what is provable.
 *
 * - a recorded key is left untouched (idempotent across consecutive restarts);
 * - an unrecorded instant strictly between a known stop and a later start is
 *   `missed` — neither lifetime had a CronJob at that instant;
 * - without a known stop the gap is unbounded → `unknown`, reported as a gap;
 * - a record still `executing` from a previous lifetime is `unknown` (the
 *   run was interrupted; its real outcome is not recoverable here).
 *
 * Nothing here schedules a catch-up or re-executes business: the result is a
 * ledger entry for the read-only query, under the existing notification policy.
 */
export function reconcileStartup(input) {
    const now = input.now ?? new Date();
    const observedAt = now.toISOString();
    const startedAtMs = Date.parse(input.evidence.startedAt);
    const stoppedAtMs = input.evidence.previousStoppedAt === undefined
        ? NaN
        : Date.parse(input.evidence.previousStoppedAt);
    const additions = [];
    const interrupted = [];
    const gaps = [];
    for (const task of input.tasks) {
        if (!task.enabled) {
            continue;
        }
        const timezone = definitionOf(task);
        for (const record of input.records.values()) {
            if (record.taskId !== task.id || record.status !== 'executing') {
                continue;
            }
            if (Date.parse(record.observedAt) < startedAtMs) {
                interrupted.push({
                    ...record,
                    status: 'unknown',
                    evidence: 'previous-lifetime-ended-while-executing',
                    observedAt,
                });
            }
        }
        if (Number.isNaN(stoppedAtMs)) {
            gaps.push({ taskId: task.id, code: 'no-stop-evidence', detail: 'previous lifetime recorded no clean stop; straddled occurrences cannot be bounded' });
            continue;
        }
        if (stoppedAtMs >= startedAtMs) {
            gaps.push({ taskId: task.id, code: 'inconsistent-lifecycle-evidence', detail: `stop ${input.evidence.previousStoppedAt} not before start ${input.evidence.startedAt}` });
            continue;
        }
        const enumerated = enumerateOccurrences(task, new Date(stoppedAtMs), new Date(startedAtMs));
        if (enumerated.error) {
            gaps.push({ taskId: task.id, code: 'invalid-definition', detail: `cron "${task.cron}" or timezone "${timezone}" is invalid` });
            continue;
        }
        if (enumerated.truncated) {
            gaps.push({ taskId: task.id, code: 'occurrence-cap', detail: `gap yielded more than ${MAX_ENUMERATED_OCCURRENCES} occurrences; remainder not registered` });
        }
        for (const occurrence of enumerated.occurrences) {
            const key = occurrenceKey(task.id, occurrence.scheduledFor);
            if (input.records.has(key)) {
                continue;
            }
            additions.push({
                taskId: task.id,
                scheduledFor: occurrence.scheduledFor,
                scheduledForLocal: occurrence.scheduledForLocal,
                timezone,
                cron: task.cron,
                status: 'missed',
                delivery: 'not-applicable',
                evidence: MISSED_EVIDENCE,
                observedAt,
            });
        }
    }
    return { additions, interrupted, gaps };
}
/**
 * Read-only classification of ONE occurrence by task ID and original instant.
 * Returns the stored record when there is one, otherwise the honest derived
 * status: `pending` before the instant, `missed` when both lifecycle
 * boundaries bracket it, `unknown` otherwise.
 */
export function classifyOccurrence(lookup) {
    const now = lookup.now ?? new Date();
    const timezone = lookup.task ? definitionOf(lookup.task) : DEFAULT_TIMEZONE;
    const base = {
        taskId: lookup.taskId,
        scheduledFor: lookup.scheduledFor,
        scheduledForLocal: lookup.scheduledFor,
        timezone,
        cron: lookup.task?.cron ?? '',
        delivery: 'not-applicable',
        observedAt: now.toISOString(),
    };
    const key = occurrenceKey(lookup.taskId, lookup.scheduledFor);
    const recorded = lookup.records.get(key);
    if (recorded) {
        return Date.parse(recorded.observedAt) < Date.parse(lookup.evidence.startedAt) && recorded.status === 'executing'
            ? { ...recorded, status: 'unknown', evidence: 'previous-lifetime-ended-while-executing', observedAt: base.observedAt }
            : recorded;
    }
    const instantMs = Date.parse(lookup.scheduledFor);
    if (Number.isNaN(instantMs)) {
        return { ...base, status: 'unknown', evidence: 'scheduled-instant-unparseable' };
    }
    if (instantMs > now.getTime()) {
        return { ...base, status: 'pending', evidence: 'not-yet-due' };
    }
    const stoppedAtMs = lookup.evidence.previousStoppedAt === undefined ? NaN : Date.parse(lookup.evidence.previousStoppedAt);
    const startedAtMs = Date.parse(lookup.evidence.startedAt);
    if (!Number.isNaN(stoppedAtMs) && stoppedAtMs < instantMs && instantMs <= startedAtMs) {
        return { ...base, status: 'missed', evidence: MISSED_EVIDENCE };
    }
    if (instantMs > startedAtMs) {
        return { ...base, status: 'unknown', evidence: 'no-record-for-instant-inside-current-lifetime' };
    }
    return { ...base, status: 'unknown', evidence: 'no-record-and-no-clean-stop-boundary' };
}
