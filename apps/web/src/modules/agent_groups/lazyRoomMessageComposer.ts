import { lazyPart } from '../../core/lazyPart'

// The rich-text editor is large and nobody types before reading: messages show
// first and the editor takes its place in the composer frame when it arrives.
export const RoomMessageComposer = lazyPart(() => import('./RoomMessageComposer').then(module => module.RoomMessageComposer))
