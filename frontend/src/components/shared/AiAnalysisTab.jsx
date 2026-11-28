import React, { useEffect, useState } from 'react';
import { collection, doc, onSnapshot, orderBy, query, updateDoc, deleteField } from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { Accordion, Alert, Badge, Button, Spinner } from 'react-bootstrap';
import toast from 'react-hot-toast';
import { db } from '../../firebaseConfig';
import { useAuth } from '../../hooks/useAuth';
import { AI_LABELS, cleanAiText, formatRunDate } from '../../utils/aiAnalysis';

// Couples fond + texte explicites (règle de contraste du projet)
const PANEL = { backgroundColor: '#f8f9fa', color: '#212529' };
const CODE = { backgroundColor: '#212529', color: '#f8f9fa', fontSize: '0.8rem', whiteSpace: 'pre', overflowX: 'auto', maxHeight: '420px' };

const Section = ({ title, children }) => (
  <div className="mb-3">
    <div className="fw-semibold mb-1" style={{ color: '#212529' }}>{title}</div>
    <div style={{ color: '#212529', whiteSpace: 'pre-line' }}>{children}</div>
  </div>
);

function AnalysisResult({ run }) {
  const r = run.result;
  if (!r) return null;
  const severity = AI_LABELS.severity[r.severity] || AI_LABELS.severity.normale;
  return (
    <div>
      <div className="d-flex flex-wrap gap-2 mb-3">
        <Badge bg="light" className="text-dark border">{AI_LABELS.category[r.category] || r.category}</Badge>
        <Badge bg={severity.bg} className={severity.text}>Gravité : {severity.label}</Badge>
        <Badge bg="light" className="text-dark border">Confiance : {AI_LABELS.confidence[r.confidence] || r.confidence}</Badge>
      </div>

      <Section title="Résumé">{cleanAiText(r.summary)}</Section>

      {run.repos?.length > 0 && (
        <Section title="Code analysé">
          <ul className="mb-0 small">
            {run.repos.map(repo => (
              <li key={repo.path}>
                <code style={{ color: '#6f42c1' }}>{repo.path}</code> ({AI_LABELS.repoType[repo.type] || repo.type}, {repo.branch} @ {repo.commit?.slice(0, 8)})
                {repo.soucheCommitsBehind > 0 && <span className="text-danger"> · {repo.soucheCommitsBehind} commit(s) de retard sur le souche</span>}
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title="Cause probable">{cleanAiText(r.probableCause)}</Section>

      {r.files?.length > 0 && (
        <Section title="Fichiers concernés">
          <ul className="mb-0 small">
            {r.files.map((f, i) => (
              <li key={i}>
                {f.url
                  ? <a href={f.url} target="_blank" rel="noreferrer"><code>{f.path}</code></a>
                  : <code>{f.path}</code>}
                {f.lines && <span className="text-muted"> (l. {f.lines})</span>} : {cleanAiText(f.why)}
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title={`Correctif : ${AI_LABELS.fixTarget[r.fix?.target] || r.fix?.target}`}>
        <p className="mb-2" style={{ whiteSpace: 'pre-line' }}>{cleanAiText(r.fix?.explanation)}</p>
        {r.fix?.diff && <pre className="p-3 rounded" style={CODE}>{r.fix.diff}</pre>}
      </Section>

      {r.questionsForClient?.length > 0 && (
        <Section title="Questions à poser au client">
          <ul className="mb-0">{r.questionsForClient.map((q, i) => <li key={i}>{cleanAiText(q)}</li>)}</ul>
        </Section>
      )}

      {r.screenshotsNotes && <Section title="Captures d'écran">{cleanAiText(r.screenshotsNotes)}</Section>}
    </div>
  );
}

function RunStatus({ run }) {
  if (run.status === 'queued' || run.status === 'running') {
    return (
      <Alert variant="info" className="d-flex align-items-center mb-0" style={{ color: '#055160' }}>
        <Spinner animation="border" size="sm" className="me-2" />
        {run.status === 'queued' ? 'Analyse en attente de démarrage…' : 'Analyse en cours (quelques minutes)…'}
        {run.pipelineUrl && <a href={run.pipelineUrl} target="_blank" rel="noreferrer" className="ms-2">voir le pipeline</a>}
      </Alert>
    );
  }
  if (run.status === 'failed') {
    return <Alert variant="danger" className="mb-0" style={{ color: '#58151c' }}>Analyse échouée : {run.error || 'erreur inconnue'}</Alert>;
  }
  return <AnalysisResult run={run} />;
}

function RunMeta({ run }) {
  const parts = [
    run.trigger === 'auto' ? 'Automatique' : 'Manuelle',
    formatRunDate(run.createdAt),
    run.model,
    run.turns != null && `${run.turns} tours`,
    run.durationMs != null && `${Math.round(run.durationMs / 1000)} s`,
    run.promptVersion && `prompt v${run.promptVersion}`,
  ].filter(Boolean);
  return <div className="small text-muted">{parts.join(' · ')}</div>;
}

// Onglet « 🤖 Analyse IA » : réservé au personnel (règles Firestore), jamais visible du client.
export default function AiAnalysisTab({ ticketId }) {
  const { currentUser } = useAuth();
  const [runs, setRuns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [requesting, setRequesting] = useState(false);

  useEffect(() => {
    const q = query(collection(db, 'tickets', ticketId, 'aiAnalyses'), orderBy('createdAt', 'desc'));
    return onSnapshot(q, (snap) => {
      setRuns(snap.docs.map(d => ({ id: d.id, ...d.data() })));
      setLoading(false);
    }, (err) => {
      console.error('Erreur lors du chargement des analyses IA:', err);
      setLoading(false);
    });
  }, [ticketId]);

  const latest = runs[0];
  const isBusy = latest && ['queued', 'running'].includes(latest.status);

  const requestAnalysis = async () => {
    setRequesting(true);
    try {
      await httpsCallable(getFunctions(), 'requestAiAnalysis')({ ticketId });
      toast.success('Analyse demandée');
    } catch (err) {
      toast.error(err.message || "Impossible de lancer l'analyse");
    } finally {
      setRequesting(false);
    }
  };

  const setFeedback = async (run, value) => {
    const current = run.feedback?.[currentUser.uid];
    await updateDoc(doc(db, 'tickets', ticketId, 'aiAnalyses', run.id), {
      [`feedback.${currentUser.uid}`]: current === value ? deleteField() : value,
    }).catch(err => toast.error(err.message));
  };

  if (loading) return <div className="p-4 text-center"><Spinner animation="border" /></div>;

  return (
    <div className="p-3 p-md-4">
      <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
        <div className="small" style={{ color: '#495057' }}>
          Analyse automatique du code par l'IA. Visible uniquement par l'équipe Paniscope.
        </div>
        <Button variant="primary" className="text-white" disabled={isBusy || requesting} onClick={requestAnalysis}>
          {requesting ? <Spinner animation="border" size="sm" /> : (latest ? '🔄 Relancer l\'analyse' : '🤖 Analyser avec l\'IA')}
        </Button>
      </div>

      {!latest && (
        <div className="p-4 rounded text-center" style={PANEL}>
          Aucune analyse pour ce ticket. Cliquez sur « Analyser avec l'IA » pour en lancer une.
        </div>
      )}

      {latest && (
        <div className="p-3 rounded border" style={PANEL}>
          <div className="d-flex flex-wrap justify-content-between align-items-center mb-3 gap-2">
            <RunMeta run={latest} />
            {latest.status === 'done' && (
              <div className="d-flex gap-2">
                {[['useful', '👍 Utile'], ['notUseful', '👎 Pas utile']].map(([value, label]) => (
                  <Button key={value} size="sm"
                    variant={latest.feedback?.[currentUser.uid] === value ? 'dark' : 'outline-dark'}
                    className={latest.feedback?.[currentUser.uid] === value ? 'text-white' : 'text-dark'}
                    onClick={() => setFeedback(latest, value)}>
                    {label}
                  </Button>
                ))}
              </div>
            )}
          </div>
          <RunStatus run={latest} />
        </div>
      )}

      {runs.length > 1 && (
        <Accordion className="mt-3">
          <Accordion.Item eventKey="history">
            <Accordion.Header>Analyses précédentes ({runs.length - 1})</Accordion.Header>
            <Accordion.Body style={PANEL}>
              {runs.slice(1).map(run => (
                <div key={run.id} className="mb-4 pb-3 border-bottom">
                  <RunMeta run={run} />
                  <div className="mt-2"><RunStatus run={run} /></div>
                </div>
              ))}
            </Accordion.Body>
          </Accordion.Item>
        </Accordion>
      )}
    </div>
  );
}
