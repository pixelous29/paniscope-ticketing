// Types de dépôts GitLab rattachés à une société (collection companyRepos, réservée au personnel).
export const REPO_TYPES = {
  souche: 'Application souche',
  proto: 'Application proto',
  vitrine: 'Site vitrine',
};

// Accepte un chemin (groupe/projet) ou une URL GitLab collée (https ou ssh) et renvoie "groupe/projet".
export const normalizeRepoPath = (value) =>
  value.trim()
    .replace(/^(ssh:\/\/)?git@[^/:]+(:\d+)?[/:]/, '')
    .replace(/^https?:\/\/[^/]+\//, '')
    .replace(/\.git$/, '')
    .replace(/^\/+|\/+$/g, '');
