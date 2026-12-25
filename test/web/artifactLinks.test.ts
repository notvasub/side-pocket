import type { Content, Root } from 'mdast';
import { describe, expect, it } from 'vitest';
import { linkedArtifact, remarkArtifactLinks } from '../../web/src/lib/artifactLinks.js';

const first = { id: '1'.repeat(64), name: 'Sample coast guide.md', kind: 'markdown' as const, size: 34 };
const second = { id: '2'.repeat(64), name: 'Demo accessibility checklist.md', kind: 'markdown' as const, size: 198 };
const files = [first, second];
const apply = (children: Content[]) => {
  const tree: Root = { type: 'root', children };
  remarkArtifactLinks(files)(tree);
  return tree;
};

describe('transcript attachment references', () => {
  it('recognizes exact catalogued filenames in bullets with surrounding punctuation', () => {
    const tree = apply([{ type: 'paragraph', children: [
      { type: 'text', value: `Read ${first.name}, then “${second.name}”.` }
    ] }]);
    const paragraph = tree.children[0];
    if (paragraph?.type !== 'paragraph') throw new Error('Expected text');
    expect(paragraph.children.filter(node => node.type === 'link').map(node => linkedArtifact(node.url, files)))
      .toEqual(files);
  });

  it('only makes an existing explicit relative artifact reference tappable', () => {
    const tree = apply([{ type: 'paragraph', children: [
      { type: 'text', value: `/Users/demo/outside/${first.name}\nnot-${second.name}\n` },
      { type: 'inlineCode', value: '/Users/demo/outside/Sample coast guide.md' },
      { type: 'link', url: 'https://example.invalid/Sample%20coast%20guide.md', children: [{ type: 'text', value: first.name }] },
      { type: 'link', url: './artifacts/Sample%20coast%20guide.md', children: [{ type: 'text', value: 'Open' }] }
    ] }]);
    const paragraph = tree.children[0];
    if (paragraph?.type !== 'paragraph') throw new Error('Expected text');
    expect(paragraph.children.map(node => node.type)).toEqual(['text', 'inlineCode', 'link', 'link']);
    const links = paragraph.children.filter(node => node.type === 'link');
    expect(linkedArtifact(links[0]?.url, files)).toBeUndefined();
    expect(linkedArtifact(links[1]?.url, files)).toEqual(first);
    expect(linkedArtifact('#pocket-file-' + '3'.repeat(64), files)).toBeUndefined();
  });
});


it('links the PDF in the current session but not an identically named external URL', () => {
  const pdf = { id: 'a'.repeat(64), name: 'Notes on a draft.pdf', kind: 'pdf', size: 1024 } as const;
  const tree: Root = { type: 'root', children: [{ type: 'paragraph', children: [
    { type: 'text', value: pdf.name + '.' },
    { type: 'link', url: 'https://example.invalid/Notes%20on%20a%20draft.pdf', children: [{ type: 'text', value: 'Outside' }] },
    { type: 'link', url: './artifacts/Notes%20on%20a%20draft.pdf', children: [{ type: 'text', value: 'Local' }] }
  ] }] };
  remarkArtifactLinks([pdf])(tree);
  const paragraph = tree.children[0];
  if (paragraph?.type !== 'paragraph') throw new Error('Expected paragraph');
  const links = paragraph.children.filter(node => node.type === 'link');
  expect(links.map(node => linkedArtifact(node.url, [pdf]))).toEqual([pdf, undefined, pdf]);
});
