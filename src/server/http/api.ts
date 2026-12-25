import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { ZodError } from 'zod';
import {
  ChangeSessionModelRequestSchema,
  NewSessionRequestSchema,
  PromptRequestSchema,
  QueueRemoveRequestSchema,
  QueueUpdateRequestSchema,
  SuspensionRequestSchema,
  type ApiErrorBody
} from '../../shared/types.js';
import type { AppEnv } from '../auth/middleware.js';
import type { SessionsService } from '../core/sessions.js';
import { DaemonError } from '../daemon/client.js';
import { AppError, BadRequestError, NotFoundError } from '../errors.js';

export function httpError(err: unknown): { status: number; body: ApiErrorBody } {
  if (err instanceof AppError) {
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
  if (err instanceof ZodError) {
    return { status: 400, body: { error: { code: 'invalid_input', message: 'Invalid input' } } };
  }
  if (err instanceof DaemonError) {
    return {
      status: 502,
      body: { error: { code: 'daemon_error', message: 'Aside daemon request failed' } }
    };
  }
  return { status: 500, body: { error: { code: 'internal', message: 'Internal error' } } };
}

const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,256}$/;
const MAX_QUERY_LENGTH = 200;

function idParam(value: string | undefined): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new BadRequestError('Invalid id');
  }
  return value;
}

function parseNonNegativeInt(raw: string | undefined, name: string): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new BadRequestError(`Invalid ${name}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new BadRequestError(`Invalid ${name}`);
  }
  return value;
}

function parseCursor(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  return parseNonNegativeInt(raw, 'cursor');
}

async function readJson(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new BadRequestError('Invalid JSON');
  }
}

export function sessionRoutes(deps: { sessions: SessionsService }): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { sessions } = deps;

  app.get('/sessions', async (c) => {
    const scope = c.req.query('scope') === 'all' ? 'all' : 'recent';
    const trimmed = c.req.query('q')?.trim();
    const q = trimmed ? trimmed.slice(0, MAX_QUERY_LENGTH) : undefined;
    const list = await sessions.list(scope, q);
    return c.json(list);
  });

  app.get('/sessions/:id', async (c) => {
    const id = idParam(c.req.param('id'));
    const detail = await sessions.get(id);
    return c.json(detail);
  });

  app.get('/sessions/:id/artifacts', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const id = idParam(c.req.param('id'));
    return c.json(await sessions.listArtifacts(id));
  });

  app.get('/sessions/:id/artifacts/:artifactId', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const id = idParam(c.req.param('id'));
    const artifactId = c.req.param('artifactId');
    if (!/^[0-9a-f]{64}$/.test(artifactId)) throw new NotFoundError('File not found');
    return c.json(await sessions.previewArtifact(id, artifactId));
  });

  app.get('/sessions/:id/artifacts/:artifactId/pdf', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const id = idParam(c.req.param('id'));
    const artifactId = c.req.param('artifactId');
    if (!/^[0-9a-f]{64}$/.test(artifactId)) throw new NotFoundError('File not found');
    // This is an API fetch, not an inline/native PDF document. Pocket sends the
    // exact accept type and draws its own inert page; direct navigation does not.
    if (c.req.header('accept') !== 'application/pdf') {
      throw new AppError(406, 'artifact_pdf_accept', 'Open the PDF from Pocket’s Files list.');
    }
    const bytes = await sessions.artifactPdf(id, artifactId);
    c.header('Content-Type', 'application/pdf');
    c.header('Content-Disposition', 'attachment; filename="artifact.pdf"');
    c.header('Content-Length', String(bytes.byteLength));
    return c.body(bytes);
  });

  app.get('/sessions/:id/turns', async (c) => {
    const id = idParam(c.req.param('id'));
    const cursor = parseCursor(c.req.query('cursor'));
    const page = await sessions.turns(id, cursor);
    return c.json(page);
  });

  app.get('/sessions/:id/turns/:turnId', async (c) => {
    const id = idParam(c.req.param('id'));
    const turnId = idParam(c.req.param('turnId'));
    const revision = parseNonNegativeInt(c.req.query('revision'), 'revision');
    const cursor = parseCursor(c.req.query('cursor'));
    const page = await sessions.turnMessages(id, turnId, revision, cursor);
    return c.json(page);
  });

  app.get('/sessions/:id/children', async (c) => {
    const id = idParam(c.req.param('id'));
    const children = await sessions.children(id);
    return c.json(children);
  });

  app.get('/sessions/:id/tabs', async (c) => {
    const id = idParam(c.req.param('id'));
    const tabs = await sessions.tabs(id);
    return c.json(tabs);
  });

  app.get('/options', async (c) => {
    const options = await sessions.options();
    return c.json(options);
  });

  app.post('/sessions', async (c) => {
    const body = await readJson(c);
    const req = NewSessionRequestSchema.parse(body);
    const created = await sessions.create(req);
    return c.json(created, 201 as ContentfulStatusCode);
  });

  app.get('/sessions/:id/model', async (c) => {
    const id = idParam(c.req.param('id'));
    c.header('Cache-Control', 'private, no-store');
    return c.json(await sessions.modelOptions(id));
  });

  app.post('/sessions/:id/model', async (c) => {
    const id = idParam(c.req.param('id'));
    const req = ChangeSessionModelRequestSchema.parse(await readJson(c));
    c.header('Cache-Control', 'private, no-store');
    return c.json(await sessions.changeModel(id, req));
  });

  app.post('/sessions/:id/prompt', async (c) => {
    const id = idParam(c.req.param('id'));
    const body = await readJson(c);
    const req = PromptRequestSchema.parse(body);
    await sessions.prompt(id, req.prompt);
    return c.body(null, 204);
  });

  app.post('/sessions/:id/steer', async (c) => {
    const id = idParam(c.req.param('id'));
    const body = await readJson(c);
    const req = PromptRequestSchema.parse(body);
    await sessions.steer(id, req.prompt);
    return c.body(null, 204);
  });

  app.post('/sessions/:id/queue', async (c) => {
    const id = idParam(c.req.param('id'));
    const body = await readJson(c);
    const req = PromptRequestSchema.parse(body);
    await sessions.queue(id, req.prompt);
    return c.body(null, 204);
  });

  app.post('/sessions/:id/queue/remove', async (c) => {
    const id = idParam(c.req.param('id'));
    const body = await readJson(c);
    const req = QueueRemoveRequestSchema.parse(body);
    await sessions.queueRemove(id, req.message.timestamp);
    return c.body(null, 204);
  });

  app.post('/sessions/:id/queue/update', async (c) => {
    const id = idParam(c.req.param('id'));
    const body = await readJson(c);
    const req = QueueUpdateRequestSchema.parse(body);
    await sessions.queueUpdate(id, req.message.timestamp, req.text);
    return c.body(null, 204);
  });

  app.post('/sessions/:id/interrupt', async (c) => {
    const id = idParam(c.req.param('id'));
    await sessions.interrupt(id);
    return c.body(null, 204);
  });

  app.post('/sessions/:id/abort', async (c) => {
    const id = idParam(c.req.param('id'));
    await sessions.abort(id);
    return c.body(null, 204);
  });

  app.post('/sessions/:id/archive', async (c) => {
    const id = idParam(c.req.param('id'));
    await sessions.archive(id);
    return c.body(null, 204);
  });

  app.post('/sessions/:id/read', async (c) => {
    const id = idParam(c.req.param('id'));
    await sessions.markRead(id);
    return c.body(null, 204);
  });

  app.post('/sessions/:id/suspension', async (c) => {
    const id = idParam(c.req.param('id'));
    const body = await readJson(c);
    const req = SuspensionRequestSchema.parse(body);
    if (req.action === 'resolve') await sessions.resolveSuspension(id, req);
    else await sessions.rejectSuspension(id, req);
    return c.body(null, 204);
  });

  return app;
}
