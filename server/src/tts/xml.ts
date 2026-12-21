/** A small, forgiving XML reader for TEI: enough to walk elements and text. */

export interface XNode {
  tag: string;
  attrs: Record<string, string>;
  children: (XNode | string)[];
}

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENT[e] ?? m;
  });
}

export function parseXml(src: string): XNode {
  const root: XNode = { tag: '#root', attrs: {}, children: [] };
  const stack: XNode[] = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!DOCTYPE[^>]*>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const top = stack[stack.length - 1]!;
    if (m[1] !== undefined) top.children.push(m[1]);
    else if (m[2]) {
      // close: pop to the matching tag, tolerating stray closers
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i]!.tag === m[2]) {
          stack.length = i;
          break;
        }
      }
    } else if (m[3]) {
      const attrs: Record<string, string> = {};
      for (const a of m[4]!.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]!] = decode(a[2] ?? a[3] ?? '');
      const node: XNode = { tag: m[3], attrs, children: [] };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6]) top.children.push(decode(m[6]));
  }
  return root;
}

export const isNode = (c: XNode | string): c is XNode => typeof c !== 'string';

export function* walk(n: XNode): Generator<XNode> {
  yield n;
  for (const c of n.children) if (isNode(c)) yield* walk(c);
}

export function find(n: XNode, tag: string): XNode | undefined {
  for (const x of walk(n)) if (x.tag === tag) return x;
  return undefined;
}

/** Text content, skipping the given tags; line breaks become spaces. */
export function textOf(n: XNode | string, skip = SKIP): string {
  if (typeof n === 'string') return n;
  if (skip.has(n.tag)) return '';
  if (n.tag === 'lb') return ' ';
  return n.children.map((c) => textOf(c, skip)).join('');
}

export const SKIP = new Set(['note', 'pb', 'fw', 'figure', 'graphic', 'ref', 'teiHeader', 'facsimile']);
