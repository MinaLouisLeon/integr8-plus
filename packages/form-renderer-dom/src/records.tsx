import type { RecordReference } from '@integr8/form-engine';
import { createContext, type ReactNode, useContext } from 'react';

/** The records a job or customer question picks from. */
export type RecordKind = 'job' | 'customer';

/**
 * How the renderer finds the company's jobs and customers, supplied by the
 * app (like {@link MediaAdapter}): the renderer knows nothing of the API. Given
 * through context rather than a prop, so it reaches questions inside repeating
 * sections without every layer passing it on. Without one, a job or customer
 * question says its list cannot be loaded.
 */
export interface RecordAdapter {
  /** Up to a page of matches for what was typed (empty: the most likely ones first). */
  search(kind: RecordKind, text: string, signal: AbortSignal): Promise<RecordReference[]>;
}

const RecordContext = createContext<RecordAdapter | undefined>(undefined);

export function RecordsProvider({
  adapter,
  children,
}: {
  adapter: RecordAdapter | undefined;
  children: ReactNode;
}) {
  return <RecordContext.Provider value={adapter}>{children}</RecordContext.Provider>;
}

export function useRecordAdapter(): RecordAdapter | undefined {
  return useContext(RecordContext);
}
