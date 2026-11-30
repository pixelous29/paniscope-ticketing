/**
 * ANALYSE IA DES TICKETS
 * Crée les analyses (tickets/{id}/aiAnalyses/{runId}), déclenche le pipeline GitLab
 * paniscope/ai-support-analyst et reçoit son résultat. Voir implementation_plan.md.
 *
 * Variables (functions/.env, jamais versionné) :
 *   GITLAB_BASE_URL, GITLAB_ANALYST_PROJECT_ID, GITLAB_TRIGGER_TOKEN, GITLAB_ANALYST_REF, AI_ANALYST_SECRET
 */
const functions = require("firebase-functions/v1");
const admin = require("firebase-admin");
const axios = require("axios");
const crypto = require("crypto");
const { FieldValue } = require("firebase-admin/firestore");

const db = admin.firestore();
const STALE_RUN_MS = 30 * 60 * 1000; // une analyse « en cours » depuis plus de 30 min est considérée échouée
const STALE_ERROR = "Analyse sans réponse depuis plus de 30 minutes (serveur GitLab arrêté ou pipeline bloqué ?).";
const WATCHDOG_WINDOW_MS = 48 * 60 * 60 * 1000; // tickets surveillés par aiAnalysisWatchdog

const analysesRef = (ticketId) => db.collection("tickets").doc(ticketId).collection("aiAnalyses");

// Ticket créé par l'équipe via « Nouveau ticket interne » : ni compte client, ni e-mail client.
const isInternalTicket = (ticket) => !ticket.clientUid && !ticket.clientEmail;

const toIso = (value) => (value && value.toDate ? value.toDate().toISOString() : value || null);

const messageRole = (msg) => (msg.author === "Client" ? "client" : msg.author === "Système" ? "system" : "staff");

const toMessage = (msg) => ({
  author: msg.displayName || msg.author || null,
  role: messageRole(msg),
  timestamp: toIso(msg.timestamp),
  text: msg.text || "",
  attachmentUrls: msg.attachmentUrls || (msg.attachmentUrl ? [msg.attachmentUrl] : []),
});

// Comparaison du secret partagé à temps constant (même mécanisme que createTicketFromPani).
const isAuthorizedAnalyst = (req) => {
  const expected = String(process.env.AI_ANALYST_SECRET || "").trim();
  const provided = String(req.get("x-ai-analyst-secret") || "").trim();
  if (!expected || !provided) return false;
  return crypto.timingSafeEqual(
    crypto.createHash("sha256").update(expected).digest(),
    crypto.createHash("sha256").update(provided).digest(),
  );
};

// Identifiant transmis à GitLab : « numéroTicket~idAnalyse », pour retrouver l'analyse sans index global.
const externalRunId = (ticketId, docId) => `${ticketId}~${docId}`;

const findRun = async (runId) => {
  const [ticketId, docId] = String(runId).split("~");
  if (!ticketId || !docId || !/^[A-Za-z0-9_-]+$/.test(ticketId + docId)) return null;
  const snap = await analysesRef(ticketId).doc(docId).get();
  return snap.exists ? snap : null;
};

const APP_BASE_URL = (process.env.APP_BASE_URL || "https://support.paniscope.fr").replace(/\/+$/, "");

const escapeHtml = (value) => String(value || "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");

// Raccourcit un texte en coupant de préférence à la fin d'une phrase.
const shorten = (text, max) => {
  const clean = String(text || "").replace(/\\n/g, " ").replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const lastSentence = cut.lastIndexOf(". ");
  return lastSentence > max * 0.5 ? cut.slice(0, lastSentence + 1) : `${cut.replace(/\s+\S*$/, "")}…`;
};

const MATRIX_LABELS = {
  category: { bug: "Bug", evolution: "Évolution", question: "Question d'usage", configuration: "Configuration", autre: "Autre" },
  severity: { critique: "critique", haute: "haute", normale: "normale", faible: "faible" },
  confidence: { low: "faible", medium: "moyenne", high: "élevée" },
  fixTarget: {
    "souche": "à faire sur le souche",
    "client": "à faire dans le dépôt du client",
    "fetch-souche": "déjà corrigé dans le souche, à récupérer par fetch",
    "aucun": "aucun correctif de code",
  },
};

// Résumé court de l'analyse pour le salon Matrix : jamais de code ni de diff (le détail est dans l'application).
function buildMatrixSummary(ticketId, result) {
  const label = (group, key) => MATRIX_LABELS[group][key] || key || "?";
  const headline = `${label("category", result.category)} · gravité ${label("severity", result.severity)} · confiance ${label("confidence", result.confidence)}`;
  const cause = shorten(result.probableCause, 380);
  const fix = shorten(result.fix && result.fix.explanation, 220);
  const mainFile = Array.isArray(result.files) && result.files[0] ? result.files[0].path : null;
  const url = `${APP_BASE_URL}/manager/ticket/${encodeURIComponent(ticketId)}?tab=ai`;

  const body = [
    `🤖 Analyse IA du ticket #${ticketId}`,
    headline,
    `Cause : ${cause}`,
    mainFile ? `Fichier principal : ${mainFile}` : null,
    `Correctif : ${label("fixTarget", result.fix && result.fix.target)}${fix ? ` - ${fix}` : ""}`,
    `Détail complet : ${url}`,
  ].filter(Boolean).join("\n");

  const html = [
    `<strong>🤖 Analyse IA du ticket #${escapeHtml(ticketId)}</strong>`,
    escapeHtml(headline),
    `<strong>Cause :</strong> ${escapeHtml(cause)}`,
    mainFile ? `<strong>Fichier principal :</strong> <code>${escapeHtml(mainFile)}</code>` : null,
    `<strong>Correctif :</strong> ${escapeHtml(label("fixTarget", result.fix && result.fix.target))}${fix ? ` - ${escapeHtml(fix)}` : ""}`,
    `<a href="${escapeHtml(url)}">Détail complet dans l'application</a>`,
  ].filter(Boolean).join("<br>");

  return { body, html };
}

// Alerte courte quand une analyse échoue : l'équipe doit le savoir sans ouvrir l'application.
function buildMatrixFailure(ticketId, error) {
  const reason = shorten(error, 300) || "raison inconnue";
  const url = `${APP_BASE_URL}/manager/ticket/${encodeURIComponent(ticketId)}?tab=ai`;
  const body = [
    `⚠️ Analyse IA du ticket #${ticketId} en échec`,
    `Raison : ${reason}`,
    `Relancer depuis l'onglet Analyse IA : ${url}`,
  ].join("\n");
  const html = [
    `<strong>⚠️ Analyse IA du ticket #${escapeHtml(ticketId)} en échec</strong>`,
    `<strong>Raison :</strong> ${escapeHtml(reason)}`,
    `<a href="${escapeHtml(url)}">Relancer depuis l'onglet Analyse IA</a>`,
  ].join("<br>");
  return { body, html };
}

/**
 * Poste un message dans le salon Matrix de l'équipe, en réponse (fil de discussion) au message du ticket
 * quand son identifiant a été mémorisé (tickets/{id}/private/matrix).
 * Ne lève jamais d'erreur : un problème Matrix ne doit pas empêcher l'enregistrement de l'analyse.
 */
async function postToMatrix(ticketId, { body, html }) {
  const server = String(process.env.MATRIX_HOMESERVER_URL || "https://mtxdev.paniscope.fr").replace(/\/+$/, "");
  const token = process.env.MATRIX_ACCESS_TOKEN;
  if (!token) return;
  try {
    const matrixDoc = await db.doc(`tickets/${ticketId}/private/matrix`).get();
    const root = matrixDoc.exists ? matrixDoc.data() : {};
    const roomId = root.roomId || process.env.MATRIX_ROOM_ID;
    if (!roomId) return;

    const content = { msgtype: "m.text", body, format: "org.matrix.custom.html", formatted_body: html };
    if (root.eventId) {
      content["m.relates_to"] = {
        "rel_type": "m.thread",
        "event_id": root.eventId,
        "is_falling_back": true,
        "m.in_reply_to": { event_id: root.eventId },
      };
    }
    await axios.post(
      `${server}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message`,
      content,
      { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, timeout: 10000 },
    );
    console.log(`[IA] Message du ticket ${ticketId} posté dans le salon Matrix${root.eventId ? " (en réponse au ticket)" : ""}.`);
  } catch (error) {
    const detail = error.response ? JSON.stringify(error.response.data) : error.message;
    console.error(`[IA] Envoi Matrix impossible pour le ticket ${ticketId} :`, detail);
  }
}

const postAnalysisToMatrix = (ticketId, result) => postToMatrix(ticketId, buildMatrixSummary(ticketId, result));

// Marque une analyse en échec et prévient l'équipe dans le salon.
async function failRun(runRef, ticketId, error) {
  await runRef.update({ status: "failed", error, finishedAt: FieldValue.serverTimestamp() });
  await postToMatrix(ticketId, buildMatrixFailure(ticketId, error));
}

// Crée une analyse « en attente » puis déclenche le pipeline GitLab avec le seul identifiant.
async function startAnalysis(ticketId, trigger, requestedBy, runRef = analysesRef(ticketId).doc()) {
  const runId = externalRunId(ticketId, runRef.id);
  await runRef.set({
    runId,
    ticketId,
    status: "queued",
    trigger,
    requestedBy: requestedBy || null,
    createdAt: FieldValue.serverTimestamp(),
    error: null,
  });

  const baseUrl = String(process.env.GITLAB_BASE_URL || "").replace(/\/+$/, "");
  const projectId = process.env.GITLAB_ANALYST_PROJECT_ID;
  const token = process.env.GITLAB_TRIGGER_TOKEN;
  if (!baseUrl || !projectId || !token) {
    await failRun(runRef, ticketId, "Configuration GitLab incomplète côté outil de tickets.");
    return runId;
  }

  try {
    const params = new URLSearchParams({
      "token": token,
      "ref": process.env.GITLAB_ANALYST_REF || "main",
      "variables[RUN_ID]": runId,
      "variables[TICKET_ID]": ticketId,
    });
    const { data } = await axios.post(`${baseUrl}/api/v4/projects/${encodeURIComponent(projectId)}/trigger/pipeline`, params, { timeout: 15000 });
    await runRef.update({ pipelineUrl: data.web_url || null });
  } catch (error) {
    console.error(`[IA] Déclenchement du pipeline impossible (ticket ${ticketId}) :`, error.message);
    await failRun(runRef, ticketId, `Déclenchement du pipeline impossible : ${error.message}`);
  }
  return runId;
}

/**
 * Analyse automatique à la création d'un ticket client (jamais pour un ticket interne).
 * L'identifiant de l'analyse est dérivé de l'événement : une relance de Firebase ne crée pas de doublon.
 */
exports.requestAiAnalysisOnTicketCreate = functions.firestore
  .document("tickets/{ticketId}")
  .onCreate(async (snap, context) => {
    const ticket = snap.data();
    if (isInternalTicket(ticket)) return null;
    const runRef = analysesRef(context.params.ticketId).doc(`auto-${context.eventId}`.replace(/[^A-Za-z0-9_-]/g, ""));
    if ((await runRef.get()).exists) return null;
    // Laisse au client le temps d'écrire la conversation (même délai que notifyManagersOnNewTicket)
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await startAnalysis(context.params.ticketId, "auto", null, runRef);
    return null;
  });

/**
 * Bouton « Analyser avec l'IA » / « Relancer l'analyse » (managers et développeurs).
 */
exports.requestAiAnalysis = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Vous devez être connecté.");
  }
  const caller = await db.collection("users").doc(context.auth.uid).get();
  if (!caller.exists || !["manager", "developer"].includes(caller.data().role)) {
    throw new functions.https.HttpsError("permission-denied", "Réservé à l'équipe Paniscope.");
  }
  const ticketId = String((data && data.ticketId) || "");
  if (!ticketId || !(await db.collection("tickets").doc(ticketId).get()).exists) {
    throw new functions.https.HttpsError("not-found", "Ticket introuvable.");
  }

  // Une seule analyse à la fois par ticket ; une analyse bloquée depuis 30 min est marquée échouée.
  const pending = await analysesRef(ticketId).where("status", "in", ["queued", "running"]).get();
  for (const run of pending.docs) {
    const createdAt = run.data().createdAt;
    if (createdAt && Date.now() - createdAt.toMillis() > STALE_RUN_MS) {
      await failRun(run.ref, ticketId, STALE_ERROR);
    } else {
      throw new functions.https.HttpsError("already-exists", "Une analyse est déjà en cours sur ce ticket.");
    }
  }

  const runId = await startAnalysis(ticketId, "manual", context.auth.uid);
  return { runId };
});

/**
 * Appelé par le pipeline GitLab : renvoie le contexte d'UNE analyse (ticket, notes, dépôts).
 */
exports.aiAnalysisContext = functions.https.onRequest(async (req, res) => {
  if (req.method !== "GET") return res.status(405).json({ error: "Méthode non autorisée." });
  if (!isAuthorizedAnalyst(req)) return res.status(401).json({ error: "Non autorisé." });

  const runDoc = await findRun(String(req.query.runId || ""));
  if (!runDoc) return res.status(404).json({ error: "Analyse introuvable." });
  if (!["queued", "running"].includes(runDoc.data().status)) {
    return res.status(409).json({ error: "Analyse déjà terminée." });
  }

  const ticketId = runDoc.data().ticketId;
  const ticketSnap = await db.collection("tickets").doc(ticketId).get();
  if (!ticketSnap.exists) return res.status(404).json({ error: "Ticket introuvable." });
  const ticket = ticketSnap.data();

  const privateSnap = await db.doc(`tickets/${ticketId}/private/internal`).get();
  const internalNotes = privateSnap.exists ? privateSnap.data().internalNotes || [] : [];

  let repos = [];
  if (ticket.companyDomain) {
    const reposSnap = await db.collection("companyRepos").doc(ticket.companyDomain).get();
    repos = reposSnap.exists ? reposSnap.data().repos || [] : [];
  }
  // Avec dépôts, ou ticket interne (souche seul) : analyse du code. Sinon : tri simple.
  const scope = repos.length > 0 || isInternalTicket(ticket) ? "code" : "triage";

  await runDoc.ref.update({ status: "running", startedAt: FieldValue.serverTimestamp() });

  return res.json({
    runId: runDoc.data().runId,
    ticketId,
    scope,
    repos,
    ticket: {
      id: ticketId,
      subject: ticket.subject || "",
      type: ticket.type || null,
      priority: ticket.priority || null,
      companyName: ticket.clientName || null,
      createdAt: toIso(ticket.submittedAt),
      messages: (ticket.conversation || []).map(toMessage),
      internalNotes: internalNotes.map(toMessage),
    },
  });
});

/**
 * Appelé par le pipeline GitLab : enregistre le résultat (ou l'échec) d'une analyse.
 */
exports.aiAnalysisResult = functions.https.onRequest(async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "Méthode non autorisée." });
  if (!isAuthorizedAnalyst(req)) return res.status(401).json({ error: "Non autorisé." });

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const runDoc = await findRun(String(body.runId || ""));
  if (!runDoc) return res.status(404).json({ error: "Analyse introuvable." });
  if (!["queued", "running"].includes(runDoc.data().status)) {
    return res.status(409).json({ error: "Analyse déjà terminée." });
  }

  const meta = body.meta && typeof body.meta === "object" ? body.meta : {};
  const update = {
    status: body.status === "done" ? "done" : "failed",
    finishedAt: FieldValue.serverTimestamp(),
    model: meta.model || null,
    promptVersion: meta.promptVersion || null,
    authMode: meta.authMode || null,
    repos: Array.isArray(meta.repos) ? meta.repos : [],
    costUsd: typeof meta.costUsd === "number" ? meta.costUsd : null,
    turns: typeof meta.turns === "number" ? meta.turns : null,
    durationMs: typeof meta.durationMs === "number" ? meta.durationMs : null,
    error: body.status === "done" ? null : String(body.error || "Erreur inconnue").slice(0, 1000),
  };
  if (meta.pipelineUrl) update.pipelineUrl = meta.pipelineUrl;
  if (body.status === "done" && body.result && typeof body.result === "object") update.result = body.result;

  await runDoc.ref.update(update);
  if (update.status === "done" && update.result) {
    await postAnalysisToMatrix(runDoc.data().ticketId, update.result);
  } else if (update.status === "failed") {
    await postToMatrix(runDoc.data().ticketId, buildMatrixFailure(runDoc.data().ticketId, update.error));
  }
  return res.json({ status: "ok" });
});

/**
 * Toutes les 30 minutes : une analyse restée « en attente » ou « en cours » plus de 30 minutes
 * (serveur GitLab arrêté, pipeline bloqué…) est marquée en échec et signalée dans le salon.
 * Ne regarde que les tickets des dernières 48 h (les analyses automatiques), sans index Firestore supplémentaire ;
 * une relance manuelle sur un ancien ticket est vérifiée au clic suivant (requestAiAnalysis).
 */
exports.aiAnalysisWatchdog = functions.pubsub
  .schedule("every 30 minutes")
  .timeZone("Europe/Paris")
  .onRun(async () => {
    const since = new Date(Date.now() - WATCHDOG_WINDOW_MS);
    const tickets = await db.collection("tickets").where("submittedAt", ">=", since).get();
    let stale = 0;
    for (const ticket of tickets.docs) {
      const pending = await analysesRef(ticket.id).where("status", "in", ["queued", "running"]).get();
      for (const run of pending.docs) {
        const createdAt = run.data().createdAt;
        if (createdAt && Date.now() - createdAt.toMillis() > STALE_RUN_MS) {
          await failRun(run.ref, ticket.id, STALE_ERROR);
          stale++;
        }
      }
    }
    if (stale > 0) console.log(`[IA] ${stale} analyse(s) bloquée(s) marquée(s) en échec.`);
    return null;
  });
