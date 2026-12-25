import { describe, expect, it } from 'vitest';
import { SHARED_PLACEHOLDER } from '../src/shared/index.js';

describe('smoke', () => {
  it('imports shared module', () => {
    expect(SHARED_PLACEHOLDER).toBe(1);
  });
});
