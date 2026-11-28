import { describe, it, expect } from 'vitest';
import { cleanAiText } from '../utils/aiAnalysis';

describe('cleanAiText', () => {
  it('transforme « antislash n » en vrai retour à la ligne et retire le gras Markdown', () => {
    expect(cleanAiText('a :\\n- b **gras**')).toBe('a :\n- b gras');
  });
  it('laisse intacts les vides et les non-textes', () => {
    expect(cleanAiText(null)).toBeNull();
    expect(cleanAiText(undefined)).toBeUndefined();
  });
});
