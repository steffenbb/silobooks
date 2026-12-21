import { t, i18n } from './i18n.svelte.ts';
import type { BookCard } from './types.ts';

/** Short labels that tell versions of one book apart. */
export function versionTags(b: Pick<BookCard, 'title' | 'subtitle' | 'narrator' | 'language'>): string[] {
  const s = `${b.title} ${b.subtitle ?? ''}`;
  const tags: string[] = [];
  if (/dramati[sz]ed/i.test(s)) tags.push(t('versions.dramatized'));
  else if (/full[- ]cast/i.test(s) || /full cast/i.test(b.narrator ?? '')) tags.push(t('versions.fullCast'));
  if (/\babridged\b/i.test(s) && !/unabridged/i.test(s)) tags.push(t('versions.abridged'));
  const part = /(\d+)\s*(?:of|af)\s*(\d+)/i.exec(s);
  if (part) tags.push(t('versions.part', { n: part[1]!, of: part[2]! }));
  if (/anniversary|definitive|jubil/i.test(s)) tags.push(t('versions.special'));
  return tags;
}

export const languageName = (l: string | null | undefined) => {
  const k = (l ?? '').toLowerCase();
  if (k === 'danish' || k === 'da' || k === 'dansk') return t('lang.da');
  if (k === 'english' || k === 'en' || k === 'eng') return t('lang.en');
  return l ? l.charAt(0).toUpperCase() + l.slice(1) : '';
};

/** "#3" / "#2.5" for a series number. */
export const seriesBadge = (seq: number | null | undefined) => (seq == null ? '' : `#${seq}`);

/**
 * 319038 → "319K" (en) / "319.000" (da). Danish compact numbers ("319 t.")
 * read like hours next to a duration, so Danish gets rounded full numbers.
 */
export const compact = (n: number) =>
  i18n.locale === 'da'
    ? new Intl.NumberFormat('da-DK', { maximumSignificantDigits: 3 }).format(n)
    : new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n);

/** "4,9" / "4.9" */
export const stars = (avg: number | null | undefined) =>
  avg == null ? '' : new Intl.NumberFormat(i18n.locale === 'da' ? 'da-DK' : 'en', { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(avg);
