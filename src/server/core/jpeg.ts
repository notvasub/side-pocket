import sharp from 'sharp';

export interface JpegFrame {
  jpeg: Buffer;
  w: number;
  h: number;
}

export class FrameDecodeError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'FrameDecodeError';
  }
}

const DATA_URL_RE = /^data:image\/(png|jpeg|webp);base64,/;

export async function dataUrlToJpegFrame(
  dataUrl: string,
  opts: { maxWidth?: number; quality?: number } = {}
): Promise<JpegFrame> {
  if (typeof dataUrl !== 'string' || !DATA_URL_RE.test(dataUrl)) {
    throw new FrameDecodeError('Unsupported image data URL');
  }

  let buf: Buffer;
  try {
    const b64 = dataUrl.replace(DATA_URL_RE, '');
    buf = Buffer.from(b64, 'base64');
    const { data, info } = await sharp(buf)
      .resize({ width: opts.maxWidth ?? 900, withoutEnlargement: true })
      .jpeg({ quality: opts.quality ?? 70 })
      .toBuffer({ resolveWithObject: true });
    return { jpeg: data, w: info.width, h: info.height };
  } catch (err) {
    if (err instanceof FrameDecodeError) throw err;
    throw new FrameDecodeError('Could not decode capture');
  }
}
