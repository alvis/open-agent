// the bytes terminals send and receive, stated here apart from the source
// constants so a spec never takes its expected value from the code it checks

export const CTRL_A = '\u{1}';
export const CTRL_B = '\u{2}';
export const CTRL_C = '\u{3}';
export const CTRL_D = '\u{4}';
export const CTRL_E = '\u{5}';
export const CTRL_F = '\u{6}';
export const CTRL_X = '\u{18}';
export const BELL = '\u{7}';
export const BACKSPACE = '\u{8}';
export const ESCAPE = '\u{1B}';
export const DELETE = '\u{7F}';
/** the single-character C1 control sequence introducer */
export const CSI = '\u{9B}';

export const ARROW_UP = `${ESCAPE}[A`;
export const ARROW_DOWN = `${ESCAPE}[B`;
export const ARROW_RIGHT = `${ESCAPE}[C`;
export const ARROW_LEFT = `${ESCAPE}[D`;
export const FORWARD_DELETE = `${ESCAPE}[3~`;
