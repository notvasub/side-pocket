import type { Root } from 'mdast';
import type { SessionArtifact } from '../../../src/shared/index.js';

type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MarkdownNode[];
};

const PREFIX = '#pocket-file-';
const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function linkedArtifact(href: string | undefined, files: SessionArtifact[]): SessionArtifact | undefined {
  if (!href?.startsWith(PREFIX)) return undefined;
  return files.find(file => file.id === href.slice(PREFIX.length));
}

/** Link only files already returned by the current session, never arbitrary Mac paths. */
export function remarkArtifactLinks(files: SessionArtifact[]) {
  const byName = new Map(files.map(file => [file.name, file]));
  const names = [...byName.keys()].sort((a, b) => b.length - a.length);
  const pattern = names.length
    ? new RegExp(`(^|[\\s([{“‘"'])(${names.map(escapePattern).join('|')})(?=$|[\\s)\\]}.,;:!?“”‘’"'])`, 'gu')
    : null;

  function fileLink(file: SessionArtifact, child: MarkdownNode): MarkdownNode {
    return { type: 'link', url: PREFIX + file.id, children: [child] };
  }

  function localName(source: string): SessionArtifact | undefined {
    let value: string;
    try { value = decodeURIComponent(source); } catch { return undefined; }
    // Explicit relative artifacts links are okay. Public URLs and all absolute
    // paths stay untouched, even if the final component has a familiar name.
    if (value.startsWith('./')) value = value.slice(2);
    if (value.startsWith('artifacts/')) value = value.slice(10);
    return byName.get(value);
  }

  function walk(node: MarkdownNode): void {
    if (!node.children) return;
    node.children = node.children.flatMap(child => {
      if (child.type === 'link') {
        const file = child.url ? localName(child.url) : undefined;
        if (file) child.url = PREFIX + file.id;
        return [child];
      }
      if (child.type === 'inlineCode') {
        const file = child.value ? localName(child.value) : undefined;
        return [file ? fileLink(file, child) : child];
      }
      if (child.type === 'code' || child.type === 'html' || child.type === 'linkReference') return [child];
      if (child.type !== 'text' || !child.value || !pattern) {
        walk(child);
        return [child];
      }
      const out: MarkdownNode[] = [];
      let from = 0;
      for (const match of child.value.matchAll(pattern)) {
        const name = match[2]!;
        const file = byName.get(name)!;
        const start = match.index + match[1]!.length;
        if (start > from) out.push({ type: 'text', value: child.value.slice(from, start) });
        out.push(fileLink(file, { type: 'text', value: name }));
        from = start + name.length;
      }
      if (from === 0) return [child];
      if (from < child.value.length) out.push({ type: 'text', value: child.value.slice(from) });
      return out;
    });
  }

  return (tree: Root): void => walk(tree);
}
