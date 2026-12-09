import { describe, expect, it } from 'vitest';

import { isPrintableInput } from '#cli/keystroke';

describe('fn:isPrintableInput', () => {
  it('should accept pasted Unicode text and reject embedded terminal control bytes', () => {
    const accepted = ['', 'printable text', 'café 😀 漢字'].map(
      isPrintableInput,
    );
    const rejected = [
      '\u{1B}[31msecret',
      'line\nfeed',
      '\u{7F}',
      'nul\0byte',
    ].map(isPrintableInput);

    expect({ accepted, rejected }).toEqual({
      accepted: [true, true, true],
      rejected: [false, false, false, false],
    });
  });
});
