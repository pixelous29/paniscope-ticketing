/**
 * Script de migration ponctuel : déplace ticket.internalNotes vers
 * tickets/{id}/private/internal (document réservé au personnel),
 * puis supprime l'ancien champ du document ticket (lisible par le client).
 *
 * Usage :
 *   node migrateInternalNotes.js           -> simulation, n'écrit rien
 *   node migrateInternalNotes.js --apply   -> applique la migration
 */

const admin = require("firebase-admin");

admin.initializeApp({
  projectId: process.env.GCLOUD_PROJECT || "paniscope-ticketing",
});
const db = admin.firestore();
const APPLY = process.argv.includes("--apply");

const noteKey = (n) =>
  `${n.uid || n.author}|${n.timestamp && n.timestamp.toMillis ? n.timestamp.toMillis() : n.timestamp}|${n.text}`;

async function main() {
  const snapshot = await db.collection("tickets").get();
  let migrated = 0;

  for (const ticketDoc of snapshot.docs) {
    const legacyNotes = ticketDoc.data().internalNotes;
    if (legacyNotes === undefined) continue;

    const privateRef = ticketDoc.ref.collection("private").doc("internal");
    await db.runTransaction(async (tx) => {
      const privateSnap = await tx.get(privateRef);
      const privateNotes = privateSnap.exists ? privateSnap.data().internalNotes || [] : [];

      // Anciennes notes d'abord, puis celles déjà écrites au nouvel emplacement (sans doublon)
      const seen = new Set();
      const merged = [...(legacyNotes || []), ...privateNotes].filter((n) => {
        const key = noteKey(n);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      console.log(`Ticket ${ticketDoc.id} : ${(legacyNotes || []).length} ancienne(s) + ${privateNotes.length} privée(s) -> ${merged.length}`);
      if (APPLY) {
        tx.set(privateRef, { internalNotes: merged }, { merge: true });
        tx.update(ticketDoc.ref, { internalNotes: admin.firestore.FieldValue.delete() });
      }
    });
    migrated++;
  }

  console.log(`${migrated} ticket(s) ${APPLY ? "migré(s)" : "à migrer (simulation, relancer avec --apply)"}.`);
}

main().catch((err) => {
  console.error("Erreur de migration :", err);
  process.exit(1);
});
