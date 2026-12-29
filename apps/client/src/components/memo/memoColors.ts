import { t } from '../../i18n/core';
import { MEMO_COLORS, type MemoColor } from './memoApi';

export function colorName(color: MemoColor): string {
  switch (color) {
    case 'red': return t('Red');
    case 'orange': return t('Orange');
    case 'yellow': return t('Yellow');
    case 'green': return t('Green');
    case 'teal': return t('Teal');
    case 'blue': return t('Blue');
    case 'purple': return t('Purple');
    case 'pink': return t('Pink');
    case 'gray': return t('Gray');
    default: return t('No color');
  }
}

const KEY = 'awb.memo.color';
/** A new memo has the colour that was picked last on this device; the first one is a yellow sticky note. */
export function lastColor(): MemoColor {
  try { const saved = localStorage.getItem(KEY); return MEMO_COLORS.find(color => color === saved) ?? 'yellow'; } catch { return 'yellow'; }
}
export function keepColor(color: MemoColor): void {
  try { localStorage.setItem(KEY, color); } catch { /* The next memo is yellow. */ }
}
