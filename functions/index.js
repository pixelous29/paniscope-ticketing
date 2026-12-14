const functions = require("firebase-functions/v1");
const admin = require("firebase-admin");
const axios = require("axios");
const crypto = require("crypto");

admin.initializeApp();
const db = admin.firestore();
const storage = admin.storage();

const nodemailer = require("nodemailer");

const smtpTransporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || "ssl0.ovh.net",
  port: parseInt(process.env.SMTP_PORT || "465"),
  secure: true, // SSL
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

const APP_BASE_URL = (process.env.APP_BASE_URL || "https://support.paniscope.fr").replace(/\/+$/, "");

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * 1. NOTIFICATION MANAGERS
 * Se déclenche dès qu'un nouveau ticket est créé dans Firestore
 */
exports.notifyManagersOnNewTicket = functions.firestore
  .document("tickets/{ticketId}")
  .onCreate(async (snap, context) => {
    const ticketId = context.params.ticketId;
    
    // Parapluie de robustesse: Si le navigateur du client a gardé en cache (SW/PWA)
    // l'ancien comportement qui créait le ticket sans la conversation puis faisait un updateDoc...
    // On attend 1.5 seconde et on va lire l'état ultime en base de données !
    await new Promise(resolve => setTimeout(resolve, 1500));
    const ticketRef = admin.firestore().collection('tickets').doc(ticketId);
    const freshTicketSnap = await ticketRef.get();
    let ticket = freshTicketSnap.exists ? freshTicketSnap.data() : snap.data();

    // Affectation automatique à Lise Nusbaum par défaut
    if (!ticket.assignedTo || !Array.isArray(ticket.assignedTo) || ticket.assignedTo.length === 0) {
      console.log(`[ASSIGNATION] Affectation automatique du ticket ${ticketId} à Lise Nusbaum`);
      await ticketRef.update({ assignedTo: ["Lise Nusbaum"] });
      ticket.assignedTo = ["Lise Nusbaum"];
    }

    console.log(`Nouveau ticket détecté : ${ticketId} - Préparation Email pour Managers...`);

    let clientName = ticket.clientName || ticket.client || ticket.clientEmail;
    const isInternalTicket = !ticket.clientUid && !clientName;
    
    if (isInternalTicket) {
      clientName = "Ticket Interne";
    } else if (!clientName) {
      clientName = "Client inconnu";
    }

    let companyName = ticket.companyDomain || "";
    let clientUserData = null;

    if (ticket.clientUid) {
      try {
        const userDoc = await db.collection("users").doc(ticket.clientUid).get();
        if (userDoc.exists) {
          const userData = userDoc.data();
          clientUserData = userData;
          
          let userRealName = (userData.firstName || userData.lastName) 
            ? `${userData.firstName || ""} ${userData.lastName || ""}`.trim() 
            : userData.displayName;

          companyName = userData.company || companyName;

          if (userRealName) {
            clientName = companyName ? `${userRealName} (${companyName})` : userRealName;
          } else if (companyName) {
            // Prevent repeating the company name if it's already the default name
            clientName = (clientName === companyName) ? companyName : `${clientName} (${companyName})`;
          }
        }
      } catch (err) {
        console.error("Erreur lors de la récupération de la société de l'utilisateur:", err);
      }
    }

    const ticketUrl = `${APP_BASE_URL}/manager/ticket/${ticketId}`;
    
    let initialMessage = "Aucun contenu.";
    console.log(`[DEBUG_TICKET] conversation: ${JSON.stringify(ticket.conversation)}`);
    if (ticket.conversation && ticket.conversation.length > 0) {
      if (ticket.conversation[0].text && ticket.conversation[0].text.trim() !== "") {
        initialMessage = ticket.conversation[0].text;
      } else if (ticket.conversation[0].attachmentUrls && ticket.conversation[0].attachmentUrls.length > 0) {
        initialMessage = "Message envoyé sans texte (uniquement avec des pièces jointes).";
      }
    }

    const hasAttachments = (ticket.conversation && ticket.conversation.length > 0 && ticket.conversation[0].attachmentUrls && ticket.conversation[0].attachmentUrls.length > 0) || (ticket.attachmentUrls && ticket.attachmentUrls.length > 0);
    const attachmentNote = hasAttachments ? `<br><p>📎 <em>Ce ticket contient des pièces jointes (visibles depuis l'application).</em></p>` : "";

    const adminEmail = process.env.ADMIN_NOTIFICATION_EMAIL || "support@paniscope.fr";
    const fromEmail = process.env.SMTP_FROM || "support@paniscope.fr";

    let shouldSendNewTicketEmail = true;
    try {
      const adminUserQuery = await db.collection("users").where("email", "==", adminEmail.toLowerCase().trim()).get();
      if (!adminUserQuery.empty) {
        const adminUserData = adminUserQuery.docs[0].data();
        if (adminUserData.emailNotifications && adminUserData.emailNotifications.notifyOnNewTicket === false) {
          shouldSendNewTicketEmail = false;
          console.log(`[PREFERENCES] Notification de nouveau ticket désactivée par le manager/admin (${adminEmail})`);
        }
      }
    } catch (prefErr) {
      console.warn("Erreur lors de la vérification des préférences email manager:", prefErr.message);
    }

    if (shouldSendNewTicketEmail) {
      try {
        await smtpTransporter.sendMail({
          from: `"Support Paniscope" <${fromEmail}>`, 
          to: adminEmail,
          subject: `[Ticket #${ticketId}] ${ticket.subject}`,
          messageId: `<ticket-${ticketId}@paniscope.fr>`,
          html: `
            <div style="font-family: Arial, sans-serif; color: #333;">
              <div style="background-color: #0B1B2B; color: #D9AC5F; padding: 10px; border-radius: 5px 5px 0 0;">
                <h2 style="margin: 0;">Nouveau ticket de support</h2>
              </div>
              <div style="background: #ffffff; padding: 20px; border: 1px solid #ddd; border-top: none;">
                <p>Bonjour,</p>
                <p><strong>${clientName}</strong> a ouvert un nouveau ticket d'assistance.</p>
                <br>
                <p><strong>Sujet :</strong> ${ticket.subject}</p>
                <p><strong>Priorité :</strong> ${ticket.priority || "Normale"}</p>
                <br>
                <p><strong>Message original :</strong></p>
                <div style="background-color: #f9f9f9; padding: 15px; border-left: 4px solid #D9AC5F; white-space: pre-wrap;">${initialMessage}</div>
                ${attachmentNote}
                <br>
                <p><a href="${ticketUrl}" style="background-color: #0B1B2B; color: white; padding: 10px 15px; text-decoration: none; border-radius: 4px;">Répondre depuis l'application</a></p>
                <p style="font-size: 13px; color: #555; margin-top: 15px;">Vous pouvez également répondre directement à cet email pour converser avec le client. La réponse sera automatiquement ajoutée dans l'application et transmise au client !</p>
              </div>
            </div>
          `
        });
        console.log(`✅ Email de notification envoyé aux managers (${adminEmail}) pour le ticket ${ticketId}`);
      } catch (error) {
        console.error(`❌ Erreur lors de l'envoi de l'email aux managers :`, error.message);
      }
    }

    // Envoi d'une notification sur le salon Matrix "Support Paniscope"
    const matrixServer = process.env.MATRIX_HOMESERVER_URL || "https://mtxdev.paniscope.fr";
    const matrixToken = process.env.MATRIX_ACCESS_TOKEN;
    const matrixRoomId = process.env.MATRIX_ROOM_ID;

    if (matrixToken && matrixRoomId) {
      try {
        const safeMessage = initialMessage
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#039;");

        const matrixMessageBody = `Nouveau ticket #${ticketId} de ${clientName}\nSujet : ${ticket.subject}\nMessage : ${initialMessage}`;
        const matrixMessageHtml = `
          <strong>Nouveau ticket de support</strong><br>
          <strong>ID :</strong> #${ticketId}<br>
          <strong>Client :</strong> ${clientName}<br>
          <strong>Sujet :</strong> ${ticket.subject}<br>
          <strong>Priorité :</strong> ${ticket.priority || "Normale"}<br>
          <br>
          <strong>Message original :</strong>
          <blockquote>${safeMessage.replace(/\n/g, "<br>")}</blockquote>
          <br>
          <p><a href="${ticketUrl}">Répondre depuis l'application</a></p>
        `.trim();

        const matrixResponse = await axios.post(
          `${matrixServer}/_matrix/client/v3/rooms/${encodeURIComponent(matrixRoomId)}/send/m.room.message`,
          {
            msgtype: "m.text",
            body: matrixMessageBody,
            format: "org.matrix.custom.html",
            formatted_body: matrixMessageHtml,
          },
          {
            headers: {
              Authorization: `Bearer ${matrixToken}`,
              "Content-Type": "application/json",
            },
          }
        );
        console.log(`✅ Notification Matrix envoyée avec succès pour le ticket ${ticketId}`);

        // Mémorise l'identifiant du message pour y rattacher l'analyse IA (voir aiAnalysis.js).
        // Partie privée du ticket : réservée au personnel, jamais lisible par un client.
        try {
          if (matrixResponse.data && matrixResponse.data.event_id) {
            await db.doc(`tickets/${ticketId}/private/matrix`).set({
              eventId: matrixResponse.data.event_id,
              roomId: matrixRoomId,
            });
          }
        } catch (saveError) {
          console.error(`⚠️ Identifiant du message Matrix non mémorisé pour le ticket ${ticketId} :`, saveError.message);
        }
      } catch (matrixError) {
        const errMsg = matrixError.response ? JSON.stringify(matrixError.response.data) : matrixError.message;
        console.error(`❌ Erreur lors de l'envoi de la notification Matrix pour le ticket ${ticketId} :`, errMsg);
      }
    } else {
      console.warn("⚠️ Notification Matrix ignorée : MATRIX_ACCESS_TOKEN ou MATRIX_ROOM_ID manquant.");
    }

    // Envoi de l'accusé de réception automatique au client (création par email ou via l'application web)
    try {
      const isTicketMarkedInternal =
        isInternalTicket ||
        (ticket.clientName === "Ticket Interne" && !ticket.clientUid && !ticket.clientEmail);

      if (!isTicketMarkedInternal) {
        const clientRecipientEmail = (ticket.clientEmail || (clientUserData && clientUserData.email) || "").trim();

        if (clientRecipientEmail && clientRecipientEmail.toLowerCase() !== fromEmail.toLowerCase()) {
          if (!clientUserData) {
            const clientQuery = await db
              .collection("users")
              .where("email", "==", clientRecipientEmail.toLowerCase())
              .limit(1)
              .get();
            if (!clientQuery.empty) {
              clientUserData = clientQuery.docs[0].data();
            }
          }

          let shouldSendClientAckEmail = true;
          if (
            clientUserData &&
            clientUserData.emailNotifications &&
            clientUserData.emailNotifications.notifyOnTicketCreation === false
          ) {
            shouldSendClientAckEmail = false;
            console.log(`[PREFERENCES] Accusé de réception d'ouverture désactivé par le client (${clientRecipientEmail})`);
          }

          if (shouldSendClientAckEmail) {
            const matchesAccountOwner =
              clientUserData &&
              clientUserData.email &&
              clientUserData.email.toLowerCase().trim() === clientRecipientEmail.toLowerCase();

            let greetingName = "";
            if (matchesAccountOwner) {
              greetingName = (clientUserData.firstName || clientUserData.displayName || "").trim();
            }

            const greetingHtml = greetingName
              ? `Bonjour <strong>${escapeHtml(greetingName)}</strong>,`
              : "Bonjour,";
            const greetingText = greetingName ? `Bonjour ${greetingName},` : "Bonjour,";

            const ticketSubject = ticket.subject || "Sans objet";
            const clientTicketUrl = `${APP_BASE_URL}/ticket/${ticketId}`;
            const safeSubjectHtml = escapeHtml(ticketSubject);
            const safeInitialMessageHtml = escapeHtml(initialMessage);

            const ackMailOptions = {
              from: `"Support Paniscope" <${fromEmail}>`,
              to: clientRecipientEmail,
              subject: `[Ticket #${ticketId}] Confirmation d'ouverture - ${ticketSubject}`,
              inReplyTo: `<ticket-${ticketId}@paniscope.fr>`,
              references: [`<ticket-${ticketId}@paniscope.fr>`],
              html: `
                <div style="font-family: Arial, sans-serif; color: #212529; line-height: 1.6; max-width: 640px; margin: 0 auto;">
                  <div style="color: #6c757d; font-size: 12px; margin-bottom: 16px;">
                    --- Répondez au-dessus de cette ligne ---
                  </div>
                  <div style="background-color: #0B1B2B; color: #ffffff; padding: 16px 20px; border-radius: 6px 6px 0 0;">
                    <h2 style="margin: 0; font-size: 18px; color: #D9AC5F;">Confirmation d'ouverture de votre ticket</h2>
                    <p style="margin: 4px 0 0; font-size: 13px; color: #ffffff;">Ticket #${escapeHtml(ticketId)}</p>
                  </div>
                  <div style="background-color: #ffffff; color: #212529; padding: 20px; border: 1px solid #dee2e6; border-top: none; border-radius: 0 0 6px 6px;">
                    <p style="margin-top: 0;">${greetingHtml}</p>
                    <p>Votre demande a bien été enregistrée sous le numéro <strong>#${escapeHtml(ticketId)}</strong>. Votre ticket est désormais ouvert et une réponse vous sera apportée <strong>dans les plus brefs délais</strong>.</p>
                    <div style="background-color: #f8f9fa; color: #212529; padding: 14px; border: 1px solid #e2e8f0; border-left: 4px solid #D9AC5F; border-radius: 4px; margin: 18px 0;">
                      <p style="margin: 0 0 6px 0; font-size: 13px;"><strong>Sujet :</strong> ${safeSubjectHtml}</p>
                      <p style="margin: 0 0 6px 0; font-size: 13px;"><strong>Message initial :</strong></p>
                      <div style="white-space: pre-wrap; font-size: 13px; color: #212529;">${safeInitialMessageHtml}</div>
                    </div>
                    <p>Vous pouvez suivre l'avancement et l'historique de votre ticket à tout moment depuis votre espace support sur <a href="${APP_BASE_URL}" style="color: #0d6efd; font-weight: bold;">support.paniscope.fr</a> :</p>
                    <p style="margin: 20px 0;">
                      <a href="${clientTicketUrl}" style="display: inline-block; background-color: #0B1B2B; color: #ffffff; padding: 12px 20px; text-decoration: none; border-radius: 5px; font-weight: bold;">Suivre mon ticket sur support.paniscope.fr</a>
                    </p>
                    <p style="font-size: 13px; color: #495057;">Vous pouvez également répondre directement à cet e-mail pour ajouter des précisions à votre demande.</p>
                    <hr style="border: none; border-top: 1px solid #dee2e6; margin: 24px 0 12px;" />
                    <p style="font-size: 12px; color: #6c757d; margin-bottom: 0;">L'équipe Support Paniscope — <a href="${APP_BASE_URL}" style="color: #0d6efd;">support.paniscope.fr</a></p>
                  </div>
                </div>
              `,
              text: `--- Répondez au-dessus de cette ligne ---\n\n${greetingText}\n\nVotre demande a bien été enregistrée sous le numéro #${ticketId}.\nVotre ticket est désormais ouvert et une réponse vous sera apportée dans les plus brefs délais.\n\nSujet : ${ticketSubject}\nMessage initial :\n${initialMessage}\n\nVous pouvez suivre ce ticket à tout moment depuis support.paniscope.fr : ${clientTicketUrl}\nVous pouvez également répondre directement à cet e-mail pour ajouter des précisions à votre demande.\n\nL'équipe Support Paniscope`,
            };

            if (Array.isArray(ticket.ccEmails) && ticket.ccEmails.length > 0) {
              const cleanCc = ticket.ccEmails.filter(
                (email) =>
                  email &&
                  email.toLowerCase().trim() !== clientRecipientEmail.toLowerCase() &&
                  email.toLowerCase().trim() !== fromEmail.toLowerCase()
              );
              if (cleanCc.length > 0) {
                ackMailOptions.cc = cleanCc.join(",");
              }
            }

            await smtpTransporter.sendMail(ackMailOptions);
            console.log(`✅ Accusé de réception d'ouverture envoyé à ${clientRecipientEmail} pour le ticket #${ticketId}`);
          }
        }
      }
    } catch (ackError) {
      console.error(`❌ Erreur lors de l'envoi de l'accusé de réception client (Ticket ${ticketId}) :`, ackError.message);
    }
  });

/**
 * 1.bis NOTIFICATION DEVELOPER SUR ASSIGNATION
 * Se déclenche quand un développeur est assigné à un ticket (Création ou Mise à jour)
 */
exports.notifyDeveloperOnAssignment = functions.firestore
  .document("tickets/{ticketId}")
  .onWrite(async (change, context) => {
    const ticketId = context.params.ticketId;
    const beforeData = change.before.exists ? change.before.data() : null;
    const afterData = change.after.exists ? change.after.data() : null;

    if (!afterData) return; // Ticket supprimé

    const oldAssignedTo = beforeData && Array.isArray(beforeData.assignedTo) ? beforeData.assignedTo : [];
    const newAssignedTo = afterData.assignedTo && Array.isArray(afterData.assignedTo) ? afterData.assignedTo : [];
    
    // Nouveaux développeurs assignés
    const newlyAssignedNames = newAssignedTo.filter(name => !oldAssignedTo.includes(name));

    if (newlyAssignedNames.length > 0) {
      try {
        console.log(`Nouveaux développeurs assignés au ticket ${ticketId} : ${newlyAssignedNames.join(', ')}. Préparation des emails...`);
        
        // Récupérer les emails des développeurs par leur nom
        const devsQuery = await db.collection("users").where("role", "==", "developer").get();
        const devsToNotify = [];
        
        devsQuery.forEach(doc => {
          const devData = doc.data();
          const devName = devData.displayName || devData.firstName || devData.email;
          if (newlyAssignedNames.includes(devName) && devData.email) {
            if (devData.emailNotifications && devData.emailNotifications.notifyOnAssignment === false) {
              console.log(`[PREFERENCES] Notification d'assignation désactivée par le développeur ${devName}`);
              return;
            }
            devsToNotify.push({ email: devData.email, name: devName });
          }
        });

        if (devsToNotify.length === 0) {
          console.warn(`Impossible de trouver les emails pour les développeurs assignés : ${newlyAssignedNames.join(', ')}`);
          return;
        }
        
        let clientName = afterData.clientName || afterData.client || afterData.clientEmail;
        const isInternalTicket = !afterData.clientUid && !clientName;
        if (isInternalTicket) {
          clientName = "Ticket Interne";
        } else if (!clientName) {
          clientName = "Client inconnu";
        }
        
        const ticketUrl = `${APP_BASE_URL}/dev/ticket/${ticketId}`;
        const fromEmail = process.env.SMTP_FROM || "support@paniscope.fr";

        for (const dev of devsToNotify) {
            await smtpTransporter.sendMail({
              from: `"Support Paniscope" <${fromEmail}>`, 
              to: dev.email,
              subject: `[Ticket #${ticketId}] ${afterData.subject}`,
              html: `
                <div style="font-family: Arial, sans-serif; color: #333;">
                  <div style="background-color: #0B1B2B; color: #D9AC5F; padding: 10px; border-radius: 5px 5px 0 0;">
                    <h2 style="margin: 0;">Nouvelle assignation de ticket</h2>
                  </div>
                  <div style="background: #ffffff; padding: 20px; border: 1px solid #ddd; border-top: none;">
                    <p>Bonjour <strong>${dev.name}</strong>,</p>
                    <p>Vous avez été assigné au ticket <strong>#${ticketId}</strong>.</p>
                    <br>
                    <p><strong>Client :</strong> ${clientName}</p>
                    <p><strong>Sujet :</strong> ${afterData.subject}</p>
                    <p><strong>Priorité :</strong> ${afterData.priority || "Normale"}</p>
                    <br>
                    <p><a href="${ticketUrl}" style="background-color: #0B1B2B; color: white; padding: 10px 15px; text-decoration: none; border-radius: 4px;">Voir le ticket</a></p>
                  </div>
                </div>
              `
            });
            console.log(`✉️ Email d'assignation envoyé au développeur (${dev.email}) pour le ticket ${ticketId}`);
        }
      } catch (err) {
        console.error(`❌ Erreur lors de l'envoi de l'email d'assignation aux développeurs :`, err.message);
      }
    }
  });



/**
 * 2. EMAIL -> TICKET (WebHook Inbound)
 * Reçoit les emails de Make via multipart/form-data
 */
const busboy = require("busboy");

exports.inboundEmailToTicket = functions.https.onRequest((req, res) => {
  if (req.method !== "POST") {
    return res.status(405).send("Method Not Allowed");
  }

  const bb = busboy({ headers: req.headers });
  const fields = {};
  const files = [];

  bb.on("field", (name, val) => {
    fields[name] = val;
  });

  bb.on("file", (name, file, info) => {
    console.log(
      `Fichier détecté -> param: ${name}, filename: ${info.filename}, mime: ${info.mimeType}`,
    );
    const fileName = info.filename || `piece_jointe_${Date.now()}`;
    const fileMimeType = info.mimeType || "application/octet-stream";
    let chunks = [];

    file.on("data", (data) => {
      chunks.push(data);
    });

    file.on("end", () => {
      files.push({
        fileName: fileName,
        fileMimeType: fileMimeType,
        fileData: Buffer.concat(chunks),
      });
    });
  });

  bb.on("finish", async () => {
    try {
      const fromHeader = fields.from || "";
      let subject = fields.subject || "Sans objet";
      let plain = fields.text || "";

      // --- NOUVEAU: Extraction de l'ID du ticket et Nettoyage du corps ---
      const ticketIdMatch = subject.match(/(?:\[|\b)(?:Ticket|Billet)(?:[\s:]*#\s*([a-zA-Z0-9]+)|[\s:]+(\d{1,7}))(?:\]|\b)/i);
      let existingTicketId = null;
      if (ticketIdMatch) {
        const rawId = ticketIdMatch[1] || ticketIdMatch[2];
        existingTicketId = /^\d+$/.test(rawId) ? rawId.padStart(7, "0") : rawId;
      }

      if (plain.includes("--- Répondez au-dessus de cette ligne ---")) {
        plain = plain.split("--- Répondez au-dessus de cette ligne ---")[0];
      }

      const lines = plain.split("\n");
      const cleanLines = [];
      for (let line of lines) {
        if (line.trim().startsWith(">")) continue;
        if (line.match(/^On .* wrote:$/i) || line.match(/^Le .* a écrit :$/i))
          break;
        if (line.match(/_{10,}/)) break;
        cleanLines.push(line);
      }
      plain = cleanLines.join("\n").trim();

      if (!plain && files.length === 0) {
        console.log("Email vide après nettoyage, on ignore.");
        return res.status(200).send("Email vide ignoré.");
      }
      // -------------------------------------------------------------------

      // Extraction de l'email avec une RegEx robuste qui trouve le texte format email
      const emailMatch = fromHeader.match(
        /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/,
      );
      const from = emailMatch
        ? emailMatch[0].toLowerCase().trim()
        : fromHeader.toLowerCase().trim();

      const systemEmailLower = (process.env.SMTP_FROM || "support@paniscope.fr").toLowerCase();
      if (from === systemEmailLower) {
         console.log(`Boucle évitée: L'email provient du système (${from}). On l'ignore.`);
         return res.status(200).send("Email système ignoré (évitement de boucle).");
      }

      console.log(
        `Mail reçu brut: ${fromHeader} -> Email extrait: ${from} - Sujet: ${subject}`,
      );

      // 1. Chercher l'utilisateur par son email exact d'abord
      let userQuery = await db
        .collection("users")
        .where("email", "==", from)
        .limit(1)
        .get();

      let userData = null;
      let userId = null;

      if (!userQuery.empty) {
        userData = userQuery.docs[0].data();
        userId = userQuery.docs[0].id;
      } else {
        // 1.bis. L'utilisateur n'existe pas, on cherche si le nom de domaine correspond à une extension autorisée (companyDomain)
        console.log(
          `Utilisateur non trouvé par email, recherche par extension...`,
        );
        const domainMatch = from.match(/@(.+)$/);

        if (domainMatch && domainMatch[1]) {
          const emailDomain = domainMatch[1].toLowerCase();

          // Ignorer les domaines publics fréquents pour éviter d'associer un inconnu @gmail.com avec un autre client @gmail.com
          const publicDomains = [
            "gmail.com",
            "yahoo.fr",
            "yahoo.com",
            "hotmail.fr",
            "hotmail.com",
            "outlook.fr",
            "outlook.com",
            "orange.fr",
            "wanadoo.fr",
            "sfr.fr",
            "free.fr",
            "laposte.net",
          ];

          if (!publicDomains.includes(emailDomain)) {
            // Chercher le premier utilisateur qui a ce companyDomain
            const domainQuery = await db
              .collection("users")
              .where("companyDomain", "==", emailDomain)
              .limit(1)
              .get();

            if (!domainQuery.empty) {
              userData = domainQuery.docs[0].data();
              userId = domainQuery.docs[0].id;
              console.log(
                `Utilisateur non référencé (${from}) mais rattaché à l'entreprise via le domaine : ${emailDomain}`,
              );
            }
          } else {
            console.log(
              `Domaine public ignoré pour l'association d'entreprise : ${emailDomain}`,
            );
          }
        }
      }

      if (!userData) {
        console.log(
          `Expéditeur inconnu et aucun domaine entreprise correspondant : ${from}`,
        );
        return res.status(200).send("Expéditeur inconnu, ticket non créé.");
      }

      // 2. Gérer les pièces jointes (jusqu'à 4)
      const attachmentUrls = [];
      const bucket = storage.bucket("paniscope-ticketing.firebasestorage.app");

      // On limite le traitement à 4 fichiers maximum
      const filesToProcess = files.slice(0, 4);

      for (const fileObj of filesToProcess) {
        if (fileObj.fileData && fileObj.fileData.length > 0) {
          console.log(
            `Traitement de la pièce jointe (taille: ${fileObj.fileData.length} octets) : ${fileObj.fileName}`,
          );
          const safeName = fileObj.fileName.replace(/[^a-zA-Z0-9.-]/g, "_"); // sécuriser le nom
          const storedFileName = `attachments/email_${Date.now()}_${safeName}`;
          const storageFile = bucket.file(storedFileName);

          const token = require("crypto").randomUUID();

          await storageFile.save(fileObj.fileData, {
            metadata: {
              contentType: fileObj.fileMimeType,
              metadata: {
                firebaseStorageDownloadTokens: token,
              },
            },
          });

          const attachmentUrl = `https://firebasestorage.googleapis.com/v0/b/paniscope-ticketing.firebasestorage.app/o/${encodeURIComponent(
            storedFileName,
          )}?alt=media&token=${token}`;

          attachmentUrls.push(attachmentUrl);
          console.log(`Fichier uploadé avec succès : ${attachmentUrl}`);
        }
      }

      let userRole = userData && userData.role ? userData.role : "client";
      let messageAuthor = "Client";
      if (userRole === "manager" || userRole === "admin") {
        messageAuthor = "Manager";
      } else if (userRole === "developer" || userRole === "dev") {
        messageAuthor = "Développeur";
      }

      const initialMessage = {
        author: messageAuthor,
        uid: userId,
        text: plain,
        timestamp: new Date(),
        displayName: (userData && userData.displayName && userData.company) ? `${userData.displayName} (${userData.company})` : (userData ? (userData.displayName || userData.company || from) : from),
        photoURL: (userData && userData.photoURL) || null,
      };

      if (attachmentUrls.length > 0) {
        initialMessage.attachmentUrls = attachmentUrls;
      }

      // 3. Gérer l'ajout au ticket existant ou création d'un nouveau
      if (existingTicketId) {
        const ticketRef = db.collection("tickets").doc(existingTicketId);
        const ticketDoc = await ticketRef.get();

        if (ticketDoc.exists) {
          const ticketData = ticketDoc.data();

          // --- PROTECTION ANTI-TÉLESCOPAGE / SÉCURITÉ ---
          // Vérifier que l'expéditeur a la légitimité d'écrire sur ce ticket :
          // 1. Il est l'auteur principal (clientEmail)
          // 2. Il appartient à la même entreprise (même companyDomain)
          // 3. Il est déjà listé en copie (ccEmails)
          // 4. Il s'agit d'un membre de l'équipe Paniscope (manager, admin, dev)
          const isAuthor = ticketData.clientEmail && from === ticketData.clientEmail.toLowerCase().trim();
          const isDomainMatch = !!(ticketData.companyDomain && userData && userData.companyDomain && userData.companyDomain.toLowerCase().trim() === ticketData.companyDomain.toLowerCase().trim());
          const isCc = Array.isArray(ticketData.ccEmails) && ticketData.ccEmails.some((cc) => cc.toLowerCase().trim() === from);
          const isStaff = userRole === "manager" || userRole === "admin" || userRole === "developer" || userRole === "dev";

          const isAuthorized = isAuthor || isDomainMatch || isCc || isStaff;

          if (!isAuthorized) {
            console.warn(
              `[ANTI-TÉLESCOPAGE] Expéditeur ${from} non rattaché au ticket #${existingTicketId}. Traitement en nouveau ticket indépendant.`,
            );
            subject = subject
              .replace(/Re:\s*/gi, "")
              .replace(/\[?(?:Ticket|Billet)[\s:#]*[a-zA-Z0-9]+\]?\s*/gi, "")
              .trim() || subject;
          } else {
            // Vérification si le ticket est clos
            if (
              ticketData.status === "Ticket Clôturé" ||
              ticketData.status === "Fermé" ||
              ticketData.status === "CLOSED" ||
              ticketData.status === "Clôturé"
            ) {
              console.log(
                `Tentative de réponse sur ticket clos ${existingTicketId} rejetée. Envoi d'un email d'information.`,
              );

              const fromEmail = process.env.SMTP_FROM || "support@paniscope.fr";
              await smtpTransporter.sendMail({
                from: `"Support Paniscope" <${fromEmail}>`,
                to: from, // L'email de l'expéditeur
                subject: `Re: [Ticket #${existingTicketId}] Ticket Clôturé`,
                text: `Bonjour,\n\nVous avez tenté de répondre au ticket #${existingTicketId}, mais celui-ci est actuellement clôturé.\n\nSi votre problème persiste ou si vous avez une nouvelle demande, nous vous invitons à ouvrir un nouveau ticket en envoyant un nouvel e-mail à cette adresse (sans répondre à cet e-mail ci).\n\nL'équipe Support Paniscope.`,
                html: `
                    <div style="font-family: Arial, sans-serif; color: #333;">
                      <p>Bonjour,</p>
                      <p>Vous avez tenté de répondre au ticket <strong>#${existingTicketId}</strong>, mais celui-ci est actuellement <strong>clôturé</strong>.</p>
                      <p>Si votre problème persiste ou si vous avez une nouvelle demande, nous vous invitons à ouvrir un nouveau ticket en envoyant un nouvel e-mail à cette adresse (sans utiliser la fonction "Répondre").</p>
                      <br>
                      <p>L'équipe Support Paniscope.</p>
                    </div>
                  `,
              });

              return res
                .status(200)
                .send(
                  `Réponse ignorée (Ticket #${existingTicketId} clôturé) et notification envoyée.`,
                );
            }

            // Gestion des ccEmails si la personne qui répond n'est pas l'auteur principal
            const updatedCcEmails = Array.isArray(ticketData.ccEmails)
              ? [...ticketData.ccEmails]
              : [];
            if (
              from !== ticketData.clientEmail &&
              !updatedCcEmails.includes(from) &&
              from !== systemEmailLower
            ) {
              updatedCcEmails.push(from);
            }

            const updates = {
              ccEmails: updatedCcEmails,
              lastUpdate: admin.firestore.FieldValue.serverTimestamp(),
            };

            let detectedReaction = null;
            if (attachmentUrls.length === 0) {
                const emojiMatch = plain.match(/(?:a r[ée]agi(?: à votre message)? avec|reacted(?: to your message)?[:\s]+|\[(like|love|laugh)\])[\s:"«»“”]*(👍|❤️|😂|😮|😢|🙏|👀|✅)/iu);
                if (emojiMatch && emojiMatch[2]) {
                    detectedReaction = emojiMatch[2];
                } else if (emojiMatch && emojiMatch[1]) {
                    const kw = emojiMatch[1].toLowerCase();
                    if (kw === 'like') detectedReaction = '👍';
                    if (kw === 'love') detectedReaction = '❤️';
                    if (kw === 'laugh') detectedReaction = '😂';
                } else {
                    const reactionMatch = plain.match(/^(?:.*?)(liked|a aim[ée]s?|loved|a ador[ée]s?|laughed at|a ri [àde]|emphasized|a mis l['’]accent sur|questioned|a remis en question|disliked|a moins aim[ée]s?)(?:\s+your message|\s+votre message|\s*[:"«»“”])/i) || 
                                          subject.match(/^(liked|a aim[ée]s?|loved|a ador[ée]s?|laughed at|a ri [àde]|emphasized|a mis l['’]accent sur|questioned|a remis en question|disliked|a moins aim[ée]s?)/i);
                    if (reactionMatch) {
                        const keyword = (reactionMatch[1]).toLowerCase();
                        if (keyword.includes('lik') || keyword.includes('aim')) detectedReaction = '👍';
                        else if (keyword.includes('lov') || keyword.includes('ador')) detectedReaction = '❤️';
                        else if (keyword.includes('laugh') || keyword.includes('ri ')) detectedReaction = '😂';
                        else if (keyword.includes('emphasiz') || keyword.includes('accent')) detectedReaction = '👀';
                        else if (keyword.includes('question') || keyword.includes('remis')) detectedReaction = '😮';
                        else if (keyword.includes('dislik') || keyword.includes('moins aim')) detectedReaction = '😢';
                    } else if (/^(👍|❤️|😂|😮|😢|🙏|👀|✅)\s*$/u.test(plain.trim())) {
                        detectedReaction = plain.trim();
                    }
                }
            }

            if (detectedReaction && ticketData.conversation && ticketData.conversation.length > 0) {
                const conversation = [...ticketData.conversation];
                const lastMsg = conversation[conversation.length - 1];
                if (!lastMsg.reactions) lastMsg.reactions = {};
                if (!lastMsg.reactions[detectedReaction]) lastMsg.reactions[detectedReaction] = [];
                
                const alreadyReacted = lastMsg.reactions[detectedReaction].some(u => u.uid === userId || u.email === from);
                if (!alreadyReacted) {
                    lastMsg.reactions[detectedReaction].push({
                        uid: userId,
                        displayName: initialMessage.displayName,
                        email: from
                    });
                }
                updates.conversation = conversation;
                console.log(`Réaction ${detectedReaction} extraite de l'email et ajoutée au dernier message.`);
            } else {
                updates.conversation = admin.firestore.FieldValue.arrayUnion(initialMessage);
                updates.hasNewClientMessage = true;
                
                if (
                  ticketData.status === "En attente" ||
                  ticketData.status === "En attente de validation"
                ) {
                  updates.status = "En cours";
                  updates.pendingSince = null;
                }
            }

            await ticketRef.update(updates);

            console.log(
              `Réponse ajoutée au ticket existant : ${existingTicketId}`,
            );
            return res
              .status(200)
              .send(`Réponse ajoutée au ticket #${existingTicketId}`);
          }
        } else {
          console.log(
            `Ticket ${existingTicketId} introuvable. Création d'un nouveau ticket.`,
          );
          subject = subject
            .replace(/Re:\s*/gi, "")
            .replace(/\[?(?:Ticket|Billet)[\s:#]*[a-zA-Z0-9]+\]?\s*/gi, "")
            .trim() || subject;
        }
      }

      // CAS 2 : CREATION D'UN NOUVEAU TICKET
      const newTicket = {
        subject: subject,
        clientUid: userId,
        clientEmail: from, // L'email de la personne qui a écrit
        client: (userData && userData.displayName && userData.company) ? `${userData.displayName} (${userData.company})` : (userData ? (userData.company || userData.displayName) : from),
        companyDomain: userData ? userData.companyDomain : null, // On ajoute le companyDomain pour le partage
        status: "Nouveau",
        priority: "Normale",
        submittedAt: admin.firestore.FieldValue.serverTimestamp(),
        lastUpdate: admin.firestore.FieldValue.serverTimestamp(),
        conversation: [initialMessage],
        hasNewClientMessage: true,
        ccEmails: [], // On initialise le tableau ccEmails
      };

      // On ajoute EXCLUSIVEMENT l'expéditeur en CC.
      // S'il s'agit d'un membre non-inscrit, cela garantit qu'il recevra les réponses.
      // Le titulaire du compte (userData.email) n'est PAS mis en copie automatiquement.
      if (from && from !== systemEmailLower) {
        newTicket.ccEmails.push(from);
      }

      if (attachmentUrls.length > 0) {
        newTicket.attachmentUrls = attachmentUrls;
      }

      const counterRef = db.collection("counters").doc("ticketCounter");
      const nextIdStr = await db.runTransaction(async (t) => {
        const counterDoc = await t.get(counterRef);
        let nextNum = 1;

        if (counterDoc.exists) {
          nextNum = counterDoc.data().lastId + 1;
        }

        t.set(counterRef, { lastId: nextNum }, { merge: true });
        return String(nextNum).padStart(7, '0');
      });

      const docRef = db.collection("tickets").doc(nextIdStr);
      await docRef.set(newTicket);
      console.log(`Ticket créé via email avec l'ID : ${docRef.id}`);

      return res.status(200).send(`Ticket #${docRef.id} créé !`);
    } catch (error) {
      console.error("Erreur lourde process email:", error);
      return res.status(500).send("Erreur interne du Cloud.");
    }
  });

  bb.end(req.rawBody);
});

/**
 * 3. NOTIFICATION EMAIL - NOUVELLE INSCRIPTION
 * Se déclenche quand un nouveau document utilisateur est créé dans Firestore
 * Envoie un email de notification à l'admin pour gérer la demande
 */
exports.notifyAdminOnNewUser = functions.firestore
  .document("users/{userId}")
  .onCreate(async (snap, context) => {
    const userData = snap.data();
    const userId = context.params.userId;

    // Ne notifier que pour les comptes en attente de validation
    if (userData.status !== "pending") {
      console.log(
        `Utilisateur ${userId} créé avec le statut "${userData.status}", pas de notification.`,
      );
      return;
    }

    const adminEmail =
      process.env.ADMIN_NOTIFICATION_EMAIL || "yves@paniscope.fr";
    const fromEmail = process.env.SMTP_FROM || "support@paniscope.fr";

    let shouldSendNewUserEmail = true;
    try {
      const adminUserQuery = await db.collection("users").where("email", "==", adminEmail.toLowerCase().trim()).get();
      if (!adminUserQuery.empty) {
        const adminUserData = adminUserQuery.docs[0].data();
        if (adminUserData.emailNotifications && adminUserData.emailNotifications.notifyOnNewUser === false) {
          shouldSendNewUserEmail = false;
          console.log(`[PREFERENCES] Notification de nouvel utilisateur désactivée par l'admin (${adminEmail})`);
        }
      }
    } catch (prefErr) {
      console.warn("Erreur lors de la vérification des préférences email admin:", prefErr.message);
    }

    if (!shouldSendNewUserEmail) return;

    const displayName =
      userData.displayName ||
      `${userData.firstName || ""} ${userData.lastName || ""}`.trim() ||
      userData.email;
    const company = userData.company ? ` (${userData.company})` : "";

    console.log(
      `Nouvelle inscription détectée : ${displayName} - Email: ${userData.email}`,
    );

    try {
      await smtpTransporter.sendMail({
        from: `"Support Paniscope" <${fromEmail}>`,
        to: adminEmail,
        subject: `🆕 Nouvelle demande de compte - ${displayName}`,
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
            <div style="background: linear-gradient(135deg, #0d6efd, #6f42c1); padding: 20px; border-radius: 10px 10px 0 0; color: white;">
              <h2 style="margin: 0;">🆕 Nouvelle demande de compte</h2>
              <p style="margin: 5px 0 0; opacity: 0.9;">Support Paniscope</p>
            </div>
            <div style="background: #f8f9fa; padding: 20px; border: 1px solid #dee2e6; border-top: none; border-radius: 0 0 10px 10px;">
              <p>Bonjour,</p>
              <p><strong>${displayName}${company}</strong> a fait une demande de création de compte sur <strong>Support Paniscope</strong>.</p>
              <table style="width: 100%; border-collapse: collapse; margin: 15px 0;">
                <tr>
                  <td style="padding: 8px; border-bottom: 1px solid #dee2e6; font-weight: bold; width: 120px;">Nom</td>
                  <td style="padding: 8px; border-bottom: 1px solid #dee2e6;">${displayName}</td>
                </tr>
                <tr>
                  <td style="padding: 8px; border-bottom: 1px solid #dee2e6; font-weight: bold;">Email</td>
                  <td style="padding: 8px; border-bottom: 1px solid #dee2e6;">${userData.email}</td>
                </tr>
                ${userData.company ? `<tr><td style="padding: 8px; border-bottom: 1px solid #dee2e6; font-weight: bold;">Société</td><td style="padding: 8px; border-bottom: 1px solid #dee2e6;">${userData.company}</td></tr>` : ""}
              </table>
              <p>Merci de gérer cette demande en vous rendant sur le panneau d'administration :</p>
              <p style="text-align: center;">
                <a href="${APP_BASE_URL}/admin/users" 
                   style="display: inline-block; background: #0d6efd; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold;">
                  Gérer les utilisateurs
                </a>
              </p>
              <p style="color: #6c757d; font-size: 0.85rem; margin-top: 20px;">
                Cet email a été envoyé automatiquement par Support Paniscope.
              </p>
            </div>
          </div>
        `,
      });

      console.log(
        `✅ Email de notification envoyé à ${adminEmail} pour l'inscription de ${displayName}`,
      );
    } catch (error) {
      console.error(
        `❌ Erreur lors de l'envoi de l'email de notification :`,
        error.message,
      );
    }
  });

/**
 * 4. CREATION DE COMPTE CLIENT (par un Manager)
 * Permet à un Manager de créer un compte client sans être déconnecté
 */
exports.createClientAccount = functions.https.onCall(async (data, context) => {
  // Vérifier que l'appelant est authentifié
  if (!context.auth) {
    throw new functions.https.HttpsError(
      "unauthenticated",
      "Vous devez être connecté pour effectuer cette action.",
    );
  }

  // Vérifier que l'appelant est un manager
  const callerId = context.auth.uid;
  const callerDoc = await db.collection("users").doc(callerId).get();
  if (!callerDoc.exists || callerDoc.data().role !== "manager") {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Seuls les managers peuvent créer de nouveaux comptes.",
    );
  }

  const { email, firstName, lastName, company, photoBase64 } = data;
  let { password } = data;

  if (!email || !firstName || !lastName) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Tous les champs obligatoires (email, prénom, nom) doivent être fournis.",
    );
  }

  const crypto = require("crypto");
  // Auto-generate password for security if not provided
  if (!password) {
    password = crypto.randomUUID().slice(0, 12) + "A1!";
  }

  try {
    // 1. Création de l'utilisateur dans Firebase Auth
    const userRecord = await admin.auth().createUser({
      email: email,
      password: password,
      displayName: `${firstName} ${lastName}`.trim(),
    });

    let finalPhotoURL = null;

    if (photoBase64) {
      try {
        const matches = photoBase64.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
        if (matches && matches.length === 3) {
          const type = matches[1];
          const buffer = Buffer.from(matches[2], "base64");
          const extension = type.split("/")[1] || "jpeg";
          const fileName = `avatars/${userRecord.uid}_${Date.now()}.${extension}`;

          const bucket = storage.bucket(
            "paniscope-ticketing.firebasestorage.app",
          );
          const file = bucket.file(fileName);

          const downloadToken = crypto.randomUUID();

          await file.save(buffer, {
            metadata: {
              contentType: type,
              metadata: {
                firebaseStorageDownloadTokens: downloadToken,
              },
            },
          });

          finalPhotoURL = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(fileName)}?alt=media&token=${downloadToken}`;

          // Mettre à jour Firebase Auth avec la photo
          await admin.auth().updateUser(userRecord.uid, {
            photoURL: finalPhotoURL,
          });
        }
      } catch (err) {
        console.error("Erreur lors de l'upload de l'avatar:", err);
      }
    }

    // 2. Création du document utilisateur correspondant dans Firestore
    await db
      .collection("users")
      .doc(userRecord.uid)
      .set({
        email: email,
        firstName: firstName,
        lastName: lastName,
        company: company || "",
        displayName: userRecord.displayName,
        role: "client",
        status: "approved", // Le compte est directement approuvé puisque créé par un manager
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        photoURL: finalPhotoURL,
        photoBase64: photoBase64 || null, // Miniature base64 pour un chargement instantané
        lastConnection: null, // Initialisation de la dernière connexion
        needsPasswordReset: true,
      });

    // 2bis. Stockage sécurisé du mot de passe temporaire pour le manager
    await db.collection("temporaryPasswords").doc(userRecord.uid).set({
      password: password,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // 3. Envoi de l'email de bienvenue obligatoire
    const fromEmail = process.env.SMTP_FROM || "support@paniscope.fr";
    try {
      await smtpTransporter.sendMail({
        from: `"Support Paniscope" <${fromEmail}>`,
        to: email,
        subject: `Bienvenue sur le Support Paniscope`,
        html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #0B1B2B;">
              <div style="text-align: center; margin-bottom: 20px;">
                <img src="${APP_BASE_URL}/paniscope.png" alt="Paniscope" style="height: auto; max-width: 200px; max-height: 60px;">
              </div>
              
              <div style="background: white; padding: 30px; border-radius: 10px; box-shadow: 0 4px 6px rgba(0,0,0,0.05);">
                <div style="text-align: center; margin-bottom: 20px;">
                  <img src="${APP_BASE_URL}/pwa-192x192.png" alt="Support" style="width: 32px; height: 32px; border-radius: 6px; vertical-align: middle; margin-right: 12px;">
                  <h2 style="color: #0B1B2B; margin: 0; display: inline-block; vertical-align: middle; font-size: 22px;">Bienvenue sur le Support Paniscope !</h2>
                </div>
                <p>Bonjour <strong>${firstName} ${lastName}</strong>,</p>
                <p>Votre compte d'assistance a été créé avec succès. Vous pouvez dès à présent vous connecter pour soumettre et suivre vos tickets de support.</p>
                
                <div style="background: #e9ecef; padding: 15px; border-radius: 8px; margin: 20px 0;">
                  <h3 style="margin-top: 0; font-size: 16px; color: #495057;">Vos identifiants de connexion :</h3>
                  <p style="margin: 5px 0;"><strong>Lien d'accès :</strong> <a href="${APP_BASE_URL}/" style="color: #0d6efd;">${APP_BASE_URL}</a></p>
                  <p style="margin: 5px 0;"><strong>Identifiant :</strong> ${email}</p>
                  <div style="margin-top: 15px;">
                    <strong>Mot de passe provisoire :</strong>
                    <div style="background: #ffffff; border: 1px dashed #ced4da; padding: 12px; text-align: center; border-radius: 6px; font-family: monospace; font-size: 18px; letter-spacing: 2px; color: #0B1B2B; margin-top: 10px; margin-bottom: 10px; user-select: all; cursor: pointer;">
                      ${password}
                    </div>
                    <p style="font-size: 11px; color: #6c757d; text-align: center; margin-top: 0;">(Sélectionnez le texte ci-dessus pour le copier)</p>
                  </div>
                </div>
                
                <p style="color: #dc3545; font-weight: bold; font-size: 0.9em;">
                  ⚠️ Important : Dès votre première connexion, nous vous invitons fortement à modifier ce mot de passe provisoire en vous rendant dans la rubrique "Mon compte".
                </p>
                
                <p style="margin-top: 30px; text-align: center;">
                  <a href="${APP_BASE_URL}/" style="display: inline-block; background: #0B1B2B; color: #D9AC5F; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold;">
                    Accéder au support
                  </a>
                </p>
              </div>
              
              <p style="text-align: center; color: white; font-size: 0.85rem; margin-top: 20px;">
                Cet email a été envoyé automatiquement merci de ne pas y répondre
              </p>
            </div>
          `,
      });
      console.log(`✅ Email de bienvenue envoyé à ${email}`);
    } catch (err) {
      console.error(
        "❌ Erreur lors de l'envoi de l'email de bienvenue :",
        err.message,
      );
    }

    return {
      success: true,
      message: "Compte client créé avec succès",
      uid: userRecord.uid,
    };
  } catch (error) {
    console.error(
      "Erreur Firebase Auth lors de la création du compte :",
      error,
    );
    // Gestion des erreurs courantes Firebase Auth
    if (error.code === "auth/email-already-exists") {
      throw new functions.https.HttpsError(
        "already-exists",
        "L'adresse email est déjà utilisée par un autre compte.",
      );
    }
    if (error.code === "auth/invalid-password") {
      throw new functions.https.HttpsError(
        "invalid-argument",
        "Le mot de passe doit contenir au moins 6 caractères.",
      );
    }
    throw new functions.https.HttpsError(
      "internal",
      error.message || "Une erreur est survenue lors de la création du compte.",
    );
  }
});

/**
 * 4bis. REINITIALISATION DE MOT DE PASSE PAR UN MANAGER
 * Permet à un Manager de définir un mot de passe temporaire pour un utilisateur
 */
exports.resetUserPasswordByManager = functions.https.onCall(async (data, context) => {
  // Vérifier que l'appelant est authentifié
  if (!context.auth) {
    throw new functions.https.HttpsError(
      "unauthenticated",
      "Vous devez être connecté pour effectuer cette action.",
    );
  }

  // Vérifier que l'appelant est un manager
  const callerId = context.auth.uid;
  const callerDoc = await db.collection("users").doc(callerId).get();
  if (!callerDoc.exists || callerDoc.data().role !== "manager") {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Seuls les managers peuvent réinitialiser les mots de passe.",
    );
  }

  const { targetUserId } = data;
  if (!targetUserId) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "L'ID de l'utilisateur cible doit être fourni.",
    );
  }

  try {
    const targetUserRecord = await admin.auth().getUser(targetUserId);
    
    // Protection : Un manager standard ne peut pas réinitialiser le mot de passe du super administrateur
    const superAdminEmail = "yves@paniscope.fr";
    if (targetUserRecord.email.toLowerCase().trim() === superAdminEmail && context.auth.token.email.toLowerCase().trim() !== superAdminEmail) {
      throw new functions.https.HttpsError(
        "permission-denied",
        "Vous n'êtes pas autorisé à modifier le mot de passe du super administrateur.",
      );
    }

    // Générer un mot de passe temporaire aléatoire (10 caractères)
    const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let temporaryPassword = "";
    for (let i = 0; i < 10; i++) {
      temporaryPassword += chars.charAt(Math.floor(Math.random() * chars.length));
    }

    // Mettre à jour le mot de passe dans Firebase Auth
    await admin.auth().updateUser(targetUserId, {
      password: temporaryPassword
    });

    // Stocker le mot de passe temporaire dans Firestore
    await db.collection("temporaryPasswords").doc(targetUserId).set({
      password: temporaryPassword,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // Remettre lastConnection à null sur le profil de l'utilisateur pour qu'il soit traité comme première connexion
    await db.collection("users").doc(targetUserId).update({
      lastConnection: null,
      needsPasswordReset: true
    });

    return {
      success: true,
      temporaryPassword: temporaryPassword
    };
  } catch (error) {
    console.error("Erreur lors de la réinitialisation par le manager :", error);
    throw new functions.https.HttpsError(
      "internal",
      error.message || "Une erreur est survenue lors de la réinitialisation du mot de passe.",
    );
  }
});


/**
 * 5. NOTIFICATION EMAIL - REPONSE AU CLIENT (Outbound)
 * Se déclenche quand un manager/dev répond à un ticket,
 * envoie un mail au client avec l'ID du ticket dans le sujet.
 */
exports.notifyClientOnNewMessage = functions.firestore
  .document("tickets/{ticketId}")
  .onUpdate(async (change, context) => {
    const ticketId = context.params.ticketId;
    const beforeData = change.before.data();
    const afterData = change.after.data();

    const beforeConv = beforeData.conversation || [];
    const afterConv = afterData.conversation || [];

    // CAS 1 : NOUVEAU MESSAGE (Le manager a répondu)
    if (afterConv.length > beforeConv.length) {
      const newMessage = afterConv[afterConv.length - 1];
      const newMessages = afterConv.slice(beforeConv.length);

      const hasClientValidation = newMessages.some(m =>
        m.isValidation === true ||
        (m.author === "Client" && /(?:validation client|valid[ée] les (?:travaux|prestations))/i.test(m.text || ""))
      ) || (afterData.clientValidated === true && beforeData.clientValidated !== true);

      const isClosedStatus = afterData.status === "Ticket Clôturé" || afterData.status === "Clôturé" || afterData.status === "CLOSED";
      const isStatusClosure = isClosedStatus &&
        (beforeData.status !== "Ticket Clôturé" && beforeData.status !== "Clôturé" && beforeData.status !== "CLOSED");

      const hasClosureMessage = newMessages.some(m =>
        m.isClosure === true ||
        /(?:cl[ôo]tur[ée]|cl[ôo]ture)/i.test(m.text || "")
      );

      const isClosureEvent = isClosedStatus || isStatusClosure || hasClosureMessage || afterData.autoClosed === true || afterData.clientValidated === true;

      // --- NOUVELLE LOGIQUE : NOTIFICATION AUX DÉVELOPPEURS ASSIGNÉS ---
      const assignedTo = afterData.assignedTo && Array.isArray(afterData.assignedTo) ? afterData.assignedTo : [];
      if (assignedTo.length > 0) {
        try {
          const fromEmail = process.env.SMTP_FROM || "support@paniscope.fr";
          const ticketSubject = afterData.subject || "Sans objet";
          const messageText = newMessage.text || "";
          const ticketUrl = `${APP_BASE_URL}/dev/ticket/${ticketId}`;
          const authorName = newMessage.displayName || newMessage.author || "Un utilisateur";

          // On récupère les membres de l'équipe assignés (développeurs, managers, admins)
          const devsQuery = await db.collection("users").where("role", "in", ["developer", "manager", "admin"]).get();
          const devsToNotify = [];

          devsQuery.forEach(doc => {
            const devData = doc.data();
            const devName = devData.displayName || devData.firstName || devData.email;
            
            // Si le membre est assigné ET qu'il n'est pas l'auteur du message, on l'ajoute
            if (assignedTo.includes(devName) && devData.email) {
              const authorMatchesDev = (newMessage.uid && newMessage.uid === doc.id) || (authorName === devName);
              if (!authorMatchesDev) {
                // Règle 1 : Clôture (automatique 48h, manager ou client) - si notifyOnClose est désactivé, aucun mail
                if (isClosureEvent && devData.emailNotifications && devData.emailNotifications.notifyOnClose === false) {
                  console.log(`[PREFERENCES] Notification de clôture désactivée par ${devName} (${devData.email})`);
                  return;
                }
                if (devData.emailNotifications && devData.emailNotifications.notifyOnAssignedMessage === false) {
                  console.log(`[PREFERENCES] Notification de message sur ticket assigné désactivée par ${devName}`);
                  return;
                }
                if (hasClientValidation && devData.emailNotifications && devData.emailNotifications.notifyOnClientValidation === false) {
                  console.log(`[PREFERENCES] Notification de validation client désactivée par ${devName}`);
                  return;
                }
                devsToNotify.push({ email: devData.email, name: devName });
              }
            }
          });

          if (devsToNotify.length > 0) {
            console.log(`Notification des développeurs assignés au ticket ${ticketId} pour le nouveau message de ${authorName}...`);
            const hasAttachments = newMessage.attachmentUrls && newMessage.attachmentUrls.length > 0;
            const attachmentNote = hasAttachments ? `<br><p>📎 <em>Ce message contient des pièces jointes (visibles depuis l'application).</em></p>` : "";

            for (const dev of devsToNotify) {
              const emailHtml = `
                <div style="font-family: Arial, sans-serif; color: #333;">
                  <div style="background-color: #0B1B2B; color: #D9AC5F; padding: 10px; border-radius: 5px 5px 0 0;">
                    <h2 style="margin: 0;">Nouveau message sur un ticket assigné</h2>
                  </div>
                  <div style="background: #ffffff; padding: 20px; border: 1px solid #ddd; border-top: none;">
                    <p>Bonjour <strong>${dev.name}</strong>,</p>
                    <p><strong>${authorName}</strong> a posté un nouveau message sur le ticket <strong>#${ticketId}</strong> qui vous est assigné.</p>
                    <br>
                    <p><strong>Sujet :</strong> ${ticketSubject}</p>
                    <br>
                    <p><strong>Message :</strong></p>
                    <div style="background-color: #f9f9f9; padding: 15px; border-left: 4px solid #D9AC5F; white-space: pre-wrap;">${messageText}</div>
                    ${attachmentNote}
                    <br>
                    <p><a href="${ticketUrl}" style="background-color: #0B1B2B; color: white; padding: 10px 15px; text-decoration: none; border-radius: 4px;">Voir dans l'application</a></p>
                  </div>
                </div>
              `;

              await smtpTransporter.sendMail({
                from: `"Support Paniscope" <${fromEmail}>`,
                to: dev.email,
                subject: `Re: [Ticket #${ticketId}] ${ticketSubject}`,
                inReplyTo: `<ticket-${ticketId}@paniscope.fr>`,
                references: [`<ticket-${ticketId}@paniscope.fr>`],
                html: emailHtml,
              });
            }
            console.log(`✅ Emails de notification envoyés aux développeurs assignés pour le ticket ${ticketId}`);
          }
        } catch (error) {
          console.error(`❌ Erreur lors de la notification des développeurs assignés (Ticket ${ticketId}):`, error);
        }
      }
      // --- FIN DE LA NOUVELLE LOGIQUE ---

      // Si l'auteur n'est PAS le client (et pas le système), on notifie le client
      if (newMessage.author !== "Client" && newMessage.author !== "Système") {
        console.log(
          `Nouveau message de ${newMessage.author} sur le ticket ${ticketId}. Préparation de l'email client...`,
        );

        try {
          // 1. Récupérer l'email du client (priorité à l'auteur original du ticket)
          let clientEmail = afterData.clientEmail || null;

          if (!clientEmail && afterData.clientUid) {
            const userDoc = await db
              .collection("users")
              .doc(afterData.clientUid)
              .get();
            if (userDoc.exists) {
              clientEmail = userDoc.data().email;
            }
          }

          if (!clientEmail) {
            console.warn(
              `Impossible de trouver l'email du client pour le ticket ${ticketId}`,
            );
            return;
          }

          if (afterData.clientUid) {
            const userDoc = await db
              .collection("users")
              .doc(afterData.clientUid)
              .get();
            if (userDoc.exists) {
              const clientData = userDoc.data();
              if (clientData.emailNotifications && clientData.emailNotifications.notifyOnResponse === false) {
                console.log(`[PREFERENCES] Notification de réponse désactivée par le client (${clientEmail})`);
                return;
              }
            }
          }

          const fromEmail = process.env.SMTP_FROM || "support@paniscope.fr";
          const ticketSubject = afterData.subject || "Sans objet";

          // Nettoyer le HTML ou formatage texte
          const messageText = newMessage.text || "";

          // Extraction de la demande initiale pour rappel de contexte
          let initialMessageHtml = "";
          let initialMessageRawText = "";
          if (afterConv.length > 1 && afterConv[0]) {
            const firstMsg = afterConv[0];
            const firstMsgText = (firstMsg.text && firstMsg.text.trim() !== "")
              ? firstMsg.text.trim()
              : (firstMsg.attachmentUrls && firstMsg.attachmentUrls.length > 0
                ? "Demande initiale envoyée avec pièces jointes uniquement."
                : "");

            if (firstMsgText) {
              initialMessageHtml = `
              <div style="margin-top: 25px; padding: 15px; background-color: #f8f9fa; border: 1px solid #e2e8f0; border-left: 4px solid #64748b; border-radius: 4px;">
                <p style="margin: 0 0 8px 0; font-size: 13px; font-weight: bold; color: #1e293b;">
                  📝 Rappel de votre demande initiale :
                </p>
                <div style="color: #334155; font-size: 13px; white-space: pre-wrap; line-height: 1.5;">${firstMsgText}</div>
              </div>`;

              initialMessageRawText = `\n\n---\nRappel de votre demande initiale :\n${firstMsgText}\n---`;
            }
          }

          // Encart préventif si le ticket est passé en attente de retour client
          const isPendingClient = afterData.status === "En attente" || afterData.status === "pending" || afterData.status === "PENDING";
          let pendingReminderHtml = "";
          let pendingReminderRawText = "";
          if (isPendingClient) {
            pendingReminderHtml = `
              <div style="margin: 20px 0; padding: 12px 15px; background-color: #fff9db; border: 1px solid #ffe066; border-left: 4px solid #f59f00; border-radius: 4px; color: #664d03; font-size: 13px; line-height: 1.5;">
                <strong>💡 À noter :</strong> Afin d'assurer un suivi optimal, sans retour ou question de votre part sous <strong>48 heures</strong>, nous considérerons que notre réponse a résolu votre demande et ce ticket sera automatiquement clôturé.
              </div>`;
            pendingReminderRawText = `\n\n💡 À noter : Sans retour ou question de votre part sous 48 heures, nous considérerons que notre réponse a résolu votre demande et ce ticket sera automatiquement clôturé.`;
          }

          const emailHtml = `
            <div style="font-family: Arial, sans-serif; color: #333; line-height: 1.5;">
              <div style="color: #999; font-size: 12px; margin-bottom: 20px;">
                --- Répondez au-dessus de cette ligne ---
              </div>
              
              <p>Bonjour,</p>
              <p><strong>${newMessage.displayName || newMessage.author}</strong> a répondu à votre ticket :</p>
              
              <div style="background-color: #f9f9f9; border-left: 4px solid #0d6efd; padding: 15px; margin: 20px 0; white-space: pre-wrap; color: #212529;">
${messageText}
              </div>
              ${pendingReminderHtml}
              
              ${
                newMessage.attachmentUrls &&
                newMessage.attachmentUrls.length > 0
                  ? `<p><em>📎 Ce message contient des pièces jointes. <a href="${APP_BASE_URL}/ticket/${ticketId}">Connectez-vous à l'application</a> pour les consulter.</em></p>`
                  : ""
              }
              ${initialMessageHtml}
              
              <p style="margin-top: 25px;">Vous pouvez répondre directement à cet e-mail pour ajouter un commentaire à votre ticket, ou vous connecter sur votre espace client : <br>
              <a href="${APP_BASE_URL}/ticket/${ticketId}" style="display:inline-block; margin-top:10px; padding:10px 15px; background-color:#0d6efd; color:#ffffff; text-decoration:none; border-radius:5px;">Voir mon ticket en ligne</a></p>
              
              <hr style="border: none; border-top: 1px solid #eee; margin-top: 30px;" />
              <p style="font-size: 11px; color: #aaa;">Cet e-mail est lié au ticket #${ticketId}. Ne modifiez pas le sujet de cet e-mail lors de votre réponse.</p>
            </div>
          `;

          const mailOptions = {
            from: `"Support Paniscope" <${fromEmail}>`,
            to: clientEmail,
            subject: `Re: [Ticket #${ticketId}] ${ticketSubject}`,
            html: emailHtml,
            text: `--- Répondez au-dessus de cette ligne ---\n\nBonjour,\n\n${newMessage.displayName || newMessage.author} a répondu à votre ticket :\n\n${messageText}${pendingReminderRawText}${initialMessageRawText}\n\nVous pouvez répondre directement à cet e-mail pour mettre à jour votre ticket.\n\nSuivre votre ticket en ligne : ${APP_BASE_URL}/ticket/${ticketId}`,
          };

          if (afterData.ccEmails && afterData.ccEmails.length > 0) {
            // Nettoyage : retirer l'adresse TO et l'adresse FROM de la liste des CC pour éviter les doublons et les boucles
            const cleanCc = afterData.ccEmails.filter(
              (email) => email !== clientEmail && email !== fromEmail,
            );
            if (cleanCc.length > 0) {
              mailOptions.cc = cleanCc.join(",");
            }
          }

          await smtpTransporter.sendMail(mailOptions);

          console.log(
            `✅ Email de réponse envoyé avec succès au client ${clientEmail} ${afterData.ccEmails && afterData.ccEmails.length > 0 ? `et CC (${afterData.ccEmails.join(", ")}) ` : ""}(Ticket ${ticketId})`,
          );
        } catch (error) {
          console.error(
            `❌ Erreur lors de l'envoi de l'email de réponse (Ticket ${ticketId}):`,
            error,
          );
        }
      } else if (newMessage.author === "Client" || hasClientValidation) {
        console.log(`Nouveau message du client sur le ticket ${ticketId}. Préparation de l'email managers...`);
        
        try {
          const adminEmail = process.env.ADMIN_NOTIFICATION_EMAIL || "support@paniscope.fr";
          const fromEmail = process.env.SMTP_FROM || "support@paniscope.fr";

          // Dédoublonnage : si le manager a déjà été notifié en tant que dev assigné pour ce message
          const notifiedDevEmails = (typeof devsToNotify !== "undefined" && Array.isArray(devsToNotify)) ? devsToNotify.map(d => d.email.toLowerCase()) : [];
          if (notifiedDevEmails.includes(adminEmail.toLowerCase())) {
            console.log(`[ANTI-DOUBLON] Manager ${adminEmail} déjà notifié en tant que dev assigné. Email manager ignoré.`);
          } else {
            let shouldSendManagerEmail = true;
            try {
              const adminUserQuery = await db.collection("users").where("email", "==", adminEmail.toLowerCase().trim()).get();
              if (!adminUserQuery.empty) {
                const adminUserData = adminUserQuery.docs[0].data();
                if (adminUserData.emailNotifications && adminUserData.emailNotifications.notifyOnClientMessage === false) {
                  shouldSendManagerEmail = false;
                  console.log(`[PREFERENCES] Notification de message client désactivée par le manager (${adminEmail})`);
                }
                if (hasClientValidation && adminUserData.emailNotifications && adminUserData.emailNotifications.notifyOnClientValidation === false) {
                  shouldSendManagerEmail = false;
                  console.log(`[PREFERENCES] Notification de validation client désactivée par le manager (${adminEmail})`);
                }
                if (isClosureEvent && adminUserData.emailNotifications && adminUserData.emailNotifications.notifyOnClose === false) {
                  shouldSendManagerEmail = false;
                  console.log(`[PREFERENCES] Notification de clôture désactivée par le manager (${adminEmail})`);
                }
              }
            } catch (prefErr) {
              console.warn("Erreur lors de la vérification des préférences email manager:", prefErr.message);
            }

            if (shouldSendManagerEmail) {
              let clientName = afterData.clientName || afterData.client || afterData.clientEmail || "Client";
              const ticketSubject = afterData.subject || "Sans objet";
              const messageText = newMessage.text || "";
              const ticketUrl = `${APP_BASE_URL}/manager/ticket/${ticketId}`;
              
              const hasAttachments = newMessage.attachmentUrls && newMessage.attachmentUrls.length > 0;
              const attachmentNote = hasAttachments ? `<br><p>📎 <em>Ce message contient des pièces jointes (visibles depuis l'application).</em></p>` : "";

              const emailHtml = `
                <div style="font-family: Arial, sans-serif; color: #333;">
                  <div style="background-color: #0B1B2B; color: #D9AC5F; padding: 10px; border-radius: 5px 5px 0 0;">
                    <h2 style="margin: 0;">Nouveau message du client</h2>
                  </div>
                  <div style="background: #ffffff; padding: 20px; border: 1px solid #ddd; border-top: none;">
                    <p>Bonjour,</p>
                    <p><strong>${clientName}</strong> a répondu au ticket <strong>#${ticketId}</strong>.</p>
                    <br>
                    <p><strong>Sujet :</strong> ${ticketSubject}</p>
                    <p><strong>Priorité :</strong> ${afterData.priority || "Normale"}</p>
                    <br>
                    <p><strong>Nouveau message :</strong></p>
                    <div style="background-color: #f9f9f9; padding: 15px; border-left: 4px solid #D9AC5F; white-space: pre-wrap;">${messageText}</div>
                    ${attachmentNote}
                    <br>
                    <p><a href="${ticketUrl}" style="background-color: #0B1B2B; color: white; padding: 10px 15px; text-decoration: none; border-radius: 4px;">Répondre depuis l'application</a></p>
                    <p style="font-size: 13px; color: #555; margin-top: 15px;">Vous pouvez également répondre directement à cet email pour converser avec le client. La réponse sera automatiquement ajoutée dans l'application et transmise au client !</p>
                  </div>
                </div>
              `;

              await smtpTransporter.sendMail({
                from: `"Support Paniscope" <${fromEmail}>`,
                to: adminEmail,
                subject: `Re: [Ticket #${ticketId}] ${ticketSubject}`,
                inReplyTo: `<ticket-${ticketId}@paniscope.fr>`,
                references: [`<ticket-${ticketId}@paniscope.fr>`],
                html: emailHtml,
              });

              console.log(`✅ Email de notification envoyé aux managers (${adminEmail}) pour le ticket ${ticketId}`);
            }
          }
        } catch (error) {
          console.error(`❌ Erreur lors de l'envoi de l'email aux managers (Ticket ${ticketId}):`, error);
        }
      }
    }

    // CAS 2 : STATUT MODIFIÉ VERS "CLÔTURÉ"
    if (
      beforeData.status !== "Ticket Clôturé" &&
      beforeData.status !== "Clôturé" &&
      beforeData.status !== "CLOSED" &&
      (afterData.status === "Ticket Clôturé" ||
        afterData.status === "Clôturé" ||
        afterData.status === "CLOSED")
    ) {
      console.log(
        `Ticket ${ticketId} clôturé. Préparation de l'email de clôture au client...`,
      );
      try {
        // 1. Récupérer l'email du client
        let clientEmail = afterData.clientEmail || null;
        if (!clientEmail && afterData.clientUid) {
          const userDoc = await db
            .collection("users")
            .doc(afterData.clientUid)
            .get();
          if (userDoc.exists) {
            clientEmail = userDoc.data().email;
          }
        }

        let shouldSendClientEmail = !!clientEmail;

        if (afterData.clientUid) {
          const userDoc = await db
            .collection("users")
            .doc(afterData.clientUid)
            .get();
          if (userDoc.exists) {
            const clientData = userDoc.data();
            if (clientData.emailNotifications && clientData.emailNotifications.notifyOnClose === false) {
              console.log(`[PREFERENCES] Notification de clôture de ticket désactivée par clientUid (${afterData.clientUid})`);
              shouldSendClientEmail = false;
            }
          }
        }

        if (shouldSendClientEmail && clientEmail) {
          try {
            const userQuery = await db.collection("users").where("email", "==", clientEmail.toLowerCase().trim()).limit(1).get();
            if (!userQuery.empty) {
              const clientData = userQuery.docs[0].data();
              if (clientData.emailNotifications && clientData.emailNotifications.notifyOnClose === false) {
                console.log(`[PREFERENCES] Notification de clôture de ticket désactivée par email (${clientEmail})`);
                shouldSendClientEmail = false;
              }
            }
          } catch (e) {
            console.warn("Erreur vérif email client closure:", e.message);
          }
        }

        const fromEmail = process.env.SMTP_FROM || "support@paniscope.fr";
        const ticketSubject = afterData.subject || "Sans objet";

        // Extraction de la demande initiale pour rappel de contexte
        const conv = afterData.conversation || [];
        let initialMessageHtml = "";
        let initialMessageRawText = "";
        if (conv.length > 0 && conv[0]) {
          const firstMsg = conv[0];
          const firstMsgText = (firstMsg.text && firstMsg.text.trim() !== "")
            ? firstMsg.text.trim()
            : (firstMsg.attachmentUrls && firstMsg.attachmentUrls.length > 0
              ? "Demande initiale envoyée avec pièces jointes uniquement."
              : "");

          if (firstMsgText) {
            initialMessageHtml = `
            <div style="margin-top: 25px; padding: 15px; background-color: #f8f9fa; border: 1px solid #e2e8f0; border-left: 4px solid #64748b; border-radius: 4px;">
              <p style="margin: 0 0 8px 0; font-size: 13px; font-weight: bold; color: #1e293b;">
                📝 Rappel de votre demande initiale :
              </p>
              <div style="color: #334155; font-size: 13px; white-space: pre-wrap; line-height: 1.5;">${firstMsgText}</div>
            </div>`;

            initialMessageRawText = `\n\n---\nRappel de votre demande initiale :\n${firstMsgText}\n---`;
          }
        }

        const isAutoClosed = afterData.autoClosed === true;
        const isClientValidated = afterData.clientValidated === true;
        const closureBannerHtml = isClientValidated
          ? `<div style="background-color: #f0fff4; border-left: 4px solid #28a745; padding: 15px; margin: 20px 0;">
                <p style="margin: 0; color: #155724; font-weight: 500;">✅ Vous avez validé les prestations. Tout étant conforme, votre ticket a été clôturé.</p>
              </div>`
          : isAutoClosed
          ? `<div style="background-color: #f0fff4; border-left: 4px solid #28a745; padding: 15px; margin: 20px 0;">
                <p style="margin: 0; color: #155724; font-weight: 500;">✅ En l'absence de retour de votre part sous 48h suite à notre dernière réponse, votre demande a été considérée comme résolue et votre ticket est maintenant clôturé.</p>
              </div>`
          : `<div style="background-color: #f0fff4; border-left: 4px solid #28a745; padding: 15px; margin: 20px 0;">
                <p style="margin: 0; color: #155724; font-weight: 500;">✅ Votre demande a été traitée et le ticket est maintenant clos.</p>
              </div>`;

        const closureTextBanner = isClientValidated
          ? `✅ Vous avez validé les prestations. Tout étant conforme, votre ticket a été clôturé.`
          : isAutoClosed
          ? `✅ En l'absence de retour de votre part sous 48h suite à notre dernière réponse, votre demande a été considérée comme résolue et votre ticket est maintenant clôturé.`
          : `✅ Votre demande a été traitée et le ticket est maintenant clos.`;

        const emailHtml = `
            <div style="font-family: Arial, sans-serif; color: #333; line-height: 1.5;">
              <p>Bonjour,</p>
              <p>Le statut de votre ticket <strong>#${ticketId}</strong> (<em>${ticketSubject}</em>) vient de passer à <strong>Clôturé</strong>.</p>
              
              ${closureBannerHtml}
              
              ${initialMessageHtml}
              
              <p style="margin-top: 25px;">Vous pouvez consulter le récapitulatif complet de ce ticket en vous connectant sur votre espace client : <br>
              <a href="${APP_BASE_URL}/ticket/${ticketId}" style="display:inline-block; margin-top:10px; padding:10px 15px; background-color:#0d6efd; color:#ffffff; text-decoration:none; border-radius:5px;">Voir mon ticket en ligne</a></p>

              <p style="margin-top: 20px; font-size: 13px; color: #555;">Si vous avez une nouvelle demande ou si le problème persiste, nous vous invitons à ouvrir un nouveau ticket depuis votre espace client ou à <a href="mailto:${fromEmail}">nous envoyer un nouvel e-mail</a>.</p>
              
              <hr style="border: none; border-top: 1px solid #eee; margin-top: 30px;" />
              <p style="font-size: 11px; color: #aaa;">Cet e-mail est lié au ticket #${ticketId}.</p>
            </div>
          `;

        const cleanCc = [];
        if (afterData.ccEmails && afterData.ccEmails.length > 0) {
          for (const ccEmail of afterData.ccEmails) {
            if (ccEmail === fromEmail) continue;
            if (shouldSendClientEmail && ccEmail === clientEmail) continue;
            try {
              const uQuery = await db.collection("users").where("email", "==", ccEmail.toLowerCase().trim()).get();
              if (!uQuery.empty) {
                const uData = uQuery.docs[0].data();
                if (uData.emailNotifications && uData.emailNotifications.notifyOnClose === false) {
                  console.log(`[PREFERENCES] Notification de clôture désactivée par CC (${ccEmail})`);
                  continue;
                }
              }
            } catch (prefErr) {
              console.warn("Erreur vérif préférences CC:", prefErr.message);
            }
            cleanCc.push(ccEmail);
          }
        }

        if (!shouldSendClientEmail && cleanCc.length === 0) {
          console.log(`[PREFERENCES] Clôture ticket ${ticketId} : aucun destinataire restant (toutes notifications de clôture désactivées).`);
          return;
        }

        const primaryTo = shouldSendClientEmail ? clientEmail : cleanCc[0];
        const remainingCc = shouldSendClientEmail ? cleanCc : cleanCc.slice(1);

        const closeMailOptions = {
          from: `"Support Paniscope" <${fromEmail}>`,
          to: primaryTo,
          subject: `Re: [Ticket #${ticketId}] ${ticketSubject}`,
          html: emailHtml,
          text: `Bonjour,\n\nLe statut de votre ticket #${ticketId} (${ticketSubject}) vient de passer à Clôturé.\n\n${closureTextBanner}${initialMessageRawText}\n\nVous pouvez consulter votre ticket en ligne : ${APP_BASE_URL}/ticket/${ticketId}\n\nSi vous avez une nouvelle demande, veuillez ouvrir un nouveau ticket.\n\nL'équipe Support Paniscope.`,
        };

        if (remainingCc.length > 0) {
          closeMailOptions.cc = remainingCc.join(",");
        }

        await smtpTransporter.sendMail(closeMailOptions);

        console.log(
          `✅ Email de clôture envoyé avec succès à ${primaryTo} ${remainingCc.length > 0 ? `et CC (${remainingCc.join(", ")}) ` : ""}(Ticket ${ticketId})`,
        );
      } catch (error) {
        console.error(
          `❌ Erreur lors de l'envoi de l'email de clôture (Ticket ${ticketId}):`,
          error,
        );
      }
    }
  });

/**
 * 6. NOTIFICATION EMAIL - MENTION DANS NOTE INTERNE (Outbound)
 * Se déclenche quand une note interne est ajoutée
 * et notifie les membres de l'équipe taggués avec @[Nom].
 */
exports.notifyTeamOnInternalMention = functions.firestore
  .document("tickets/{ticketId}/private/{docId}")
  .onWrite(async (change, context) => {
    const ticketId = context.params.ticketId;
    // Création (nouveau ticket interne, migration) ou suppression : pas de notification
    if (!change.before.exists || !change.after.exists) return null;

    const beforeNotes = change.before.data().internalNotes || [];
    const afterNotes = change.after.data().internalNotes || [];

    // Identifie une note par auteur + date, pour ignorer les notes déjà présentes (migration, édition)
    const noteKey = (n) => `${n.uid || n.author}|${n.timestamp && n.timestamp.toMillis ? n.timestamp.toMillis() : n.timestamp}`;
    const beforeKeys = new Set(beforeNotes.map(noteKey));

    // Si une nouvelle note interne a été ajoutée
    if (afterNotes.length > beforeNotes.length && !beforeKeys.has(noteKey(afterNotes[afterNotes.length - 1]))) {
      const newNote = afterNotes[afterNotes.length - 1];
      const messageText = newNote.text || "";

      // Extraction de toutes les mentions de type @[Nom](ID) ou @[Nom]
      const mentionRegex = /@\[([^\]]+)\](?:\(([^)]+)\))?/g;
      const mentions = [];
      let match;
      while ((match = mentionRegex.exec(messageText)) !== null) {
        mentions.push({
          name: match[1].trim(), // match[1] contient le nom sans les crochets et le @
          uid: match[2] ? match[2].trim() : null
        });
      }

      if (mentions.length > 0) {
        console.log(`Mentions trouvées dans la note du ticket ${ticketId} :`, mentions.map(m => m.name).join(", "));
        
        try {
            // Récupérer les membres de l'équipe
            const usersSnapshot = await db.collection("users").where("role", "in", ["manager", "admin", "developer"]).get();
            const teamMembers = usersSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));

            const emailsToSend = [];
            
            for (const mention of mentions) {
              const queryLower = mention.name.toLowerCase();
              
                // Trouver le(s) membre(s) correspondant
                const matchedUsers = teamMembers.filter(user => {
                   if (mention.uid && !mention.uid.startsWith("assigned-")) {
                     return user.id === mention.uid;
                   }
                   // Fallback si pas d'UID ou si c'est un faux UID (assigned-Nom)
                   const generatedName = (user.displayName || user.firstName || (user.email ? user.email.split("@")[0] : "Utilisateur")).toLowerCase();
                   const nameMatches = generatedName === queryLower || generatedName.startsWith(queryLower) || generatedName.includes(queryLower);
                   
                   if (mention.uid && mention.uid.startsWith("assigned-")) {
                       // Si la mention provient de la liste des assignés, on s'assure de cibler le compte développeur
                       return nameMatches && user.role === "developer";
                   }
                   return nameMatches;
                });
              
              matchedUsers.forEach(user => {
                 if (user.email && !emailsToSend.some(e => e.email === user.email)) {
                    if (user.emailNotifications && user.emailNotifications.notifyOnMention === false) {
                      console.log(`[PREFERENCES] Notification de mention désactivée par ${user.displayName || user.email}`);
                      return;
                    }
                    emailsToSend.push({
                       email: user.email,
                       role: user.role,
                       name: user.displayName || user.firstName || "Membre de l'équipe"
                    });
                 }
              });
            }

              if (emailsToSend.length > 0) {
              const fromEmail = process.env.SMTP_FROM || "support@paniscope.fr";
              const ticketSnap = await db.collection("tickets").doc(ticketId).get();
              const ticketSubject = (ticketSnap.exists && ticketSnap.data().subject) || "Sans objet";
              
              // Clean up the text so that @[Name](UID) becomes @Name in the email body
              const cleanMessageText = messageText.replace(/@\[([^\]]+)\](?:\(([^)]+)\))?/g, "@$1");

              for (const targetUser of emailsToSend) {
                // Construction du lien selon le rôle
                let routePrefix = "manager";
                if (targetUser.role === "developer") routePrefix = "dev";
                
                const ticketUrl = `${APP_BASE_URL}/${routePrefix}/ticket/${ticketId}?tab=internal`;
                const emailHtml = `
                  <div style="font-family: Arial, sans-serif; color: #333; line-height: 1.5;">
                    <p>Bonjour ${targetUser.name},</p>
                    <p><strong>${newNote.displayName || newNote.author}</strong> vous a mentionné dans une note interne sur le ticket <strong>#${ticketId}</strong> (<em>${ticketSubject}</em>) :</p>
                    
                    <div style="background-color: #f9f9f9; border-left: 4px solid #6c757d; padding: 15px; margin: 20px 0; white-space: pre-wrap;">${cleanMessageText}</div>
                    
                    <p>Pour consulter ou répondre à cette note, veuillez cliquer sur le lien suivant : <br>
                    <a href="${ticketUrl}" style="display:inline-block; margin-top:10px; padding:10px 15px; background-color:#6c757d; color:#fff; text-decoration:none; border-radius:5px;">Accéder au ticket</a></p>
                    
                    <hr style="border: none; border-top: 1px solid #eee; margin-top: 30px;" />
                    <p style="font-size: 11px; color: #aaa;">Veuillez répondre directement via l'application. Ne répondez pas à cet e-mail.</p>
                  </div>
                `;

                const mailOptions = {
                  from: `"Support Paniscope" <${fromEmail}>`,
                  to: targetUser.email,
                  subject: `Re: [Ticket #${ticketId}] ${ticketSubject}`,
                  html: emailHtml,
                  text: `Bonjour ${targetUser.name},\n\n${newNote.displayName || newNote.author} vous a mentionné dans une note interne sur le ticket #${ticketId} (${ticketSubject}).\n\nMessage :\n${messageText}\n\nLien : ${ticketUrl}`
                };
                
                await smtpTransporter.sendMail(mailOptions);
                console.log(`✅ Email de notification de mention envoyé à ${targetUser.email} (Ticket ${ticketId})`);
              }
            } else {
              console.log(`⚠️ Aucune adresse e-mail trouvée pour les mentions dans le ticket ${ticketId}`);
            }
        } catch(error) {
            console.error(`❌ Erreur lors de la notification des mentions internes (Ticket ${ticketId}):`, error);
        }
      }
    }
  });

/**
 * 7. AUTO-CLÔTURE DES TICKETS EN ATTENTE DE RETOUR CLIENT DEPUIS PLUS DE 48H
 * Tourne toutes les heures
 */
exports.autoClosePendingTickets = functions.pubsub
  .schedule("every 1 hours")
  .timeZone("Europe/Paris")
  .onRun(async (context) => {
    console.log("Exécution du cron de clôture automatique des tickets en attente...");
    const now = Date.now();
    const FORTY_EIGHT_HOURS_MS = 48 * 60 * 60 * 1000;

    try {
      // Recherche de tous les tickets actuellement en attente
      const snapshot = await db
        .collection("tickets")
        .where("status", "in", ["En attente", "pending", "PENDING"])
        .get();

      if (snapshot.empty) {
        console.log("Aucun ticket en attente trouvé.");
        return null;
      }

      for (const docSnap of snapshot.docs) {
        const ticketData = docSnap.data();
        const ticketId = docSnap.id;

        // Déterminer la date de passage en attente
        let pendingTime = null;
        if (ticketData.pendingSince) {
          pendingTime = ticketData.pendingSince.toMillis
            ? ticketData.pendingSince.toMillis()
            : new Date(ticketData.pendingSince).getTime();
        } else if (ticketData.lastUpdate) {
          // Fallback pour anciens tickets sans pendingSince
          pendingTime = ticketData.lastUpdate.toMillis
            ? ticketData.lastUpdate.toMillis()
            : new Date(ticketData.lastUpdate).getTime();
        }

        if (!pendingTime) continue;

        // Si plus de 48 heures se sont écoulées sans réponse client
        if (now - pendingTime >= FORTY_EIGHT_HOURS_MS) {
          console.log(`Auto-clôture du ticket #${ticketId} (en attente depuis > 48h)`);

          const autoCloseMessage = {
            text: "🔒 Clôture automatique : sans retour de votre part sous 48h suite à notre dernière réponse, nous considérons votre demande comme résolue. N'hésitez pas à ouvrir un nouveau ticket si besoin.",
            author: "Système",
            displayName: "Système",
            timestamp: new Date(),
          };

          const ticketRef = db.collection("tickets").doc(ticketId);
          await ticketRef.update({
            status: "Ticket Clôturé",
            archived: true,
            autoClosed: true,
            pendingSince: null,
            closedAt: admin.firestore.FieldValue.serverTimestamp(),
            lastUpdate: admin.firestore.FieldValue.serverTimestamp(),
            conversation: admin.firestore.FieldValue.arrayUnion(autoCloseMessage),
          });
          console.log(`✅ Ticket #${ticketId} clôturé automatiquement.`);
        }
      }

      return null;
    } catch (error) {
      console.error("Erreur lors de l'exécution de autoClosePendingTickets:", error);
      return null;
    }
  });

/**
 * 10. WEBHOOK SÉCURISÉ D'ESCALADE DEPUIS L'ASSISTANT PANI (site-souche)
 * Crée un ticket numéroté dans Support Manager lorsque le personnel ou l'admin
 * d'une boulangerie valide la proposition d'escalade depuis Pani.
 */
exports.createTicketFromPani = functions.https.onRequest(async (req, res) => {
  if (req.method !== "POST") {
    return res.status(405).json({ status: "error", message: "Méthode non autorisée." });
  }

  const expectedSecret = String(process.env.PANI_TICKETING_SECRET || "").trim();
  if (!expectedSecret) {
    console.error("[createTicketFromPani] PANI_TICKETING_SECRET non configuré.");
    return res.status(500).json({ status: "error", message: "Configuration webhook incomplète." });
  }

  const providedSecret = String(req.get("x-pani-secret") || "").trim();
  const expectedHash = crypto.createHash("sha256").update(expectedSecret).digest();
  const providedHash = crypto.createHash("sha256").update(providedSecret).digest();

  if (!providedSecret || !crypto.timingSafeEqual(expectedHash, providedHash)) {
    return res.status(401).json({ status: "error", message: "Non autorisé." });
  }

  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const subject = String(body.subject || "").trim().slice(0, 200);
    const description = String(body.description || "").trim().slice(0, 6000);

    if (subject.length < 3 || description.length < 5) {
      return res.status(400).json({
        status: "error",
        message: "Le sujet et la description du ticket sont obligatoires.",
      });
    }

    const priorityMap = {
      basse: "Faible",
      faible: "Faible",
      normale: "Normale",
      haute: "Haute",
      urgente: "Critique",
      critique: "Critique",
    };
    const rawPriority = String(body.priority || "normale").trim().toLowerCase();
    const mappedPriority = priorityMap[rawPriority] || "Normale";

    const allowedCategories = new Set(["bug", "question", "evolution", "autre"]);
    const rawCategory = String(body.category || "question").trim().toLowerCase();
    const category = allowedCategories.has(rawCategory) ? rawCategory : "question";
    const categoryToTypeMap = {
      bug: "incident",
      incident: "incident",
      evolution: "evolution",
      question: "question",
      autre: "question",
    };
    const ticketType = categoryToTypeMap[rawCategory] || "question";

    const senderEmailLower = String(body.senderEmail || "").trim().toLowerCase().slice(0, 200);
    const senderName = String(body.senderName || senderEmailLower || "Équipe Boulangerie")
      .trim()
      .slice(0, 150);
    const senderRole = String(body.senderRole || "").trim().slice(0, 80);
    const bakeryName = String(body.bakeryName || "Paniscope").trim().slice(0, 150);
    const normalizedBakeryDomain = body.bakeryDomain
      ? String(body.bakeryDomain).trim().toLowerCase().slice(0, 200)
      : null;
    const routeActive = body.routeActive ? String(body.routeActive).trim().slice(0, 255) : null;
    const conversationExcerpt = body.conversationExcerpt
      ? String(body.conversationExcerpt).trim().slice(0, 3000)
      : "";

    let userId = null;
    let userData = null;

    if (senderEmailLower) {
      const userSnap = await db
        .collection("users")
        .where("email", "==", senderEmailLower)
        .limit(1)
        .get();
      if (!userSnap.empty) {
        const docSnap = userSnap.docs[0];
        userId = docSnap.id;
        userData = docSnap.data();
      }
    }

    let companyDocData = null;
    if (normalizedBakeryDomain) {
      const companySnap = await db.collection("companies").doc(normalizedBakeryDomain).get();
      if (companySnap.exists) {
        companyDocData = companySnap.data() || null;
      }
    }

    const senderRoleInSupport =
      userData && userData.role ? String(userData.role).trim().toLowerCase() : "";
    const senderCompanyDomain =
      userData && userData.companyDomain
        ? String(userData.companyDomain).trim().toLowerCase()
        : "";
    const hasClientCompanyDomain =
      senderRoleInSupport === "client" &&
      Boolean(senderCompanyDomain) &&
      senderCompanyDomain !== "paniscope.fr";

    const effectiveDomain =
      normalizedBakeryDomain ||
      (hasClientCompanyDomain ? senderCompanyDomain : null) ||
      (senderCompanyDomain && senderCompanyDomain !== "paniscope.fr" ? senderCompanyDomain : null);

    let matchedClientUid = null;
    let matchedClientData = null;

    if (
      senderRoleInSupport === "client" &&
      userId &&
      (!effectiveDomain || senderCompanyDomain === effectiveDomain)
    ) {
      matchedClientUid = userId;
      matchedClientData = userData;
    } else if (effectiveDomain && effectiveDomain !== "paniscope.fr") {
      const domainUsersSnap = await db
        .collection("users")
        .where("companyDomain", "==", effectiveDomain)
        .get();
      const clientDocs = domainUsersSnap.docs.filter((docSnap) => {
        const d = docSnap.data() || {};
        return String(d.role || "").trim().toLowerCase() === "client";
      });
      const approvedClientDoc =
        clientDocs.find((docSnap) => {
          const d = docSnap.data() || {};
          return String(d.status || "").trim().toLowerCase() === "approved";
        }) ||
        clientDocs[0] ||
        null;

      if (approvedClientDoc) {
        matchedClientUid = approvedClientDoc.id;
        matchedClientData = approvedClientDoc.data() || null;
      }
    }

    const effectiveClientUid = matchedClientUid || null;
    const effectiveCompany =
      (companyDocData && companyDocData.name ? String(companyDocData.name).trim() : "") ||
      (matchedClientData && matchedClientData.company
        ? String(matchedClientData.company).trim()
        : "") ||
      bakeryName;

    const effectiveSenderDisplay =
      senderRoleInSupport === "client" && userId && userData && userData.displayName
        ? String(userData.displayName).trim()
        : senderName;

    const clientDisplay = `${effectiveSenderDisplay} (${effectiveCompany})`;

    const matchedFullName = matchedClientData
      ? `${matchedClientData.firstName || ""} ${matchedClientData.lastName || ""}`.trim()
      : "";
    const effectiveClientName = matchedClientData
      ? String(
          matchedClientData.displayName ||
            matchedFullName ||
            matchedClientData.company ||
            effectiveCompany
        ).trim()
      : clientDisplay;

    const effectiveClientEmail =
      senderEmailLower ||
      (matchedClientData && matchedClientData.email
        ? String(matchedClientData.email).trim().toLowerCase()
        : "");

    const contextLines = [
      `Établissement : ${effectiveCompany}`,
      `Émetteur : ${senderName}${senderRole ? ` (${senderRole})` : ""}`,
      senderEmailLower ? `E-mail : ${senderEmailLower}` : null,
      routeActive ? `Page active : ${routeActive}` : null,
      `Catégorie Pani : ${category}`,
    ].filter(Boolean);

    const formattedMessageText = [
      description,
      "",
      "--- Contexte Paniscope (escalade Pani) ---",
      contextLines.join("\n"),
      conversationExcerpt ? `\n--- Extrait de l'échange avec Pani ---\n${conversationExcerpt}` : null,
    ]
      .filter((line) => line !== null)
      .join("\n");

    const initialMessage = {
      author: "Client",
      ...(effectiveClientUid ? { uid: effectiveClientUid } : {}),
      displayName: clientDisplay,
      text: formattedMessageText,
      timestamp: new Date(),
      source: "pani",
    };

    const newTicket = {
      subject,
      type: ticketType,
      clientUid: effectiveClientUid,
      clientEmail: effectiveClientEmail,
      clientName: effectiveClientName,
      client: clientDisplay,
      companyDomain: effectiveDomain,
      status: "Nouveau",
      priority: mappedPriority,
      category,
      source: "pani",
      routeActive,
      submittedAt: admin.firestore.FieldValue.serverTimestamp(),
      lastUpdate: admin.firestore.FieldValue.serverTimestamp(),
      conversation: [initialMessage],
      hasNewClientMessage: true,
      hasNewDeveloperMessage: false,
      hasNewManagerMessage: false,
      ccEmails: senderEmailLower ? [senderEmailLower] : [],
    };

    const counterRef = db.collection("counters").doc("ticketCounter");
    const nextIdStr = await db.runTransaction(async (transaction) => {
      const counterDoc = await transaction.get(counterRef);
      let nextNum = 1;
      if (counterDoc.exists && counterDoc.data() && typeof counterDoc.data().lastId === "number") {
        nextNum = counterDoc.data().lastId + 1;
      }
      transaction.set(counterRef, { lastId: nextNum }, { merge: true });
      return String(nextNum).padStart(7, "0");
    });

    await db.collection("tickets").doc(nextIdStr).set(newTicket);

    return res.status(201).json({
      status: "success",
      ticketId: nextIdStr,
      ticketNumber: `#${nextIdStr}`,
      ticketUrl: `${APP_BASE_URL}/manager/ticket/${nextIdStr}`,
    });
  } catch (error) {
    console.error("[createTicketFromPani] Erreur création ticket :", error);
    return res.status(500).json({ status: "error", message: "Erreur interne lors de la création du ticket." });
  }
});

// Analyse IA des tickets désactivée (voir aiAnalysis.js et implementation_plan.md)
// Object.assign(exports, require("./aiAnalysis"));
