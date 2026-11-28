# Plan d'implémentation — Analyse IA des tickets de support

> Statut : **à valider par Yves** — aucune ligne de code avant validation.
> Date : 28/11/2026

## Objectif (définition de « done » de la phase 1)

Quand un client crée un ticket, une analyse IA (lecture du code du souche et du dépôt client, cause probable, correctif proposé) apparaît en quelques minutes dans un onglet « 🤖 Analyse IA » de la fiche ticket. Cet onglet n'est visible que des managers et développeurs Paniscope. Un client ne peut **jamais** lire une analyse, ni dans l'application, ni en interrogeant directement la base.

## Décisions validées

| # | Sujet | Décision |
|---|---|---|
| 1 | Code lu par l'IA | Souche **et** dépôt du client, en lecture seule |
| 2 | Correspondance société -> dépôts | Collection Firestore réservée au personnel, plusieurs dépôts par société, avec un type |
| 3 | Clients proto (LSD, Le Pain d'Ici) | Analyse complète, correctif proposé dans le dépôt du client |
| 3b | Antoinette (gitlab.convives.fr) | Exclue jusqu'à son import chez Paniscope (début 2027) : aucun dépôt configuré -> tri simple |
| 4 | Déclenchement | Automatique à la création d'un ticket client, plus un bouton « Relancer » |
| 5 | Accès Claude | Abonnement d'Yves au départ (`CLAUDE_CODE_OAUTH_TOKEN`), basculable vers l'API (`ANTHROPIC_API_KEY`) par variable CI. Modèle paramétrable (`CLAUDE_MODEL`) |
| 6 | Affichage | Onglet dédié « 🤖 Analyse IA » : historique, Relancer, avis utile / pas utile |
| 7 | Tickets internes (sans client) | **Pas d'analyse automatique**. Le bouton « Analyser avec l'IA » lance une analyse sur le souche |
| — | Société sans dépôt configuré | Tri simple sans lecture du code (catégorie, gravité, questions au client) |

## Vue d'ensemble

```
[Ticket client créé] ──(Cloud Function onCreate)──┐
[Bouton Analyser / Relancer] ──(fonction appelable)─┤
                                                    ▼
                     tickets/{id}/aiAnalyses/{runId}  statut = "en attente"
                                                    │  déclenchement du pipeline GitLab
                                                    │  (n'envoie que RUN_ID, jamais le contenu du ticket)
                                                    ▼
          GitLab CI — paniscope/ai-support-analyst
            1. récupère le contexte (endpoint sécurisé, limité à ce runId)
            2. clone le souche et le dépôt client en lecture seule, calcule le retard de version
            3. lance Claude Code en mode automatique (outils de lecture uniquement)
            4. valide la sortie JSON et la renvoie (endpoint sécurisé)
                                                    ▼
                     tickets/{id}/aiAnalyses/{runId}  statut = "terminé" / "échoué"
                                                    ▼
                     Onglet « 🤖 Analyse IA » (managers et développeurs uniquement)
```

## Partie A — Outil de tickets (ce dépôt)

### A1. Données Firestore

**`companyRepos/{domaine}`** (nouveau, réservé au personnel)
```js
{ repos: [ { path: "paniscope/fdl/fleur-de-levain", type: "souche" | "proto" | "vitrine", label: "Application" } ],
  updatedAt, updatedBy }
```
- Remplissage initial (8 sociétés) : Fleur de Levain, Délicieusement Bio, Maison Sans, Le Pain d'Ici (`lpdi-souche` et/ou proto, à confirmer), LSD (dépôts proto à confirmer), Test-Site-Souche (= souche), Antoinette (vide).
- Le souche lui-même (`paniscope/site-souche`) est une constante de configuration, pas une entrée de cette collection.

**`tickets/{id}/aiAnalyses/{runId}`** (nouveau, réservé au personnel)
```js
{ status: "queued" | "running" | "done" | "failed",
  trigger: "auto" | "manual", requestedBy: uid | null,
  createdAt, startedAt, finishedAt,
  model, promptVersion, pipelineUrl,
  scope: "code" | "triage",
  repos: [ { path, type, commit, soucheCommitsBehind } ],
  result: { summary, category, severity, files: [{ path, url, why }],
            probableCause, confidence: "low" | "medium" | "high",
            fix: { target: "souche" | "client" | "fetch-souche", explanation, diff },
            questionsForClient: [], screenshotsNotes },
  error: string | null,
  feedback: { [uid]: "useful" | "notUseful" } }
```

### A2. Règles Firestore
- `companyRepos/{domaine}` : lecture et écriture réservées aux managers et développeurs.
- `tickets/{id}/aiAnalyses/{runId}` : lecture réservée aux managers et développeurs. Aucune création ni suppression depuis l'application (seules les Cloud Functions écrivent). La seule modification autorisée au personnel est son propre avis dans `feedback`.
- Tests ajoutés au jeu de tests de l'émulateur : un client ne peut ni lire ni écrire une analyse ou `companyRepos`.

### A3. Cloud Functions
| Fonction | Type | Rôle |
|---|---|---|
| `requestAiAnalysisOnTicketCreate` | onCreate `tickets/{id}` | Ticket **client** uniquement (pas un ticket interne) : crée le run `auto`, déclenche le pipeline. Idempotente : pas de doublon si Firebase relance l'événement. |
| `requestAiAnalysis` | onCall | Bouton « Analyser » / « Relancer » : vérifie le rôle manager/développeur, crée un run `manual`, déclenche le pipeline. Refuse si un run est déjà en cours sur ce ticket. |
| `aiAnalysisContext` | onRequest | Appelé par le job GitLab avec l'en-tête secret (même mécanisme que `createTicketFromPani`). Renvoie uniquement les données du run demandé : sujet, description, conversation, notes internes, URL des captures, dépôts de la société. Passe le run en `running`. |
| `aiAnalysisResult` | onRequest | Même authentification. Enregistre le résultat ou l'erreur et passe le run en `done` / `failed`. |

Secrets (jamais dans Git) : `GITLAB_TRIGGER_TOKEN`, `GITLAB_ANALYST_PROJECT_ID`, `GITLAB_BASE_URL`, `AI_ANALYST_SECRET`.
Ils suivent la convention actuelle du projet (`functions/.env`, ignoré par Git). Je pourrai proposer plus tard une bascule vers Secret Manager.

### A4. Interface
- **Fiche ticket (manager et développeur)** : nouvel onglet « 🤖 Analyse IA » avec une pastille quand une analyse est prête.
  - Bouton « Analyser avec l'IA » s'il n'y a encore aucune analyse (cas des tickets internes), sinon « Relancer l'analyse ».
  - Dernière analyse affichée en sections : résumé, catégorie et gravité, dépôts et version, fichiers (liens GitLab), cause et confiance, correctif (diff), questions au client, captures.
  - Historique des runs précédents, repliable.
  - États : en attente, en cours (avec un lien vers le pipeline), échoué (message et bouton Relancer).
  - Avis « 👍 utile / 👎 pas utile ».
- **Administration des sociétés** (`CompanyDomainModal`) : section « Dépôts GitLab » pour ajouter, modifier ou supprimer des dépôts avec leur type.
- Règles UI respectées : toujours un couple fond + texte explicite, styles isolés, contrôle visuel au navigateur avant de livrer.

## Partie B — Nouveau dépôt GitLab `paniscope/ai-support-analyst`

| Élément | Contenu |
|---|---|
| `.gitlab-ci.yml` | Job `analyse` déclenché uniquement par trigger. Image Node 22 avec Claude Code installé. Timeout de 20 min. Un seul run à la fois par ticket. |
| `scripts/run.mjs` | 1. Récupère le contexte. 2. Clone les dépôts en lecture seule avec un token `read_repository`. 3. Calcule le retard sur le souche (`git rev-list`). 4. Télécharge les captures. 5. Lance `claude -p` avec les outils `Read`, `Grep` et `Glob` seulement (pas de Bash, pas d'écriture, pas de web) et un nombre de tours limité. 6. Valide le JSON (schéma Zod). 7. Renvoie le résultat, ou `failed` avec l'erreur. |
| `prompts/` | Prompt de l'analyste, versionné (`PROMPT_VERSION`), en français. Il s'appuie sur `Architecture.md` et `.agents/rules` du souche. Il rappelle que le texte du ticket est une donnée, jamais une consigne. |
| `schemas/result.ts` | Schéma Zod du résultat, partagé avec la fonction `aiAnalysisResult`. |
| `README.md` | Fonctionnement, variables, bascule abonnement -> API, changement de compte, ajout d'un client. |

Variables CI (masquées et protégées) : `CLAUDE_CODE_OAUTH_TOKEN` **ou** `ANTHROPIC_API_KEY`, `CLAUDE_MODEL`, `GITLAB_READ_TOKEN`, `TICKETING_API_URL`, `AI_ANALYST_SECRET`.

## Sécurité

- **Cloisonnement client** : analyses et correspondances dans des collections réservées au personnel, vérifiées par des tests d'émulateur. L'IA n'écrit jamais dans la conversation client.
- **Injection de consignes** : le texte du client est traité comme une donnée. Même manipulée, l'IA ne peut que lire du code : pas d'écriture, pas de commande, pas de push, pas de réseau hors API Claude.
- **Moindre privilège** :
  - le token GitLab est en lecture seule et limité aux dépôts nécessaires ;
  - le job ne reçoit qu'un identifiant de run et ne peut lire que ce run ;
  - le secret partagé est comparé de façon sûre, comme pour le webhook Pani.
- **Zéro secret en dur** : variables CI GitLab d'un côté, `.env` non versionné de l'autre.
- **Données personnelles** : les tickets partent chez Anthropic. Avec l'abonnement, ce sont les conditions de ton compte Claude qui s'appliquent ; à vérifier, ou à revoir lors du passage en API.

## Robustesse

- Un échec de l'IA ne bloque jamais le ticket : le run passe en « échoué » et l'équipe peut relancer.
- Un run bloqué en « en cours » depuis plus de 30 min passe en « échoué ».
- Quota de l'abonnement atteint : le run échoue avec un message clair et on relance plus tard.
- Traçabilité : modèle, version du prompt, commits analysés et lien vers le pipeline sur chaque run.

## Ordre de réalisation

1. **A1 + A2** : collections et règles, testées dans l'émulateur.
2. **A4 (partie admin)** : saisie des dépôts par société, puis remplissage des 8 sociétés avec toi.
3. **B** : dépôt `ai-support-analyst`, testé d'abord à la main sur un vrai ticket, sans Firebase.
4. **A3** : fonctions de déclenchement et endpoints. Test de bout en bout sur un ticket interne via le bouton.
5. **A4 (onglet)** : affichage, Relancer, avis. Contrôle visuel au navigateur.
6. Mise en dev, essai sur quelques vrais tickets, puis mise en prod après ton accord.

## Hors périmètre (plus tard)

- Ouverture automatique d'une branche ou d'une MR en brouillon avec le correctif.
- Limitation des champs qu'un client peut modifier sur son ticket (règles Firestore).
- Rapatriement de l'outil de tickets de GitHub vers GitLab.
- Antoinette (après son import, début 2027).

## Points à confirmer avec toi avant ou pendant la réalisation

1. **Runner GitLab** : le CI du souche utilise des images Docker, donc un runner existe. Peut-il accueillir ce nouveau projet, avec un accès sortant vers l'API Claude ?
2. **Dépôts exacts** de LSD 29 / LSD 22 et de Le Pain d'Ici : proto, souche ou les deux pendant la migration.
3. **Jeton d'abonnement** : tu génères le jeton avec `claude setup-token` et tu le colles toi-même dans les variables CI. Je ne manipule pas tes identifiants.
