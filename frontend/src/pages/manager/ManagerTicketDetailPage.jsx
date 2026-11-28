import React, { useState, useEffect } from 'react';
import { useParams, Link, useLocation, useNavigate } from 'react-router-dom';
import { doc, onSnapshot, updateDoc, arrayUnion, serverTimestamp, collection, query, where, getDocs } from "firebase/firestore";
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { db, storage } from '../../firebaseConfig';
import { Badge, Form, Button, Alert, Spinner, Modal, FloatingLabel, Tabs, Tab, ListGroup, Dropdown } from 'react-bootstrap';
import { useModal } from '../../hooks/useModal';
import StatusBadge from '../../components/shared/StatusBadge';
import TypeBadge from '../../components/shared/TypeBadge';
import { STATUS, shouldAutoHealToValidated } from '../../constants/status';
import { DEV_PHASE_LABELS, DEV_PHASE_COLORS } from '../../constants/phases';
import { TICKET_TYPE, TICKET_TYPE_LABEL, TICKET_TYPE_VARIANT } from '../../constants/type';
import { useAuth } from '../../hooks/useAuth';
import { Reply, X } from 'lucide-react';
import MultiImageUpload from '../../components/shared/MultiImageUpload';
import ImageModal from '../../components/shared/ImageModal';
import MessageBubble from '../../components/shared/MessageBubble';
import MentionTextarea from '../../components/shared/MentionTextarea';
import toast from 'react-hot-toast';
import AiAnalysisTab from '../../components/shared/AiAnalysisTab';
import { useTicketWithInternalNotes, addInternalNote } from '../../utils/internalNotes';

const priorityVariant = { 'Critique': 'danger', 'Haute': 'warning', 'Normale': 'success', 'Faible': 'secondary' };

export default function ManagerTicketDetailPage() {
    const { ticketId } = useParams();
    const location = useLocation();
    const navigate = useNavigate();
    const { currentUser } = useAuth();
    const [ticketData, setTicket] = useState(null);
    const ticket = useTicketWithInternalNotes(ticketId, ticketData);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    const [replyText, setReplyText] = useState('');
    const [internalNoteText, setInternalNoteText] = useState('');
    const [replyingTo, setReplyingTo] = useState(null);
    const [noteReplyingTo, setNoteReplyingTo] = useState(null);
    
    // Auto-select tab based on URL query parameter
    const queryParams = new URLSearchParams(location.search);
    const requestedTab = queryParams.get('tab');
    const initialTab = ['internal', 'ai'].includes(requestedTab) ? requestedTab : 'client';
    const [activeTab, setActiveTab] = useState(initialTab);
    
    const [developers, setDevelopers] = useState([]);
    const [clients, setClients] = useState([]);

    const { showAlert, showConfirmation } = useModal();

    // États pour le formulaire de réponse au client
    const [replyImages, setReplyImages] = useState([]);
    const [replyPreviews, setReplyPreviews] = useState([]);
    const [replyImageError, setReplyImageError] = useState('');
    const [isReplySubmitting, setIsReplySubmitting] = useState(false);
    const [setPendingOnReply, setSetPendingOnReply] = useState(true);

    // États pour le formulaire de note interne
    const [noteImages, setNoteImages] = useState([]);
    const [notePreviews, setNotePreviews] = useState([]);
    const [noteImageError, setNoteImageError] = useState('');
    const [isNoteSubmitting, setIsNoteSubmitting] = useState(false);

    // États pour la modale d'image
    const [showImageModal, setShowImageModal] = useState(false);
    const [currentImageUrl, setCurrentImageUrl] = useState('');

    const [localLastRead, setLocalLastRead] = useState(null);
    const maxSeenRef = React.useRef(0);
    const updateTimeoutRef = React.useRef(null);
    const autoScrolled = React.useRef(false);

    useEffect(() => {
        if (ticket && localLastRead === null && (ticket.conversation || ticket.internalNotes)) {
            const dbVal = ticket.managerLastReadTimestamp;
            const ms = dbVal ? (dbVal.toMillis ? dbVal.toMillis() : new Date(dbVal).getTime()) : 0;
            setLocalLastRead(ms);
            maxSeenRef.current = ms;
        }
    }, [ticket, localLastRead]);

    const handleMessageVisible = (msgTimestamp) => {
        if (!msgTimestamp) return;
        const ms = msgTimestamp.toMillis ? msgTimestamp.toMillis() : new Date(msgTimestamp).getTime();
        
        if (ms > maxSeenRef.current) {
            maxSeenRef.current = ms;
            setLocalLastRead(ms);

            if (updateTimeoutRef.current) clearTimeout(updateTimeoutRef.current);
            updateTimeoutRef.current = setTimeout(() => {
                const docRef = doc(db, "tickets", ticketId);
                updateDoc(docRef, {
                    managerLastReadTimestamp: new Date(maxSeenRef.current),
                    hasNewClientMessage: false,
                    hasNewDeveloperMessage: false
                }).catch(e => console.error(e));
            }, 1000);
        }
    };

    useEffect(() => {
        if (localLastRead !== null) {
            const doScroll = () => {
                // Si on a un élément "NEW", on le cherche d'abord
                const firstUnread = document.getElementById('first-unread-msg');
                if (firstUnread) {
                    firstUnread.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    autoScrolled.current = true;
                    return true;
                }

                // Sinon, scroll vers le bas selon l'onglet actif
                let selector = '';
                if (activeTab === 'client') {
                    selector = '#conversation-list .list-group-item';
                } else {
                    selector = '#internal-notes-list .list-group-item';
                }

                const items = document.querySelectorAll(selector);
                if (items.length > 0) {
                    items[items.length - 1].scrollIntoView({ behavior: 'smooth', block: 'end' });
                    autoScrolled.current = true;
                    return true;
                }

                return false;
            };

            // On scroll au chargement initial OU au changement d'onglet
            // On utilise un petit délai pour laisser l'onglet s'afficher
            const delay = autoScrolled.current ? 100 : 800;
            const timer = setTimeout(() => {
                if (!doScroll()) {
                    setTimeout(doScroll, 500);
                }
            }, delay);

            return () => clearTimeout(timer);
        }
    }, [localLastRead, ticket, activeTab]);

    // Force 'internal' tab if no client is assigned and 'client' tab is active
    useEffect(() => {
        if (ticket && !ticket.clientUid && activeTab === 'client') {
            setActiveTab('internal');
        }
    }, [ticket, activeTab]);

    const handleAddImage = (file, setImagesState, setPreviewsState, setErrorState) => {
        if (!file.type.startsWith('image/')) {
            setErrorState("Veuillez sélectionner uniquement des fichiers image.");
            return;
        }
        if (file.size > 5 * 1024 * 1024) {
            setErrorState("L'image est trop volumineuse (max 5 Mo).");
            return;
        }
        setImagesState(prev => [...prev, file]);
        const reader = new FileReader();
        reader.onloadend = () => {
            setPreviewsState(prev => [...prev, reader.result]);
        };
        reader.readAsDataURL(file);
        setErrorState('');
    };

    const handleRemoveImage = (index, setImagesState, setPreviewsState, setErrorState) => {
        setImagesState(prev => prev.filter((_, i) => i !== index));
        setPreviewsState(prev => prev.filter((_, i) => i !== index));
        setErrorState('');
    };

    // Fonction utilitaire pour rendre les images de manière uniforme
    const renderImages = (urls) => {
        if (!urls || urls.length === 0) return null;
        return (
            <div className="d-flex flex-wrap gap-2 mt-2">
                {urls.map((url, idx) => (
                    <div key={idx} className="position-relative" style={{ width: '80px', height: '80px', cursor: 'pointer' }} onClick={() => { setCurrentImageUrl(url); setShowImageModal(true); }}>
                        <img 
                            src={url} 
                            alt={`Pièce jointe ${idx + 1}`} 
                            loading="lazy"
                            className="img-fluid rounded border shadow-sm w-100 h-100" 
                            style={{ objectFit: 'cover' }} 
                        />
                    </div>
                ))}
            </div>
        );
    };

    useEffect(() => {
        const docRef = doc(db, "tickets", ticketId);
        
        // Fetch developers for the assignment dropdown
        const fetchDevelopers = async () => {
            try {
                const q = query(collection(db, "users"), where("role", "==", "developer"));
                const querySnapshot = await getDocs(q);
                const devs = querySnapshot.docs.map(d => ({
                    id: d.id,
                    name: d.data().displayName || d.data().email
                }));
                // Ensure unique values (in case email and displayname are duplicated or multiple devs have same name, maybe edge case, but safe)
                setDevelopers(devs);
            } catch (err) {
                console.error("Erreur lors de la récupération des développeurs:", err);
            }
        };
        fetchDevelopers();

        const fetchClients = async () => {
            try {
                const q = query(collection(db, "users"), where("role", "==", "client"));
                const querySnapshot = await getDocs(q);
                const clis = querySnapshot.docs.map(d => ({
                    id: d.id,
                    name: d.data().displayName || d.data().firstName + ' ' + d.data().lastName || d.data().email,
                    email: d.data().email,
                    companyDomain: d.data().companyDomain || null,
                    company: d.data().company || null
                }));
                setClients(clis);
            } catch (err) {
                console.error("Erreur lors de la récupération des clients:", err);
            }
        };
        fetchClients();

        const updateStatusIfNeeded = async (ticketData) => {
            const validStatuses = Object.values(STATUS);
            if (ticketData.status === STATUS.NEW || !validStatuses.includes(ticketData.status)) {
                try {
                    await updateDoc(docRef, { status: STATUS.IN_PROGRESS, archived: false });
                } catch (err) {
                    console.error("Erreur lors du changement de statut: ", err);
                }
            } else if (shouldAutoHealToValidated(ticketData)) {
                try {
                    await updateDoc(docRef, { status: STATUS.VALIDATED });
                } catch (err) {
                    console.error("Erreur lors de la migration du statut validé: ", err);
                }
            }
            if (ticketData.status === STATUS.VALIDATED) {
                setSetPendingOnReply(false);
            }
        };
        const unsubscribe = onSnapshot(docRef, (docSnap) => {
        if (docSnap.exists()) {
            const data = { id: docSnap.id, ...docSnap.data() };
            setTicket(data);
            updateStatusIfNeeded(data);
        } else {
            setError("Ticket non trouvé.");
        }
        setLoading(false);
        }, (err) => {
        setError("Erreur lors de la récupération du ticket.");
        console.error(err);
        setLoading(false);
        });
        return () => unsubscribe();
    }, [ticketId]);

    const handleInlineUpdate = async (field, value, extraFields = {}) => {
        const docRef = doc(db, "tickets", ticketId);
        try {
            await updateDoc(docRef, { [field]: value, ...extraFields });
            toast.success('Modifications enregistrées');
        } catch (err) {
            console.error("Erreur lors de la mise à jour: ", err);
            showAlert('Erreur', 'Impossible de mettre à jour le ticket. Veuillez réessayer.');
        }
    };

    const handleLinkClient = async (client) => {
        showConfirmation('Associer ce client', `Voulez-vous vraiment associer le client ${client.name} à ce ticket ?`, async () => {
            try {
                const linkMessage = {
                    text: `🔗 Client associé au ticket : ${client.name}`,
                    author: 'Système',
                    displayName: 'Système',
                    timestamp: new Date()
                };

                await addInternalNote(ticketId, linkMessage, {
                    clientUid: client.id,
                    clientEmail: client.email,
                    clientName: client.name,
                    companyDomain: client.companyDomain,
                    lastUpdate: serverTimestamp()
                });
                
                toast.success('Client associé avec succès');
            } catch (err) {
                console.error("Erreur lors de l'association du client: ", err);
                showAlert('Erreur', 'Une erreur est survenue lors de l\'association du client.');
            }
        });
    };

    const handleReplySubmit = async (e) => {
        e.preventDefault();
        if (replyText.trim() === '' && replyImages.length === 0) return;

        setIsReplySubmitting(true);
        const docRef = doc(db, "tickets", ticketId);
        let attachmentUrls = [];

        try {
            if (replyImages.length > 0) {
                for (let i = 0; i < replyImages.length; i++) {
                    const fileExtension = replyImages[i].name.split('.').pop();
                    const fileName = `ticket_${ticketId}_managerreply_${Date.now()}_img${i}_${currentUser.uid}.${fileExtension}`;
                    const storageRef = ref(storage, `tickets/${fileName}`);
                    const snapshot = await uploadBytes(storageRef, replyImages[i]);
                    const url = await getDownloadURL(snapshot.ref);
                    attachmentUrls.push(url);
                }
            }

            const isClient = ticket.clientUid === currentUser.uid;

            const newConversationEntry = { 
                author: isClient ? 'Client' : 'Manager', 
                uid: currentUser.uid,
                displayName: currentUser.displayName || (isClient ? 'Client' : 'Manager'),
                photoURL: currentUser.photoURL || null,
                text: replyText, 
                timestamp: new Date() 
            };
            if (attachmentUrls.length > 0) newConversationEntry.attachmentUrls = attachmentUrls;

            if (replyingTo) {
                newConversationEntry.replyTo = {
                    author: replyingTo.author,
                    displayName: replyingTo.displayName || replyingTo.author,
                    text: replyingTo.text,
                    timestamp: replyingTo.timestamp
                };
            }

            const updateData = {
                conversation: arrayUnion(newConversationEntry),
                lastUpdate: serverTimestamp(),
                managerLastReadTimestamp: new Date() // auto mark our own as read
            };

            if (isClient) {
                updateData.hasNewClientMessage = true;
                if (ticket.status === STATUS.PENDING) {
                    updateData.status = STATUS.IN_PROGRESS;
                    updateData.pendingSince = null;
                }
            } else {
                updateData.hasNewClientMessage = false;
                if (setPendingOnReply) {
                    updateData.status = STATUS.PENDING;
                    updateData.pendingSince = serverTimestamp();
                }
            }

            await updateDoc(docRef, updateData);
            
            autoScrolled.current = true;
            setReplyText('');
            setReplyingTo(null);
            setReplyImages([]);
            setReplyPreviews([]);
            setReplyImageError('');
        } catch (err) {
            console.error("Erreur lors de l'envoi de la réponse: ", err);
            showAlert('Erreur', 'Une erreur est survenue. Veuillez réessayer.');
        } finally {
            setIsReplySubmitting(false);
        }
    };
    
    const handleInternalNoteSubmit = async (e) => {
        e.preventDefault();
        if (internalNoteText.trim() === '' && noteImages.length === 0) return;

        setIsNoteSubmitting(true);
        let attachmentUrls = [];

        try {
            if (noteImages.length > 0) {
                for (let i = 0; i < noteImages.length; i++) {
                    const fileExtension = noteImages[i].name.split('.').pop();
                    const fileName = `ticket_${ticketId}_internalnote_${Date.now()}_img${i}_${currentUser.uid}.${fileExtension}`;
                    const storageRef = ref(storage, `tickets/${fileName}`);
                    const snapshot = await uploadBytes(storageRef, noteImages[i]);
                    const url = await getDownloadURL(snapshot.ref);
                    attachmentUrls.push(url);
                }
            }

            const newInternalNote = {
                author: 'Manager',
                uid: currentUser.uid,
                displayName: currentUser.displayName || 'Manager',
                photoURL: currentUser.photoURL || null,
                text: internalNoteText,
                timestamp: new Date() 
            };
            if (attachmentUrls.length > 0) newInternalNote.attachmentUrls = attachmentUrls;

            if (noteReplyingTo) {
                newInternalNote.replyTo = {
                    author: noteReplyingTo.author,
                    displayName: noteReplyingTo.displayName || noteReplyingTo.author,
                    text: noteReplyingTo.text,
                    timestamp: noteReplyingTo.timestamp
                };
            }

            await addInternalNote(ticketId, newInternalNote, {
                hasNewDeveloperMessage: false,
                hasNewManagerMessage: true,
                managerLastReadTimestamp: new Date() // auto mark our own as read
            });

            autoScrolled.current = true;
            setInternalNoteText('');
            setNoteReplyingTo(null);
            setNoteImages([]);
            setNotePreviews([]);
            setNoteImageError('');
        } catch (err) {
            console.error("Erreur lors de l'envoi de la note interne: ", err);
            showAlert('Erreur', 'Une erreur est survenue.');
        } finally {
            setIsNoteSubmitting(false);
        }
    };

    const handleCloseTicket = async () => {
        showConfirmation('Clôturer le ticket', 'Êtes-vous sûr de vouloir clôturer ce ticket ?', async () => {
            const docRef = doc(db, "tickets", ticketId);
            try {
                const closureMessage = {
                    text: '🔒 Ticket clôturé par le Manager.',
                    author: 'Système',
                    displayName: 'Système',
                    timestamp: new Date()
                };
                await updateDoc(docRef, { 
                    status: STATUS.CLOSED, 
                    pendingSince: null,
                    lastUpdate: serverTimestamp(),
                    conversation: arrayUnion(closureMessage)
                });
            } catch (err) {
                console.error("Erreur lors de la clôture du ticket: ", err);
                showAlert('Erreur', 'Une erreur est survenue.');
            }
        });
    };

    const handleReopenTicket = async () => {
        showConfirmation('Réouvrir le ticket', 'Êtes-vous sûr de vouloir réouvrir ce ticket ? Il sera de nouveau visible dans les tickets en cours pour tous les utilisateurs.', async () => {
            const docRef = doc(db, "tickets", ticketId);
            try {
                const reopenMessage = {
                    text: '🔓 Ticket réouvert par le Manager.',
                    author: 'Système',
                    displayName: 'Système',
                    timestamp: new Date()
                };
                await updateDoc(docRef, { 
                    status: STATUS.IN_PROGRESS, 
                    archived: false,
                    pendingSince: null,
                    lastUpdate: serverTimestamp(),
                    conversation: arrayUnion(reopenMessage)
                });
            } catch (err) {
                console.error("Erreur lors de la réouverture du ticket: ", err);
                showAlert('Erreur', 'Une erreur est survenue.');
            }
        });
    };

    if (loading) {
        return <div className="d-flex justify-content-center align-items-center h-100"><Spinner animation="border" /></div>;
    }
    if (error || !ticket) {
        return <div className="p-4"><Alert variant="danger">{error || "Ticket non trouvé."}</Alert></div>;
    }
    const isTicketClosed = ticket.status === STATUS.CLOSED;
    const isPendingValidation = ticket.status === STATUS.PENDING_VALIDATION;
    const isValidated = ticket.status === STATUS.VALIDATED;
    return (
        <div className="d-flex flex-column h-100 w-100 bg-white">
            {/* En-tête du ticket */}
            <div className="flex-shrink-0 border-bottom bg-white d-flex flex-column flex-md-row justify-content-between align-items-start align-items-md-center p-3 p-md-4 sticky-top z-2">
                <div className="d-flex align-items-center gap-3 w-100 mb-3 mb-md-0">
                    <Button variant="light" className="rounded-circle p-0 d-flex align-items-center justify-content-center flex-shrink-0" style={{ width: '40px', height: '40px' }} onClick={() => navigate('/manager')} title="Retour aux tickets">
                        <i className="bi bi-arrow-left fs-5 text-secondary"></i>
                    </Button>
                    <div className="flex-grow-1">
                        <div className="d-flex align-items-center gap-2 mb-1">
                            <span className="text-uppercase text-secondary fw-bold" style={{ fontSize: '0.75rem', letterSpacing: '0.5px' }}>
                                Ticket #{ticket?.id}
                            </span>
                            <TypeBadge type={ticket.type} />
                        </div>
                        <h4 className="mb-0 fw-bold text-dark">{ticket.subject}</h4>
                    </div>
                </div>
                <div className="ms-md-auto ms-5 ps-2 ps-md-0">
                    <StatusBadge status={ticket.status} />
                </div>
            </div>

            {/* Layout principal (split 70/30) */}
            <div className="flex-grow-1 overflow-hidden d-flex flex-column flex-md-row">
                {/* Zone principale (conversation / notes) */}
                <div className="flex-grow-1 overflow-auto bg-white d-flex flex-column" style={{ flexBasis: '70%' }}>
                    <div className="w-100 mx-auto d-flex flex-column flex-grow-1">
                        <Tabs
                            id="ticket-conversation-tabs"
                            activeKey={activeTab}
                            onSelect={(k) => setActiveTab(k)}
                            className="custom-tabs bg-white px-3 pt-2"
                            justify
                        >
                            {ticket.clientUid && (
                                <Tab eventKey="client" title={
                                    <span className="d-flex align-items-center justify-content-center py-2">
                                        Conversation Client
                                        {ticket.hasNewClientMessage && <Badge bg="danger" pill className="ms-2">!</Badge>}
                                    </span>
                                }>
                                    <div className="p-3 p-md-4">
                                        <ListGroup variant="flush" className="mb-3 border rounded shadow-sm p-2 bg-light mobile-expand-list desktop-fixed-list" id="conversation-list">
                                            {ticket.conversation?.slice().sort((a, b) => {
                                                const timeA = a.timestamp?.toMillis ? a.timestamp.toMillis() : new Date(a.timestamp).getTime();
                                                const timeB = b.timestamp?.toMillis ? b.timestamp.toMillis() : new Date(b.timestamp).getTime();
                                                return timeA - timeB;
                                            }).map((msg, index, arr) => {
                                                const msgMsForCheck = msg.timestamp?.toMillis ? msg.timestamp.toMillis() : new Date(msg.timestamp).getTime();
                                                const ticketMsForCheck = ticket.submittedAt?.toMillis ? ticket.submittedAt.toMillis() : new Date(ticket.submittedAt).getTime();
                                                const isCreationMessage = Math.abs(msgMsForCheck - ticketMsForCheck) < 10000;
                                                
                                                let msgToRender = msg;
                                                if (index === 0 && isCreationMessage && !msg.attachmentUrls && !msg.attachmentUrl && msg.author !== 'Système') {
                                                    if (ticket.attachmentUrls && ticket.attachmentUrls.length > 0) {
                                                        msgToRender = { ...msg, attachmentUrls: ticket.attachmentUrls };
                                                    } else if (ticket.attachmentUrl) {
                                                        msgToRender = { ...msg, attachmentUrls: [ticket.attachmentUrl] };
                                                    }
                                                }
                                                const msgMs = msgToRender.timestamp?.toMillis ? msgToRender.timestamp.toMillis() : new Date(msgToRender.timestamp).getTime();
                                                const isNew = localLastRead !== null && msgMs > localLastRead;
                                                
                                                const isFirstUnread = isNew && index === arr.findIndex((m) => {
                                                    const ms = m.timestamp?.toMillis ? m.timestamp.toMillis() : new Date(m.timestamp).getTime();
                                                    return ms > localLastRead;
                                                });

                                                return (
                                                    <MessageBubble 
                                                        key={index} 
                                                        msg={msgToRender} 
                                                        renderImages={renderImages} 
                                                        ticket={ticket} 
                                                        isNew={isNew}
                                                        onVisible={handleMessageVisible}
                                                        id={isFirstUnread ? "first-unread-msg" : undefined}
                                                        onReply={(msg) => setReplyingTo(msg)}
                                                    />
                                                );
                                            })}
                                        </ListGroup>
                                        {!isTicketClosed && (
                                        <>
                                            <Form onSubmit={handleReplySubmit} className="bg-light p-3 rounded shadow-sm border mt-4">
                                                {replyingTo && (
                                                    <div className="mb-3 p-2 bg-white rounded border-start border-3 border-primary shadow-sm d-flex justify-content-between align-items-start position-relative">
                                                        <div className="text-muted" style={{ fontSize: '0.85rem', paddingRight: '2rem' }}>
                                                            <div className="fw-bold mb-1 text-primary">
                                                                <Reply size={14} className="me-1 mb-1" />
                                                                En réponse à {replyingTo.displayName || replyingTo.author}
                                                            </div>
                                                            <div className="text-truncate" style={{ maxWidth: '90%' }}>
                                                                {replyingTo.text || "Message avec pièce jointe"}
                                                            </div>
                                                        </div>
                                                        <Button 
                                                            variant="link" 
                                                            className="p-0 text-muted position-absolute top-0 end-0 m-2" 
                                                            onClick={() => setReplyingTo(null)}
                                                            title="Annuler la réponse"
                                                        >
                                                            <X size={16} />
                                                        </Button>
                                                    </div>
                                                )}
                                                <Form.Group className="mb-4" controlId="managerResponse">
                                                    <Form.Label className="h5 mb-3 d-block">Répondre au client</Form.Label>
                                                    <MentionTextarea 
                                                    rows={4} 
                                                    placeholder="Votre réponse ici... (utilisez @ pour mentionner)" 
                                                    value={replyText}
                                                    onChange={(e) => setReplyText(e.target.value)}
                                                    className="border-primary"
                                                    ticket={ticket}
                                                    excludeStaff={true}
                                                    onPasteImage={(file) => handleAddImage(file, setReplyImages, setReplyPreviews, setReplyImageError)}
                                                    />
                                                </Form.Group>
                                                
                                                <Form.Group className="mb-4">
                                                    <Form.Label htmlFor="manager-reply-images" className="fw-bold mb-2">Captures d'écran en lien avec le message (Max 4 images)</Form.Label>
                                                    <MultiImageUpload 
                                                        id="manager-reply-images"
                                                        images={replyImages}
                                                        previews={replyPreviews}
                                                        onAddImage={(file) => handleAddImage(file, setReplyImages, setReplyPreviews, setReplyImageError)}
                                                        onRemoveImage={(idx) => handleRemoveImage(idx, setReplyImages, setReplyPreviews, setReplyImageError)}
                                                        error={replyImageError}
                                                        maxImages={4}
                                                    />
                                                </Form.Group>

                                                <div className="d-flex flex-column flex-sm-row justify-content-between align-items-sm-center gap-2 border-top pt-3">
                                                    <Form.Check 
                                                        type="checkbox"
                                                        id="manager-pending-on-reply-check"
                                                        label="Passer en attente de retour client"
                                                        checked={setPendingOnReply}
                                                        onChange={(e) => setSetPendingOnReply(e.target.checked)}
                                                        className="text-muted"
                                                        style={{ fontSize: '0.85rem' }}
                                                    />
                                                    <Button variant="primary" type="submit" disabled={isReplySubmitting} className="px-4">
                                                        {isReplySubmitting ? <><Spinner as="span" animation="border" size="sm" role="status" aria-hidden="true" className="me-2" />Envoi en cours...</> : 'Envoyer la réponse'}
                                                    </Button>
                                                </div>
                                            </Form>
                                        </>
                                        )}
                                    </div>
                                </Tab>
                            )}
                            <Tab eventKey="internal" title={
                                <span className="d-flex align-items-center justify-content-center py-2">
                                    Discussion Interne
                                    {ticket.hasNewDeveloperMessage && <Badge bg="danger" pill className="ms-2">!</Badge>}
                                </span>
                            }>
                                <div className="p-3 p-md-4">
                                    <ListGroup variant="flush" className="mb-3 border rounded shadow-sm p-2 bg-light mobile-expand-list desktop-fixed-list" id="internal-notes-list">
                                        {ticket.internalNotes?.map((note, index, arr) => {
                                            const msgMs = note.timestamp?.toMillis ? note.timestamp.toMillis() : new Date(note.timestamp).getTime();
                                            const isNew = localLastRead !== null && msgMs > localLastRead;
                                            const isFirstUnread = isNew && index === arr.findIndex((m) => {
                                                const ms = m.timestamp?.toMillis ? m.timestamp.toMillis() : new Date(m.timestamp).getTime();
                                                return ms > localLastRead;
                                            });
                                            return (
                                                <MessageBubble 
                                                    key={`note-${index}`} 
                                                    msg={note} 
                                                    renderImages={renderImages} 
                                                    ticket={ticket} 
                                                    isNew={isNew}
                                                    onVisible={handleMessageVisible}
                                                    id={isFirstUnread ? "first-unread-msg" : undefined}
                                                    onReply={(msg) => setNoteReplyingTo(msg)}
                                                />
                                            );
                                        })}
                                    </ListGroup>
                                    {!isTicketClosed && (
                                    <>
                                        <Form onSubmit={handleInternalNoteSubmit} className="bg-light p-3 rounded shadow-sm border mt-4">
                                            {noteReplyingTo && (
                                                <div className="mb-3 p-2 bg-white rounded border-start border-3 border-secondary shadow-sm d-flex justify-content-between align-items-start position-relative">
                                                    <div className="text-muted" style={{ fontSize: '0.85rem', paddingRight: '2rem' }}>
                                                        <div className="fw-bold mb-1 text-secondary">
                                                            <Reply size={14} className="me-1 mb-1" />
                                                            En réponse à {noteReplyingTo.displayName || noteReplyingTo.author}
                                                        </div>
                                                        <div className="text-truncate" style={{ maxWidth: '90%' }}>
                                                            {noteReplyingTo.text || "Message avec pièce jointe"}
                                                        </div>
                                                    </div>
                                                    <Button 
                                                        variant="link" 
                                                        className="p-0 text-muted position-absolute top-0 end-0 m-2" 
                                                        onClick={() => setNoteReplyingTo(null)}
                                                        title="Annuler la réponse"
                                                    >
                                                        <X size={16} />
                                                    </Button>
                                                </div>
                                            )}
                                            <Form.Group className="mb-4" controlId="managerInternalNote">
                                                <Form.Label className="h5 mb-3 d-block">Ajouter une note interne</Form.Label>
                                                <MentionTextarea 
                                                name="managerInternalNote"
                                                rows={4} 
                                                placeholder="Note pour le développeur... (utilisez @ pour mentionner)" 
                                                value={internalNoteText}
                                                onChange={(e) => setInternalNoteText(e.target.value)}
                                                className="border-secondary"
                                                ticket={ticket}
                                                excludeClients={true}
                                                onPasteImage={(file) => handleAddImage(file, setNoteImages, setNotePreviews, setNoteImageError)}
                                                />
                                            </Form.Group>

                                            <Form.Group className="mb-4">
                                                <Form.Label htmlFor="manager-note-images" className="fw-bold mb-2">Captures d'écran en lien avec le message (Max 4 images)</Form.Label>
                                                <MultiImageUpload 
                                                    id="manager-note-images"
                                                    images={noteImages}
                                                    previews={notePreviews}
                                                    onAddImage={(file) => handleAddImage(file, setNoteImages, setNotePreviews, setNoteImageError)}
                                                    onRemoveImage={(idx) => handleRemoveImage(idx, setNoteImages, setNotePreviews, setNoteImageError)}
                                                    error={noteImageError}
                                                    maxImages={4}
                                                />
                                            </Form.Group>

                                            <div className="d-flex justify-content-end border-top pt-3">
                                                <Button variant="secondary" type="submit" disabled={isNoteSubmitting} className="px-4">
                                                    {isNoteSubmitting ? <><Spinner as="span" animation="border" size="sm" role="status" aria-hidden="true" className="me-2" />Envoi en cours...</> : 'Envoyer la note'}
                                                </Button>
                                            </div>
                                        </Form>
                                    </>
                                    )}
                                </div>
                            </Tab>
                            <Tab eventKey="ai" title={
                                <span className="d-flex align-items-center justify-content-center py-2">🤖 Analyse IA</span>
                            }>
                                <AiAnalysisTab ticketId={ticketId} />
                            </Tab>
                        </Tabs>
                    </div>
                </div>
                
                {/* Colonne de droite : Informations du ticket */}
                <div className="flex-shrink-0 overflow-auto bg-light border-start p-4" style={{ flexBasis: '30%', minWidth: '320px' }}>
                    <h5 className="mb-4 pb-2 border-bottom fw-bold text-dark">Informations Clés</h5>
                    <div className="mb-3 d-flex flex-column align-items-start gap-1">
                        <strong>Client :</strong>
                        {!ticket.clientUid ? (
                            <Dropdown>
                                <Dropdown.Toggle as={Badge} bg="warning" text="dark" style={{ cursor: 'pointer', fontSize: '0.9rem' }} className="border-0 shadow-sm">
                                    <i className="bi bi-person-plus me-1"></i> Non assigné
                                </Dropdown.Toggle>
                                <Dropdown.Menu style={{ maxHeight: '250px', overflowY: 'auto' }}>
                                    {clients.map(cli => (
                                        <Dropdown.Item key={cli.id} onClick={() => handleLinkClient(cli)} className="py-2 px-3 dropdown-item-premium">
                                            {cli.name} <small className="text-muted d-block">{cli.companyDomain || cli.email}</small>
                                        </Dropdown.Item>
                                    ))}
                                    {clients.length === 0 && <Dropdown.Item disabled>Aucun client trouvé</Dropdown.Item>}
                                </Dropdown.Menu>
                            </Dropdown>
                        ) : (
                            <span>{ticket.clientName || ticket.client || ticket.clientId}</span>
                        )}
                    </div>
                    {ticket.companyDomain && ticket.clientUid && (
                      <div className="mb-2">
                          <strong>Entreprise :</strong> {ticket.companyDomain}
                      </div>
                    )}
                    {ticket.ccEmails && ticket.ccEmails.length > 0 && (
                        <div className="mb-2">
                            <strong>En copie :</strong>{' '}
                            {ticket.ccEmails.join(', ')}
                        </div>
                    )}
                    <div className="mb-2">
                        <strong>Soumis le:</strong> {ticket.submittedAt?.toDate ? ticket.submittedAt.toDate().toLocaleString('fr-FR') : 'Date inconnue'}
                    </div>
                    <div className="mb-3 d-flex flex-column align-items-start gap-1">
                        <strong>Phase de développement:</strong>
                        <Dropdown>
                            <Dropdown.Toggle as={Badge} bg={DEV_PHASE_COLORS[ticket.devPhase] || DEV_PHASE_COLORS.PLANNING} text={(DEV_PHASE_COLORS[ticket.devPhase] || DEV_PHASE_COLORS.PLANNING) === 'warning' ? 'dark' : 'white'} style={{ cursor: 'pointer', fontSize: '0.9rem' }} className="border-0 shadow-sm">
                                {DEV_PHASE_LABELS[ticket.devPhase] || DEV_PHASE_LABELS.PLANNING}
                            </Dropdown.Toggle>
                            <Dropdown.Menu>
                                {Object.entries(DEV_PHASE_LABELS).map(([key, label]) => (
                                    <Dropdown.Item key={key} onClick={() => handleInlineUpdate('devPhase', key)} className="py-2 px-3 dropdown-item-premium">
                                        <Badge bg={DEV_PHASE_COLORS[key]} text={DEV_PHASE_COLORS[key] === 'warning' ? 'dark' : 'white'} className="me-2">{label}</Badge>
                                        {ticket.devPhase === key && <Badge pill bg="light" text="dark" className="float-end border">✓</Badge>}
                                    </Dropdown.Item>
                                ))}
                            </Dropdown.Menu>
                        </Dropdown>
                    </div>
                    <div className="mb-3 d-flex flex-column align-items-start gap-1">
                        <strong>Priorité:</strong>
                        <Dropdown>
                            <Dropdown.Toggle as={Badge} bg={priorityVariant[ticket.priority] || 'light'} text={priorityVariant[ticket.priority] === 'warning' ? 'dark' : 'white'} style={{ cursor: 'pointer', fontSize: '0.9rem' }} className="border-0 shadow-sm">
                                {ticket.priority}
                            </Dropdown.Toggle>
                            <Dropdown.Menu>
                                {['Faible', 'Normale', 'Haute', 'Critique'].map(prio => (
                                    <Dropdown.Item key={prio} onClick={() => handleInlineUpdate('priority', prio)} className="py-2 px-3 dropdown-item-premium">
                                        <Badge bg={priorityVariant[prio]} text={priorityVariant[prio] === 'warning' ? 'dark' : 'white'} className="me-2">{prio}</Badge>
                                        {ticket.priority === prio && <Badge pill bg="light" text="dark" className="float-end border">✓</Badge>}
                                    </Dropdown.Item>
                                ))}
                            </Dropdown.Menu>
                        </Dropdown>
                    </div>
                    <div className="mb-3 d-flex flex-column align-items-start gap-1">
                        <strong>Nature du ticket:</strong>
                        <Dropdown>
                            <Dropdown.Toggle as={Badge} bg={TICKET_TYPE_VARIANT[ticket.type] || 'light'} text={(TICKET_TYPE_VARIANT[ticket.type] || 'light') === 'warning' || !ticket.type || TICKET_TYPE_VARIANT[ticket.type] === 'light' ? 'dark' : 'white'} style={{ cursor: 'pointer', fontSize: '0.9rem' }} className={`shadow-sm ${!ticket.type ? 'border text-dark' : 'border-0'}`}>
                                {TICKET_TYPE_LABEL[ticket.type] || 'Non classifié'}
                            </Dropdown.Toggle>
                            <Dropdown.Menu>
                                <Dropdown.Item onClick={() => handleInlineUpdate('type', null)} className="py-2 px-3 dropdown-item-premium">
                                    <Badge bg="light" text="dark" className="me-2 border">Non classifié</Badge>
                                    {!ticket.type && <Badge pill bg="light" text="dark" className="float-end border">✓</Badge>}
                                </Dropdown.Item>
                                {Object.entries(TICKET_TYPE_LABEL).map(([key, label]) => (
                                    <Dropdown.Item key={key} onClick={() => handleInlineUpdate('type', key)} className="py-2 px-3 dropdown-item-premium">
                                        <Badge bg={TICKET_TYPE_VARIANT[key]} text={TICKET_TYPE_VARIANT[key] === 'warning' ? 'dark' : 'white'} className="me-2">{label}</Badge>
                                        {ticket.type === key && <Badge pill bg="light" text="dark" className="float-end border">✓</Badge>}
                                    </Dropdown.Item>
                                ))}
                            </Dropdown.Menu>
                        </Dropdown>
                    </div>
                    <div className="mb-3 d-flex flex-column align-items-start gap-1">
                        <strong>Assigné à :</strong>
                        <Dropdown>
                            <Dropdown.Toggle variant="light" size="sm" className="border shadow-sm text-start" style={{ minWidth: '150px' }}>
                                {Array.isArray(ticket.assignedTo) && ticket.assignedTo.length > 0
                                    ? ticket.assignedTo.join(', ')
                                    : 'Personne'}
                            </Dropdown.Toggle>
                            <Dropdown.Menu style={{ maxHeight: '200px', overflowY: 'auto' }}>
                                {developers.map(dev => {
                                    const isAssigned = Array.isArray(ticket.assignedTo) && ticket.assignedTo.includes(dev.name);
                                    return (
                                        <Dropdown.Item 
                                            key={dev.id} 
                                            className="py-2 px-3 dropdown-item-premium"
                                            onClick={(e) => {
                                                e.preventDefault();
                                                const currentAssigned = Array.isArray(ticket.assignedTo) ? [...ticket.assignedTo] : [];
                                                const idx = currentAssigned.indexOf(dev.name);
                                                if (idx > -1) {
                                                    currentAssigned.splice(idx, 1);
                                                } else {
                                                    currentAssigned.push(dev.name);
                                                }
                                                handleInlineUpdate('assignedTo', currentAssigned);
                                            }}
                                        >
                                            <Form.Check 
                                                type="checkbox" 
                                                label={dev.name} 
                                                checked={isAssigned} 
                                                readOnly
                                                className="m-0"
                                            />
                                        </Dropdown.Item>
                                    );
                                })}
                            </Dropdown.Menu>
                        </Dropdown>
                    </div>
                    <div className="mb-3 d-flex flex-column align-items-start gap-1">
                        <strong>Tags:</strong>
                        <div className="d-flex flex-wrap gap-1 align-items-center">
                            {ticket.tags?.map(tag => (
                                <Badge key={tag} pill bg="info" className="d-flex align-items-center gap-1 shadow-sm px-2 py-1">
                                    {tag}
                                    <X size={14} style={{cursor: 'pointer'}} onClick={() => {
                                        const newTags = ticket.tags.filter(t => t !== tag);
                                        handleInlineUpdate('tags', newTags);
                                    }}/>
                                </Badge>
                            ))}
                            <Dropdown onClick={(e) => e.stopPropagation()}>
                                <Dropdown.Toggle size="sm" variant="outline-secondary" className="rounded-pill px-2 py-0 d-flex align-items-center shadow-sm" style={{fontSize: '0.75rem'}}>
                                    + Ajouter
                                </Dropdown.Toggle>
                                <Dropdown.Menu className="p-2" style={{minWidth: '200px'}}>
                                    <Form.Control 
                                        type="text" 
                                        size="sm" 
                                        placeholder="Nouveau tag + Entrée" 
                                        onKeyDown={(e) => {
                                            if (e.key === 'Enter') {
                                                e.preventDefault();
                                                const val = e.target.value.trim();
                                                if (val) {
                                                    const currentTags = Array.isArray(ticket.tags) ? ticket.tags : [];
                                                    if (!currentTags.includes(val)) {
                                                        handleInlineUpdate('tags', [...currentTags, val]);
                                                    }
                                                    e.target.value = '';
                                                }
                                            }
                                        }} 
                                    />
                                </Dropdown.Menu>
                            </Dropdown>
                        </div>
                    </div>
                    <hr className="w-100" />
                    <div className="d-grid gap-2 w-100">
                        <h6 className="fw-bold mb-2 mt-2 text-secondary">Statut & Clôture</h6>
                        {isTicketClosed ? (
                            <Button variant="warning" onClick={handleReopenTicket} className="shadow-sm">🔓 Réouvrir le ticket</Button>
                        ) : isValidated ? (
                            <>
                                <div className="p-2.5 rounded bg-success bg-opacity-10 border border-success text-success text-center mb-1" style={{ fontSize: '0.85rem' }}>
                                    <strong>✅ Validé par le client</strong>
                                    <div className="small mt-0.5 text-dark">Le client a confirmé que tout est conforme.</div>
                                </div>
                                <Button variant="success" onClick={handleCloseTicket} className="fw-bold shadow-sm">
                                    🔒 Clôturer le ticket
                                </Button>
                            </>
                        ) : isPendingValidation ? (
                            <>
                                <div className="p-2.5 rounded bg-info bg-opacity-10 border border-info text-dark text-center mb-1" style={{ fontSize: '0.85rem' }}>
                                    <strong>⏳ En attente de validation client</strong>
                                    <div className="small mt-0.5 text-muted">Une demande de validation a été envoyée au client.</div>
                                </div>
                                <Button 
                                    variant="outline-secondary" 
                                    size="sm"
                                    onClick={() => handleInlineUpdate('status', STATUS.IN_PROGRESS, { lastUpdate: serverTimestamp() })} 
                                    className="shadow-sm"
                                >
                                    Annuler l'attente de validation
                                </Button>
                                <Button variant="success" onClick={handleCloseTicket} className="shadow-sm">
                                    🔒 Clôturer le ticket
                                </Button>
                            </>
                        ) : (
                            <>
                                {ticket.status !== STATUS.PENDING ? (
                                    <Button 
                                        variant="warning" 
                                        size="sm"
                                        className="fw-bold text-dark shadow-sm"
                                        onClick={() => handleInlineUpdate('status', STATUS.PENDING, { pendingSince: serverTimestamp() })}
                                    >
                                        🟠 Mettre en attente retour client
                                    </Button>
                                ) : (
                                    <Button 
                                        variant="outline-primary" 
                                        size="sm"
                                        className="fw-bold shadow-sm"
                                        onClick={() => handleInlineUpdate('status', STATUS.IN_PROGRESS, { pendingSince: null })}
                                    >
                                        🔵 Repasser en cours
                                    </Button>
                                )}
                                <Button 
                                    variant="outline-success" 
                                    size="sm"
                                    onClick={() => handleInlineUpdate('status', STATUS.PENDING_VALIDATION, { lastUpdate: serverTimestamp() })}
                                    className="fw-semibold shadow-sm"
                                >
                                    Terminé, prêt pour validation client
                                </Button>
                                <Button variant="success" onClick={handleCloseTicket} className="shadow-sm">
                                    🔒 Clôturer le ticket
                                </Button>
                            </>
                        )}
                    </div>
                </div>
            </div>

        <ImageModal 
            show={showImageModal} 
            onHide={() => setShowImageModal(false)} 
            imageUrl={currentImageUrl} 
        />
        </div>
    );
}
