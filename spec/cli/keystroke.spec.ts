import { describe, expect, it } from 'vitest';

import { isPrintableInput } from '#cli/keystroke';

import { DELETE, ESCAPE } from '../fixtures/control-characters';

describe('fn:isPrintableInput', () => {
  it('should accept pasted Unicode text and reject embedded terminal control bytes', () => {
    const accepted = ['', 'printable text', 'café 😀 漢字'].map(
      isPrintableInput,
    );
    const rejected = [
      `${ESCAPE}[31msecret`,
      'line\nfeed',
      DELETE,
      'nul\0byte',
    ].map(isPrintableInput);

    expect({ accepted, rejected }).toEqual({
      accepted: [true, true, true],
      rejected: [false, false, false, false],
    });
  });
});
