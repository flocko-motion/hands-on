import { FILL_ALLOWLIST, NAVIGATION_ALLOWLIST } from './config.js';

// Host spelled out, wildcards only in the path: 'https://a.com*' would also match https://a.com.evil.com.
const VALID = /^https?:\/\/[^/*]+\//;

function urlPatterns(list, name) {
  const patterns = list.filter((p) => {
    if (VALID.test(p)) return true;
    console.warn(`hands-on: ignoring ${name} entry without an explicit host and path: ${p}`);
    return false;
  });
  const regexes = patterns.map(
    (p) => new RegExp(`^${p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`),
  );
  return { patterns, test: (url) => !!url && regexes.some((r) => r.test(url)) };
}

const navigation = urlPatterns(NAVIGATION_ALLOWLIST, 'NAVIGATION_ALLOWLIST');
export const patterns = navigation.patterns;
export const isAllowed = navigation.test;

export const fillable = urlPatterns(FILL_ALLOWLIST ?? [], 'FILL_ALLOWLIST');

/** Host permissions the config needs, e.g. 'https://a.com/*'. */
export const allowlistOrigins = () => [
  ...new Set([...patterns, ...fillable.patterns].map((p) => `${new URL(p.split('*')[0]).origin}/*`)),
];
