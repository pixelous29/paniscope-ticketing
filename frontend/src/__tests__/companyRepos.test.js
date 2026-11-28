import { describe, it, expect } from 'vitest';
import { normalizeRepoPath } from '../utils/companyRepos';

describe('normalizeRepoPath', () => {
  it('garde un chemin déjà propre', () => {
    expect(normalizeRepoPath('paniscope/fdl/fleur-de-levain')).toBe('paniscope/fdl/fleur-de-levain');
  });
  it('nettoie une URL ssh avec port', () => {
    expect(normalizeRepoPath('ssh://git@gitlab.paniscope.fr:2222/paniscope/lsd/boulangerie-bio-29.git')).toBe('paniscope/lsd/boulangerie-bio-29');
  });
  it('nettoie une URL ssh courte', () => {
    expect(normalizeRepoPath('git@gitlab.paniscope.fr:paniscope/site-souche.git')).toBe('paniscope/site-souche');
  });
  it('nettoie une URL https', () => {
    expect(normalizeRepoPath(' https://gitlab.paniscope.fr/paniscope/lpdi/lpdi-souche/ ')).toBe('paniscope/lpdi/lpdi-souche');
  });
});
