import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Opportunity } from '../../discovery';
import type { UI } from './viewKit';

type Observations = ReadonlyMap<string, readonly Pick<Opportunity, 'id' | 'title'>[]>;

/** Only the entry snapshot can be acknowledged. Each attempt rechecks the same visible results. */
export function useViewedSearchAlerts(capture: UI['captureViewAlerts'], observations: Observations | undefined, filter: string, items: Opportunity[] | undefined) {
  const [captureOnEntry] = useState(() => capture);
  const [visit, setVisit] = useState<Awaited<ReturnType<NonNullable<typeof capture>>>>();
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const inFlight = useRef<Promise<boolean> | undefined>(undefined);
  useEffect(() => {
    if (!captureOnEntry) return;
    const controller = new AbortController();
    void captureOnEntry(controller.signal).then(confirm => {
      if (!controller.signal.aborted) setVisit(() => confirm);
    }).catch(() => { /* Leave the snapshot for a later visit. */ });
    return () => controller.abort();
  }, [captureOnEntry]);

  useLayoutEffect(() => {
    if (!element || !visit || !observations?.size) return;
    let active = true;
    let visibilityGeneration = 0;
    let retry: number | undefined;
    let canRetry = true;
    const visible = new Set<Element>();
    const seen = new Set<Element>();
    const rows = Array.from(element.querySelectorAll<HTMLElement>('[data-opportunity-id]'));
    const isVisible = () => active && element.isConnected && document.visibilityState === 'visible';
    const check = () => {
      if (!isVisible() || !visible.size) return;
      visible.forEach(row => seen.add(row));
      if (inFlight.current) return;
      const generation = visibilityGeneration;
      const attempt = visit((search, titles) => {
        if (!isVisible() || generation !== visibilityGeneration) return false;
        const candidates = observations.get(search);
        if (!candidates?.length || !titles.length) return false;
        const matched = titles.map(title => {
          const ids = new Set(candidates.filter(item => item.title === title).map(item => item.id));
          if (ids.size !== 1) return [];
          return rows.filter(row => row.isConnected && row.getClientRects().length > 0
            && getComputedStyle(row).visibility === 'visible' && row.dataset.opportunityTitle === title
            && ids.has(row.dataset.opportunityId ?? ''));
        });
        return matched.every(group => group.some(row => seen.has(row)))
          && matched.some(group => group.some(row => visible.has(row)
            && row.getBoundingClientRect().bottom > 0 && row.getBoundingClientRect().top < window.innerHeight));
      }).catch(() => true);
      inFlight.current = attempt;
      void attempt.then(shouldRetry => {
        inFlight.current = undefined;
        if (active && shouldRetry && canRetry) {
          canRetry = false;
          retry = window.setTimeout(check, 1000);
        }
      });
    };
    const wake = () => {
      canRetry = true;
      window.clearTimeout(retry);
      const pending = inFlight.current;
      if (pending) void pending.then(check);
      else check();
    };
    const visibilityChanged = () => {
      ++visibilityGeneration;
      wake();
    };
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting && entry.intersectionRect.height > 0) visible.add(entry.target);
        else visible.delete(entry.target);
      }
      wake();
    });
    rows.forEach(row => observer.observe(row));
    document.addEventListener('visibilitychange', visibilityChanged);
    window.addEventListener('focus', wake);
    return () => {
      active = false;
      window.clearTimeout(retry);
      observer.disconnect();
      document.removeEventListener('visibilitychange', visibilityChanged);
      window.removeEventListener('focus', wake);
    };
  }, [element, filter, items, observations, visit]);
  return setElement;
}
