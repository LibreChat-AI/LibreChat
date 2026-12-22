/**
 * How often a conditional write is tried when other requests change its row in between. A missed
 * attempt means that one of them went through, so the next one reads the row again. Not a setting:
 * such a row has few writers, the attempts follow each other at once, and a caller that still loses
 * repeats its request later, as it does after any other storage failure.
 */
export const CONTENTION_ATTEMPTS = 8;
