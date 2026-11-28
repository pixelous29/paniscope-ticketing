// Libellés de l'onglet « 🤖 Analyse IA » (valeurs produites par paniscope/ai-support-analyst, src/schema.mjs).
export const AI_LABELS = {
  category: {
    bug: 'Bug',
    evolution: 'Évolution',
    question: "Question d'usage",
    configuration: 'Configuration',
    autre: 'Autre',
  },
  // Couples fond + texte explicites
  severity: {
    critique: { label: 'critique', bg: 'danger', text: 'text-white' },
    haute: { label: 'haute', bg: 'warning', text: 'text-dark' },
    normale: { label: 'normale', bg: 'info', text: 'text-dark' },
    faible: { label: 'faible', bg: 'secondary', text: 'text-white' },
  },
  confidence: { low: 'faible', medium: 'moyenne', high: 'élevée' },
  fixTarget: {
    souche: 'à faire sur le souche',
    client: 'à faire dans le dépôt du client',
    'fetch-souche': 'déjà corrigé dans le souche, à fetcher',
    aucun: 'aucun correctif de code',
  },
  repoType: {
    'souche-standard': 'souche standard',
    souche: 'application souche',
    proto: 'application proto',
    vitrine: 'site vitrine',
  },
};

export const formatRunDate = (value) => {
  const date = value?.toDate ? value.toDate() : value ? new Date(value) : null;
  return date ? date.toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : '';
};
