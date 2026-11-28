import React from 'react';
import { Form, Button, InputGroup } from 'react-bootstrap';
import { GitBranch, Plus, Trash2 } from 'lucide-react';
import { REPO_TYPES, normalizeRepoPath } from '../../utils/companyRepos';

// Liste éditable des dépôts GitLab d'une société (collection companyRepos, réservée au personnel).
export default function CompanyReposEditor({ repos, onChange }) {
  const updateRepo = (index, field, value) => {
    onChange(repos.map((repo, i) => (i === index ? { ...repo, [field]: value } : repo)));
  };

  return (
    <Form.Group className="mb-3">
      <Form.Label className="d-flex align-items-center">
        <GitBranch className="me-2" size={18} />
        Dépôts GitLab (analyse IA)
      </Form.Label>
      {repos.map((repo, index) => (
        <InputGroup key={index} className="mb-2" size="sm">
          <Form.Control
            type="text"
            placeholder="paniscope/groupe/projet ou URL GitLab"
            autoFocus={!repo.path}
            value={repo.path}
            onChange={(e) => updateRepo(index, 'path', e.target.value)}
            onBlur={(e) => updateRepo(index, 'path', normalizeRepoPath(e.target.value))}
          />
          <Form.Select
            style={{ flex: '0 0 200px' }}
            value={repo.type}
            onChange={(e) => updateRepo(index, 'type', e.target.value)}
          >
            {Object.entries(REPO_TYPES).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </Form.Select>
          <Button
            variant="outline-danger"
            title="Retirer ce dépôt"
            onClick={() => onChange(repos.filter((_, i) => i !== index))}
          >
            <Trash2 size={16} />
          </Button>
        </InputGroup>
      ))}
      <Button
        variant="outline-secondary"
        size="sm"
        onClick={() => onChange([...repos, { path: '', type: 'souche' }])}
      >
        <Plus size={16} className="me-1" />
        Ajouter un dépôt
      </Button>
      <Form.Text className="d-block text-muted">
        Visible uniquement par l'équipe Paniscope. Sans dépôt, l'IA fait un simple tri sans lire le code.
      </Form.Text>
    </Form.Group>
  );
}
