import { describe, expect, it } from 'vitest';
import { threadViewportInsets } from '../../web/src/lib/useThreadViewport.js';

describe('iOS visual viewport geometry', () => {
  it('tracks keyboard occlusion and nonzero top panning independently', () => {
    expect(threadViewportInsets(844, { height: 417, offsetTop: 104, scale: 1 })).toEqual({ top: 104, bottom: 323 });
  });

  it('handles an unpanned keyboard and clears adjustment when it closes', () => {
    expect(threadViewportInsets(844, { height: 420, offsetTop: 0, scale: 1 })).toEqual({ top: 0, bottom: 424 });
    expect(threadViewportInsets(844, { height: 844, offsetTop: 0, scale: 1 })).toBeNull();
  });

  it('ignores pinch zoom, mobile toolbar movement, and Safari overscroll noise', () => {
    expect(threadViewportInsets(844, { height: 417, offsetTop: 104, scale: 1.4 })).toBeNull();
    expect(threadViewportInsets(844, { height: 777, offsetTop: 17, scale: 1 })).toBeNull();
    expect(threadViewportInsets(844, { height: 417, offsetTop: -4, scale: 1 })).toEqual({ top: 0, bottom: 427 });
  });
});
