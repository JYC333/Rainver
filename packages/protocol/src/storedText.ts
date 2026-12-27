import { z } from "zod";

/** U+0000 and half of a surrogate pair: PostgreSQL refuses the first in `text` and both in `jsonb`. */
const UNSTORABLE = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** `text`, and what it accepts can be stored. */
export const storable = <T extends z.ZodType<string, z.ZodTypeDef, string>>(text: T) =>
  text.refine((value) => !UNSTORABLE.test(value), { message: "Text holds a character that cannot be stored" });

/** Text of at most `max` UTF-16 units that can be stored. */
export const storedText = (max: number) => storable(z.string().max(max));
