import { describe, it, expect } from 'vitest';
import { AIAction } from '../src/types.js';

describe('types', () => {
  it('defines an AIAction shape', () => {
    const action: AIAction = { type: 'getState' };
    expect(action.type).toBe('getState');
  });

  it('supports navigate action', () => {
    const action: AIAction = { type: 'navigate', url: 'https://example.com' };
    expect(action.url).toBe('https://example.com');
  });
});
