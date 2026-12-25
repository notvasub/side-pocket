import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { FrameDecodeError, dataUrlToJpegFrame } from '../../src/server/core/jpeg.js';

async function makePngDataUrl(width: number, height: number): Promise<string> {
  const png = await sharp({
    create: { width, height, channels: 3, background: '#ffffff' }
  })
    .png()
    .toBuffer();
  return `data:image/png;base64,${png.toString('base64')}`;
}

describe('dataUrlToJpegFrame', () => {
  it('downscales a 1440x900 PNG to width 900 and returns pixel geometry', async () => {
    const dataUrl = await makePngDataUrl(1440, 900);
    const frame = await dataUrlToJpegFrame(dataUrl);
    expect(frame.w).toBe(900);
    expect(Math.abs(frame.h - 562.5)).toBeLessThanOrEqual(1);
    expect(frame.jpeg[0]).toBe(0xff);
    expect(frame.jpeg[1]).toBe(0xd8);
  });

  it('does not enlarge a 400x300 PNG', async () => {
    const dataUrl = await makePngDataUrl(400, 300);
    const frame = await dataUrlToJpegFrame(dataUrl);
    expect(frame.w).toBe(400);
    expect(frame.h).toBe(300);
    expect(frame.jpeg[0]).toBe(0xff);
    expect(frame.jpeg[1]).toBe(0xd8);
  });

  it('rejects non-image data URLs with FrameDecodeError', async () => {
    await expect(dataUrlToJpegFrame('data:text/plain;base64,AAAA')).rejects.toBeInstanceOf(
      FrameDecodeError
    );
  });

  it('rejects a corrupt PNG payload with FrameDecodeError', async () => {
    await expect(
      dataUrlToJpegFrame('data:image/png;base64,AAAA')
    ).rejects.toBeInstanceOf(FrameDecodeError);
  });

  it('wraps corrupt payloads with the decode error message', async () => {
    await expect(
      dataUrlToJpegFrame('data:image/png;base64,AAAA')
    ).rejects.toThrow('Could not decode capture');
  });
});
