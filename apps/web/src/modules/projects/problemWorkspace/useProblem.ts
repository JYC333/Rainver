import { useCallback, useEffect, useRef, useState } from 'react';
import { inquiryApi } from '../../../api/client';
import type { InquiryThreadDetail } from '../../../types/api';
import { useSpace } from '../../../contexts/SpaceContext';
import { sessionEpoch } from '../../../lib/sessionResidue';
import { errMsg } from '../../../lib/utils';
export type ProblemProjection = Awaited<ReturnType<typeof inquiryApi.problem>>;
export function useProblem(project: string, thread: string | null) {
    const { activeSpaceId } = useSpace(), key = `${activeSpaceId}:${project}:${thread}`, current = useRef(key);
    current.current = key;
    const readSequence = useRef(0);
    const appliedSequence = useRef(0);
    const [state, setState] = useState<{
        key: string;
        detail: InquiryThreadDetail | null;
        projection: ProblemProjection | null;
        error: string | null;
        loading: boolean;
    }>({ key: '', detail: null, projection: null, error: null, loading: true });
    const refresh = useCallback(async (quiet=false, signal?: AbortSignal) => {
        if (current.current !== key) return;
        const sequence = ++readSequence.current;
        const session = sessionEpoch();
        // An explicit refresh can follow a write. Earlier reads cannot confirm it.
        if (!quiet) appliedSequence.current = sequence - 1;
        if (!thread) {
            setState({ key, detail: null, projection: null, error: null, loading: false });
            return;
        }
        if(!quiet)setState(s => s.key === key ? { ...s, loading: true } : { key, detail: null, projection: null, error: null, loading: true });
        const isCurrent = () => !signal?.aborted && current.current === key
            && sequence > appliedSequence.current && sessionEpoch() === session;
        const observeRefusal = (reason: unknown): never => {
            const status = (reason as { status?: number } | null)?.status;
            if ((status === 401 || status === 403 || status === 404) && isCurrent()) {
                appliedSequence.current = readSequence.current;
                setState({ key, detail: null, projection: null, error: errMsg(reason), loading: false });
            }
            throw reason;
        };
        const options = signal ? { signal } : undefined;
        const [d, p] = await Promise.allSettled([
            inquiryApi.getThread(project, thread, options).catch(observeRefusal),
            inquiryApi.problem(project, thread, undefined, options).catch(observeRefusal),
        ]);
        if (!isCurrent()) return;
        const failure = d.status === 'rejected' ? d : p.status === 'rejected' ? p : null;
        if (quiet && failure) return;

        appliedSequence.current = sequence;
        setState({
            key,
            detail: d.status === 'fulfilled' ? d.value : null,
            projection: p.status === 'fulfilled' ? p.value : null,
            error: failure ? errMsg(failure.reason) : null,
            loading: false,
        });
    }, [key, project, thread]);
    useEffect(() => {
        void refresh();
        return () => { appliedSequence.current = readSequence.current; };
    }, [refresh]);
    return { ...(state.key === key ? state : { detail: null, projection: null, error: null, loading: true }), refresh };
}
export const problemToken = (p: ProblemProjection) => ({ method_version: 'problem_solving.v1' as const, expected_version: p.version, expected_revision: p.revision, idempotency_key: crypto.randomUUID() });
