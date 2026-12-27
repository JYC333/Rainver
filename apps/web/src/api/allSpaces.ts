import type { AllSpacesList, AllSpacesListPage, AllSpacesReadingPage, AllSpacesReadingQuery } from '@rainver/protocol'
import { get, pageQuery, type RequestOptions } from './transport'

/**
 * The signed-in person's lists over every Space they belong to. No browsed or
 * preferred Space is sent: each row names its own `space_id`, and whatever is
 * done with a row names that Space again.
 */
export const allSpacesApi = {
  list: <Row>(list: AllSpacesList, params: Record<string, string | number | undefined> = {}, options: RequestOptions = {}) =>
    get<AllSpacesListPage<Row>>(`/me/lists/${list}?${pageQuery(params)}`, { ...options, includeSpaceContext: false }),
  reading: (query: AllSpacesReadingQuery = {}, options: RequestOptions = {}) =>
    get<AllSpacesReadingPage>(`/me/reading?${pageQuery(query)}`, { ...options, includeSpaceContext: false }),
}
