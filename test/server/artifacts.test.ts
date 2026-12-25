import { link, mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionsService } from '../../src/server/core/sessions.js';
import type { DaemonClient } from '../../src/server/daemon/client.js';
import { MAX_PDF_ARTIFACT_BYTES } from '../../src/shared/artifactLimits.js';
import { samplePdf } from '../fixtures/samplePdf.js';
import { MAX_ARTIFACT_BYTES, SessionArtifacts } from '../../src/server/core/artifacts.js';

let root: string;
let store: SessionArtifacts;
let firstDir: string;
const first = { id: 'first', createdAt: Date.UTC(2026, 11, 20, 23) };
const second = { id: 'second', createdAt: first.createdAt };
const names = ['Sample coast guide.md', 'Demo accessibility checklist.md'];
const sample = '# Findings\n\n| Idea | Score |\n| --- | --- |\n| Fixture | 5 |\n';

describe.skipIf(process.platform !== 'darwin')('paired session artifacts on macOS', () => {
  beforeEach(async () => {
    // macOS /var is itself a symlink; inject a canonical trusted fixture root.
    root = await realpath(await mkdtemp(join(tmpdir(), 'pocket-files-')));
    store = new SessionArtifacts(join(root, 'sessions'));
    firstDir = join(root, 'sessions', '2026-12-20_first', 'artifacts');
    await mkdir(firstDir, { recursive: true });
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('lists both space-containing sample names and opens Markdown/text without exposing paths', async () => {
    await Promise.all(names.map(name => writeFile(join(firstDir, name), sample)));
    await writeFile(join(firstDir, 'Résumé.txt'), 'Fixture only');
    const files = await store.list(first);
    expect(files).toHaveLength(3);
    expect(files.map(file => file.name)).toEqual(expect.arrayContaining(names));
    for (const name of names) {
      const file = files.find(file => file.name === name)!;
      expect(file.id).toMatch(/^[0-9a-f]{64}$/);
      expect(file).toEqual({ id: file.id, name, kind: 'markdown', size: Buffer.byteLength(sample) });
      await expect(store.preview(first, file.id)).resolves.toEqual({ ...file, text: sample });
    }
    const text = files.find(file => file.kind === 'text')!;
    expect((await store.preview(first, text.id)).text).toBe('Fixture only');
  });

  it('lists regular PDFs, returns their original bytes, and authorizes each read through the matching session', async () => {
    const bytes = samplePdf();
    await writeFile(join(firstDir, 'Field notes.PDF'), bytes);
    const [file] = await store.list(first);
    expect(file).toEqual({ id: file!.id, name: 'Field notes.PDF', kind: 'pdf', size: bytes.length });
    const query = vi.fn().mockResolvedValue({ id: first.id, createdAt: first.createdAt, status: 'idle' });
    const service = new SessionsService({
      client: { query } as unknown as DaemonClient, accountId: 7,
      openChat: () => { throw new Error('File reads never start a chat'); }, artifacts: store
    });
    expect(Buffer.from(await service.artifactPdf(first.id, file!.id))).toEqual(Buffer.from(bytes));
    expect(query.mock.calls[0]).toEqual(['sessions.get', { accountId: 7, sessionId: first.id }]);
    await expect(service.artifactPdf(second.id, file!.id)).rejects.toMatchObject({ status: 404 });
    await expect(store.pdf(second, file!.id)).rejects.toMatchObject({ status: 404 });
    await expect(store.pdf(first, '../Field notes.PDF')).rejects.toMatchObject({ status: 404 });
    await expect(store.preview(first, file!.id)).rejects.toMatchObject({ status: 415 });
    await rm(join(firstDir, 'Field notes.PDF'));
    await expect(service.artifactPdf(first.id, file!.id)).rejects.toMatchObject({ status: 404 });
  });

  it('blocks PDF symlinks, hard links, oversize files, HTML under a PDF name, and unfinished writes', async () => {
    const bytes = samplePdf();
    const outside = join(root, 'outside.pdf');
    const oversized = join(firstDir, 'oversized.pdf');
    await writeFile(outside, bytes);
    await symlink(outside, join(firstDir, 'symbolic.pdf'));
    await link(outside, join(firstDir, 'hard.pdf'));
    await writeFile(oversized, bytes);
    await truncate(oversized, MAX_PDF_ARTIFACT_BYTES + 1);
    await writeFile(join(firstDir, 'external-format.pdf'), '<!doctype html><h1>Not a PDF</h1>');
    await writeFile(join(firstDir, 'partial.pdf'), bytes.subarray(0, bytes.length - 8));
    const files = await store.list(first);
    expect(files.map(file => file.name)).toEqual(['external-format.pdf', 'partial.pdf']);
    for (const file of files) await expect(store.pdf(first, file.id)).rejects.toMatchObject({ status: 415, code: 'artifact_not_pdf' });
  });

  it('requires the existing Aside account/session lookup for list and preview', async () => {
    await writeFile(join(firstDir, names[0]!), sample);
    const [file] = await store.list(first);
    const query = vi.fn().mockResolvedValue({ id: first.id, createdAt: first.createdAt, status: 'idle' });
    const service = new SessionsService({
      client: { query } as unknown as DaemonClient, accountId: 7,
      openChat: () => { throw new Error('File reads never start a chat'); }, artifacts: store
    });
    expect(await service.listArtifacts(first.id)).toEqual([file]);
    expect((await service.previewArtifact(first.id, file!.id)).text).toBe(sample);
    await expect(service.previewArtifact(second.id, file!.id)).rejects.toMatchObject({ status: 404 });
    expect(query.mock.calls).toEqual([
      ['sessions.get', { accountId: 7, sessionId: first.id }],
      ['sessions.get', { accountId: 7, sessionId: first.id }],
      ['sessions.get', { accountId: 7, sessionId: second.id }]
    ]);
  });

  it('binds each opaque identifier to one session, never a pathname or another session', async () => {
    const otherDir = join(root, 'sessions', '2026-12-20_second', 'artifacts');
    await mkdir(otherDir, { recursive: true });
    await writeFile(join(firstDir, names[0]!), sample);
    await writeFile(join(otherDir, names[0]!), 'Different session');
    const [file] = await store.list(first);
    const [other] = await store.list(second);
    expect(file?.id).not.toEqual(other?.id);
    await expect(store.preview(second, file!.id)).rejects.toMatchObject({ status: 404 });
    await expect(store.preview(first, '../secret.txt')).rejects.toMatchObject({ status: 404 });
    await expect(store.list({ ...first, id: '../first' })).resolves.toEqual([]);
    await expect(store.list({ ...first, createdAt: Date.UTC(2026, 2, 1) })).resolves.toEqual([]);
  });

  it('ignores external files, attachments, hidden files, active types, link targets and oversized previews', async () => {
    const untouched = join(root, 'foreign.md');
    await writeFile(untouched, 'Never read by Pocket');
    await symlink(untouched, join(firstDir, 'linked.md'));
    await link(untouched, join(firstDir, 'hard-linked.md'));
    await writeFile(join(firstDir, 'script.html'), '<p>HTML fixture</p>');
    await writeFile(join(firstDir, '.hidden.md'), 'Hidden fixture');
    await writeFile(join(firstDir, 'huge.md'), Buffer.alloc(MAX_ARTIFACT_BYTES + 1));
    await mkdir(join(firstDir, 'folder.md'));
    await writeFile(join(firstDir, 'folder.md', 'nested.md'), 'Nested fixture');
    const attachments = join(firstDir, '..', 'attachments');
    await mkdir(attachments);
    await writeFile(join(attachments, 'incoming.md'), 'Attachment fixture');
    await expect(store.list(first)).resolves.toEqual([]);
  });

  it('rejects a path replaced by a symlink after listing and no longer valid UTF-8', async () => {
    const path = join(firstDir, 'result.md');
    await writeFile(path, sample);
    const [file] = await store.list(first);
    await writeFile(path, Buffer.from([0xff, 0x41]));
    await expect(store.preview(first, file!.id)).rejects.toMatchObject({ status: 415 });
    await rm(path);
    const external = join(root, 'unrelated.md');
    await writeFile(external, 'No preview');
    await symlink(external, path);
    await expect(store.preview(first, file!.id)).rejects.toMatchObject({ status: 404 });
  });

  it('rejects symlinked artifact directories and rejects ambiguity rather than choosing an unrelated dated root', async () => {
    const outside = join(root, 'external');
    await mkdir(outside);
    await writeFile(join(outside, 'note.txt'), 'Outside');
    await rm(firstDir, { recursive: true });
    await symlink(outside, firstDir);
    await expect(store.list(first)).resolves.toEqual([]);
    await rm(firstDir);
    await mkdir(firstDir);
    const alternate = join(root, 'sessions', '2026-12-21_first', 'artifacts');
    await mkdir(alternate, { recursive: true });
    await writeFile(join(alternate, 'alt.txt'), 'Other copy');
    await writeFile(join(firstDir, 'original.txt'), 'Original copy');
    await expect(store.list(first)).resolves.toEqual([]);
  });

  it('accepts a real local-date rollover without enumerating unrelated session directories', async () => {
    await rm(firstDir, { recursive: true });
    const rollover = join(root, 'sessions', '2026-12-21_first', 'artifacts');
    await mkdir(rollover, { recursive: true });
    await writeFile(join(rollover, 'morning.md'), sample);
    expect((await store.list(first)).map(file => file.name)).toEqual(['morning.md']);
  });
});
