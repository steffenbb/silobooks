import { describe, expect, test } from 'vitest';
import { dicts, t, formatDuration, clock, i18n, ensureLocale } from './i18n.svelte.ts';
import { en } from './i18n.en.ts';
const da = dicts.da!;
await ensureLocale('en');

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('dictionaries', () => {
  test('Danish and English have the same keys, no empty strings and the same placeholders', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(da).sort());
    for (const key of Object.keys(da) as (keyof typeof da)[]) {
      expect(da[key].trim(), key).not.toBe('');
      expect(en[key].trim(), key).not.toBe('');
      expect(placeholders(en[key]), key).toEqual(placeholders(da[key]));
    }
  });
});

describe('formatting', () => {
  test('t() fills placeholders', () => {
    i18n.locale = 'da';
    expect(t('common.left', { time: '5 min' })).toBe('5 min tilbage');
    i18n.locale = 'en';
    expect(t('common.left', { time: '5 min' })).toBe('5 min left');
    i18n.locale = 'da';
  });
  test('durations and clocks', () => {
    expect(formatDuration(0)).toBe('');
    expect(formatDuration(59)).toBe('1 min');
    expect(formatDuration(3 * 3600 + 25 * 60)).toBe('3 t 25 min');
    expect(formatDuration(2 * 3600, true)).toBe('2 t');
    expect(formatDuration(23 * 3600 + 59 * 60 + 50)).toBe('24 t');
    expect(clock(65)).toBe('1:05');
    expect(clock(3 * 3600 + 7)).toBe('3:00:07');
    expect(clock(Number.NaN)).toBe('0:00');
  });
});

import { detectLocale } from './i18n.svelte.ts';
import { detectPlatform } from './install.svelte.ts';

describe('first-visit detection', () => {
  test('picks Danish only for Danish browsers', () => {
    expect(detectLocale(['da-DK', 'en'])).toBe('da');
    expect(detectLocale(['en-GB', 'da'])).toBe('da');
    expect(detectLocale(['en-US'])).toBe('en');
    expect(detectLocale(['de-DE', 'dav'])).toBe('en');
    expect(detectLocale([])).toBe('en');
  });
  test('tells iOS Safari, other iOS browsers and Android apart', () => {
    expect(detectPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1', false)).toBe('ios-safari');
    expect(detectPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 CriOS/131.0 Mobile/15E148 Safari/604.1', false)).toBe('ios-other');
    expect(detectPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15', true)).toBe('ios-safari');
    expect(detectPlatform('Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36', false)).toBe('android');
    expect(detectPlatform('Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0', false)).toBe('other');
  });
});
