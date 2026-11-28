import { useEffect, useMemo, useState } from 'react';
import { doc, onSnapshot, writeBatch, arrayUnion, deleteField } from 'firebase/firestore';
import { db } from '../firebaseConfig';

// Les notes internes vivent dans tickets/{id}/private/internal :
// ce document n'est lisible que par le personnel (voir firestore.rules),
// contrairement au document ticket lui-même, lisible par le client.
export const internalNotesRef = (ticketId) => doc(db, 'tickets', ticketId, 'private', 'internal');

// Écoute les notes privées et les fusionne avec l'ancien champ ticket.internalNotes
// (encore présent tant que la migration n'a pas été lancée).
export const useTicketWithInternalNotes = (ticketId, ticket) => {
    const [privateNotes, setPrivateNotes] = useState([]);

    useEffect(() => {
        const unsubscribe = onSnapshot(internalNotesRef(ticketId), (snap) => {
            setPrivateNotes(snap.exists() ? (snap.data().internalNotes || []) : []);
        }, (err) => console.error('Erreur lors de la récupération des notes internes:', err));
        return () => unsubscribe();
    }, [ticketId]);

    return useMemo(() => {
        if (!ticket) return ticket;
        return { ...ticket, internalNotes: [...(ticket.internalNotes || []), ...privateNotes] };
    }, [ticket, privateNotes]);
};

// Ajoute une note interne et applique en même temps les champs du ticket (indicateurs, dates).
export const addInternalNote = (ticketId, note, ticketFields = {}) => {
    const batch = writeBatch(db);
    batch.set(internalNotesRef(ticketId), { internalNotes: arrayUnion(note) }, { merge: true });
    if (Object.keys(ticketFields).length > 0) {
        batch.update(doc(db, 'tickets', ticketId), ticketFields);
    }
    return batch.commit();
};

// Remplace la liste complète (édition, réaction) et supprime l'ancien champ du ticket.
export const saveInternalNotes = (ticketId, notes) => {
    const batch = writeBatch(db);
    batch.set(internalNotesRef(ticketId), { internalNotes: notes }, { merge: true });
    batch.update(doc(db, 'tickets', ticketId), { internalNotes: deleteField() });
    return batch.commit();
};
