import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { open, opendir, type FileHandle } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { MAX_PDF_ARTIFACT_BYTES } from '../../shared/artifactLimits.js';
import type { SessionArtifact, SessionArtifactPreview } from '../../shared/types.js';
import { AppError, NotFoundError } from '../errors.js';

export const MAX_ARTIFACT_BYTES = 512 * 1024;
const MAX_LIST_ITEMS = 100;
const MAX_DIR_ENTRIES = 1500;
const DAY = 86_400_000;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const PREVIEW_ID = /^[0-9a-f]{64}$/;

// Darwin's published <sys/fcntl.h>: reject symlinks in *every* component during
// one open. O_NOFOLLOW only protects the final component and is not a substitute.
const DARWIN_NOFOLLOW_ANY = 0x20000000;

function isExpectedFsError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'EMLINK'].includes(String(error.code));
}

async function openSafely(path: string, flags = 0): Promise<FileHandle | null> {
  if (process.platform !== 'darwin') return null;
  try {
    return await open(path, constants.O_RDONLY | constants.O_NONBLOCK | DARWIN_NOFOLLOW_ANY | flags);
  } catch (error) {
    if (isExpectedFsError(error)) return null;
    throw error;
  }
}

function artifactKind(name: string): SessionArtifact['kind'] | null {
  if (name.startsWith('.') || /[\x00-\x1f\x7f/\\]/u.test(name) || Buffer.byteLength(name) > 255) return null;
  const extension = extname(name).toLowerCase();
  if (extension === '.md' || extension === '.markdown') return 'markdown';
  if (extension === '.txt') return 'text';
  if (extension === '.pdf') return 'pdf';
  return null;
}

function artifactId(session: string, name: string): string {
  // An identifier, not an authorization token. Both requests authorize the session afresh.
  return createHash('sha256').update(session).update('\u0000').update(name).digest('hex');
}

function isPreviewable(stat: Stats, kind: SessionArtifact['kind']): boolean {
  // Refuse hard links as well as symlinks and special files.
  const max = kind === 'pdf' ? MAX_PDF_ARTIFACT_BYTES : MAX_ARTIFACT_BYTES;
  return stat.isFile() && stat.nlink === 1 && stat.size <= max;
}

export interface ArtifactSession {
  id: string;
  createdAt: number;
}

export class SessionArtifacts {
  constructor(private readonly sessionsRoot: string) {}

  private async directory({ id, createdAt }: ArtifactSession): Promise<string | null> {
    if (!SESSION_ID.test(id) || !Number.isFinite(createdAt) || createdAt < DAY || createdAt >= 8.64e15 - DAY) return null;
    // Aside's date prefix is local time; three bounded UTC candidates cover all
    // time zones without scanning unrelated task directories.
    const candidates: string[] = [];
    for (const offset of [0, -DAY, DAY]) {
      const date = new Date(createdAt + offset).toISOString().slice(0, 10);
      const candidate = join(this.sessionsRoot, `${date}_${id}`, 'artifacts');
      const dir = await openSafely(candidate, constants.O_DIRECTORY);
      if (dir) {
        const valid = await dir.stat().then(stat => stat.isDirectory()).finally(() => dir.close());
        if (valid) candidates.push(candidate);
      }
    }
    return candidates.length === 1 ? candidates[0]! : null;
  }

  private async items(session: ArtifactSession): Promise<{ dir: string; files: SessionArtifact[] } | null> {
    const dir = await this.directory(session);
    if (!dir) return null;
    const files: SessionArtifact[] = [];
    let visited = 0;
    try {
      for await (const entry of await opendir(dir)) {
        if (++visited > MAX_DIR_ENTRIES || files.length >= MAX_LIST_ITEMS) break;
        if (!entry.isFile()) continue;
        const kind = artifactKind(entry.name);
        if (!kind) continue;
        const handle = await openSafely(join(dir, entry.name));
        if (!handle) continue;
        try {
          const stat = await handle.stat();
          if (isPreviewable(stat, kind)) files.push({
            id: artifactId(session.id, entry.name), name: entry.name, kind, size: stat.size
          });
        } finally { await handle.close(); }
      }
    } catch (error) {
      if (isExpectedFsError(error)) return null;
      throw error;
    }
    return { dir, files: files.sort((a, b) => a.name.localeCompare(b.name)) };
  }

  async list(session: ArtifactSession): Promise<SessionArtifact[]> {
    return (await this.items(session))?.files ?? [];
  }

  private async read(session: ArtifactSession, id: string, pdf: boolean) {
    if (!PREVIEW_ID.test(id)) throw new NotFoundError('File not found');
    const items = await this.items(session);
    const file = items?.files.find(file => file.id === id);
    if (!items || !file) throw new NotFoundError('File not found');
    if ((file.kind === 'pdf') !== pdf) {
      throw new AppError(415, 'artifact_type', pdf ? 'This file isn’t a PDF.' : 'Open this file as a PDF.');
    }
    const handle = await openSafely(join(items.dir, file.name));
    if (!handle) throw new NotFoundError('File not found');
    try {
      const stat = await handle.stat();
      if (!isPreviewable(stat, file.kind)) throw new NotFoundError('File not found');
      const buffer = Buffer.allocUnsafe(stat.size + 1);
      let count = 0;
      while (count < buffer.length) {
        const { bytesRead } = await handle.read(buffer, count, buffer.length - count, count);
        if (!bytesRead) break;
        count += bytesRead;
      }
      const later = await handle.stat();
      if (count !== stat.size || later.size !== stat.size || later.mtimeMs !== stat.mtimeMs || !isPreviewable(later, file.kind)) {
        throw new AppError(409, 'artifact_changed', 'The file is changing. Try again in a moment.');
      }
      return { file: { ...file, size: count }, bytes: buffer.subarray(0, count) };
    } finally { await handle.close(); }
  }

  async preview(session: ArtifactSession, id: string): Promise<SessionArtifactPreview> {
    const { file, bytes } = await this.read(session, id, false);
    const kind = file.kind;
    if (kind === 'pdf') throw new AppError(415, 'artifact_type', 'Open this file as a PDF.');
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (text.includes('\u0000')) throw new Error('not text');
      return { ...file, kind, text };
    } catch {
      throw new AppError(415, 'artifact_not_text', 'This file isn’t UTF-8 text.');
    }
  }

  async pdf(session: ArtifactSession, id: string): Promise<Uint8Array<ArrayBuffer>> {
    const { bytes } = await this.read(session, id, true);
    // Check the binary signature and final PDF marker, not just the filename.
    // This is a type check; the isolated viewer still parses and validates it.
    const header = bytes.subarray(0, 12).toString('latin1');
    const end = bytes.subarray(Math.max(0, bytes.length - 1024)).toString('latin1');
    if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(header) || !/%%EOF[\x00\x09\x0a\x0c\x0d\x20]*$/.test(end)) {
      throw new AppError(415, 'artifact_not_pdf', 'This PDF is invalid or hasn’t finished saving.');
    }
    return bytes;
  }
}
