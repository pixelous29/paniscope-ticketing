// Tests des règles Firestore (firestore.rules) dans l'émulateur local.
// Objectif principal : un client ne doit jamais accéder aux données réservées au personnel
// (notes internes, analyses IA, dépôts GitLab des sociétés).
import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc, deleteDoc, deleteField, writeBatch, arrayUnion } from 'firebase/firestore';

const rules = readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8');
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');

let env, client, dev, man;

before(async () => {
  env = await initializeTestEnvironment({ projectId: 'demo-paniscope', firestore: { rules, host, port: Number(port) } });
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'users/client1'), { role: 'client', companyDomain: 'boulangerie.fr' });
    await setDoc(doc(db, 'users/dev1'), { role: 'developer' });
    await setDoc(doc(db, 'users/man1'), { role: 'manager' });
    await setDoc(doc(db, 'tickets/0000001'), { clientUid: 'client1', companyDomain: 'boulangerie.fr', conversation: [] });
    await setDoc(doc(db, 'tickets/0000001/private/internal'), { internalNotes: [{ text: 'secret' }] });
    await setDoc(doc(db, 'tickets/0000002'), { clientUid: 'client1', companyDomain: 'boulangerie.fr', conversation: [], internalNotes: [{ text: 'ancien' }] });
    await setDoc(doc(db, 'tickets/0000001/aiAnalyses/run1'), { status: 'done', result: { summary: 'analyse' } });
    await setDoc(doc(db, 'companyRepos/boulangerie.fr'), { repos: [{ path: 'paniscope/boulangerie', type: 'souche' }] });
  });
  client = env.authenticatedContext('client1').firestore();
  dev = env.authenticatedContext('dev1').firestore();
  man = env.authenticatedContext('man1').firestore();
});

after(async () => { await env.cleanup(); });

describe('Notes internes', () => {
  test('le client lit son ticket', () => assertSucceeds(getDoc(doc(client, 'tickets/0000001'))));
  test('le client ne lit pas les notes privées', () => assertFails(getDoc(doc(client, 'tickets/0000001/private/internal'))));
  test('le client ne crée pas de note privée', () => assertFails(setDoc(doc(client, 'tickets/0000001/private/internal'), { internalNotes: [] })));
  test("le client ne réécrit pas l'ancien champ", () => assertFails(updateDoc(doc(client, 'tickets/0000001'), { internalNotes: [{ text: 'x' }] })));
  test('le client répond normalement', () => assertSucceeds(updateDoc(doc(client, 'tickets/0000001'), { conversation: arrayUnion({ text: 'merci' }) })));
  test('le client répond sur un ticket non migré', () => assertSucceeds(updateDoc(doc(client, 'tickets/0000002'), { conversation: arrayUnion({ text: 'merci' }) })));
  test('le client ne crée pas de ticket avec internalNotes', () => assertFails(setDoc(doc(client, 'tickets/0000009'), { clientUid: 'client1', internalNotes: [] })));
  test('le client crée un ticket normal', () => assertSucceeds(setDoc(doc(client, 'tickets/0000010'), { clientUid: 'client1' })));
  test('le développeur lit les notes privées', () => assertSucceeds(getDoc(doc(dev, 'tickets/0000001/private/internal'))));
  test('le manager lit les notes privées', () => assertSucceeds(getDoc(doc(man, 'tickets/0000001/private/internal'))));
  test('le développeur ajoute une note (privé + indicateurs du ticket)', () => {
    const batch = writeBatch(dev);
    batch.set(doc(dev, 'tickets/0000001/private/internal'), { internalNotes: arrayUnion({ text: 'note dev' }) }, { merge: true });
    batch.update(doc(dev, 'tickets/0000001'), { hasNewDeveloperMessage: true });
    return assertSucceeds(batch.commit());
  });
  test("le manager déplace les notes et supprime l'ancien champ", () => {
    const batch = writeBatch(man);
    batch.set(doc(man, 'tickets/0000002/private/internal'), { internalNotes: [{ text: 'ancien' }] }, { merge: true });
    batch.update(doc(man, 'tickets/0000002'), { internalNotes: deleteField() });
    return assertSucceeds(batch.commit());
  });
  test("le développeur ne réajoute pas l'ancien champ", () => assertFails(updateDoc(doc(dev, 'tickets/0000001'), { internalNotes: [{ text: 'x' }] })));
});

describe('Analyses IA', () => {
  const run = (db) => doc(db, 'tickets/0000001/aiAnalyses/run1');
  test('le client ne lit pas une analyse', () => assertFails(getDoc(run(client))));
  test('le client ne crée pas une analyse', () => assertFails(setDoc(doc(client, 'tickets/0000001/aiAnalyses/x'), { status: 'done' })));
  test('le client ne donne pas d’avis', () => assertFails(updateDoc(run(client), { 'feedback.client1': 'useful' })));
  test('le développeur lit une analyse', () => assertSucceeds(getDoc(run(dev))));
  test('le manager lit une analyse', () => assertSucceeds(getDoc(run(man))));
  test('le personnel ne crée pas une analyse depuis l’application', () => assertFails(setDoc(doc(man, 'tickets/0000001/aiAnalyses/x'), { status: 'done' })));
  test('le personnel ne modifie pas le résultat', () => assertFails(updateDoc(run(dev), { 'result.summary': 'modifié' })));
  test('le personnel ne supprime pas une analyse', () => assertFails(deleteDoc(run(man))));
  test('le développeur donne son avis', () => assertSucceeds(updateDoc(run(dev), { 'feedback.dev1': 'useful' })));
  test('le manager donne son avis', () => assertSucceeds(updateDoc(run(man), { 'feedback.man1': 'notUseful' })));
  test('le développeur retire son avis', () => assertSucceeds(updateDoc(run(dev), { 'feedback.dev1': deleteField() })));
  test("le développeur ne modifie pas l'avis du manager", () => assertFails(updateDoc(run(dev), { 'feedback.man1': 'useful' })));
  test('un avis a une valeur autorisée', () => assertFails(updateDoc(run(dev), { 'feedback.dev1': 'super' })));
});

describe('Dépôts GitLab des sociétés', () => {
  const repos = (db) => doc(db, 'companyRepos/boulangerie.fr');
  test('le client ne lit pas les dépôts de sa société', () => assertFails(getDoc(repos(client))));
  test('le client ne modifie pas les dépôts', () => assertFails(setDoc(repos(client), { repos: [] })));
  test('le développeur lit les dépôts', () => assertSucceeds(getDoc(repos(dev))));
  test('le manager modifie les dépôts', () => assertSucceeds(setDoc(repos(man), { repos: [{ path: 'paniscope/autre', type: 'proto' }] })));
});
