/**
 * The phone density of UI_STYLE_GUIDE: a filled button looks 32px tall inside a
 * target that is really 44px. The spare height is a transparent border the
 * background does not paint, so the whole element takes the tap and the focus
 * outline. An outlined button loses its border there and reads as text.
 */
export const phoneCompact = 'max-md:min-h-[44px] max-md:min-w-[44px] max-md:rounded-[10px/16px] max-md:border-x-0 max-md:border-y-[6px] max-md:border-solid max-md:border-transparent max-md:bg-clip-padding max-md:hover:border-transparent'
