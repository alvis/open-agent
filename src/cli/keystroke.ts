import { DELETE } from '#kernel/control-characters';

/** the first printable character, space; every character ordered below it is a C0 control */
const FIRST_PRINTABLE = ' ';

/**
 * accepts pasted printable characters while rejecting terminal control bytes
 * @param input raw Ink input chunk
 * @returns whether the chunk contains only printable characters
 */
export function isPrintableInput(input: string): boolean {
  // one character per code point, which orders below a space exactly when it is a C0 control
  return Array.from(input).every(
    (character) => character >= FIRST_PRINTABLE && character !== DELETE,
  );
}
