import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
/** The only failure details the REST layer may reflect: constant host
 * messages about why a request was not admitted, never channel or SDK errors. */
export class TaskQuestionRequestError extends Error {
    status;
    reason;
    constructor(status, reason, message) {
        super(message);
        this.status = status;
        this.reason = reason;
        this.name = 'TaskQuestionRequestError';
    }
}
const text = (value, max) => typeof value === 'string' && !!value.trim() && value.length <= max;
const optionalText = (value) => value === undefined || text(value, 512);
export function isTaskQuestionAskRequest(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const r = value;
    return ['chatId', 'actorId', 'sourceMessageId'].every(key => text(r[key], 512)) &&
        text(r.projectRoot, 4096) && isAbsolute(r.projectRoot) && text(r.question, 16000) &&
        (r.goalId === undefined || text(r.goalId, 512)) && optionalText(r.threadRootId) &&
        (r.replyRootId === undefined || r.replyRootId === null || text(r.replyRootId, 512));
}
/** Host side of the REST ask entry: bind the question to the live Goal turn
 * first, then hand only the bound question (taskKey = the Goal id chosen by the
 * trusted binding) to the channel. The question id is generated here, so a
 * caller can neither choose nor reuse another question's id. */
export function createTaskQuestionHostHandlers(options) {
    const { goalExecution, resolveChannel } = options;
    return {
        async ask(request) {
            const question = {
                id: randomUUID(),
                // A placeholder until the trusted binding replaces it with the Goal id.
                taskKey: request.goalId ?? 'pending-bind',
                question: request.question,
                chatId: request.chatId,
                actorId: request.actorId,
                sourceMessageId: request.sourceMessageId,
                projectRoot: request.projectRoot,
                ...(request.threadRootId !== undefined ? { threadRootId: request.threadRootId } : {}),
                ...(request.replyRootId !== undefined ? { replyRootId: request.replyRootId } : {}),
            };
            let bound;
            try {
                bound = await goalExecution.bindTaskQuestion(question, request.goalId);
            }
            catch {
                // One constant sentence for every bind refusal (no live binding,
                // Goal paused/stopped/changed, policy denied): the host messages may
                // carry store paths, so the REST layer never reflects them.
                throw new TaskQuestionRequestError(409, 'rejected', 'No live Goal turn of this user and Project admits this task question');
            }
            const channel = resolveChannel(request.chatId);
            if (!channel) {
                throw new TaskQuestionRequestError(503, 'unavailable', 'Task questions require the running Feishu channel of this chat');
            }
            return channel.requestTaskQuestion(bound);
        },
    };
}
