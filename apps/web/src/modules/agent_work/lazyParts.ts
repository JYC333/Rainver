import { lazyPart } from '../../core/lazyPart'
import { RoomMessageComposer } from '../agent_groups/lazyRoomMessageComposer'

// The list shows without any of these; opening a work shows one of them.
export const WorkConversation = lazyPart(() => import('./WorkConversation').then(module => module.WorkConversation))
export const SessionConversation = lazyPart(() => import('./WorkConversation').then(module => module.SessionConversation))
/** A Turn's Markdown and tool views, needed only once a work has a result to show. */
export const WorkRun = lazyPart(() => import('./WorkRun').then(module => module.WorkRun))

/** The code a work with (`talks`) or without a conversation is shown by. */
export const preloadParts = (talks: boolean) => Promise.all((talks ? [WorkConversation, RoomMessageComposer] : [WorkRun]).map(part => part.preload()))
/** The code of a conversation that is not a work of its own. */
export const preloadSession = () => Promise.all([SessionConversation.preload(), RoomMessageComposer.preload()])
/** The code of whatever opening a row of the list can show. */
export const preloadWork = () => Promise.all([preloadParts(true), preloadParts(false), preloadSession()])
