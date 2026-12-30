import type { Bucket } from '@google-cloud/storage';
import type { Firestore } from 'firebase-admin/firestore';
import { sendPushoverAlert } from '$lib/server/pushover';
import {
	createOrUpdateIngestJob,
	drainQueuedTramiteJobs,
	getGoogleAccessToken,
	GoogleOAuthInvalidGrantError,
	JOBS_COLLECTION,
	MAX_GEMINI_FILE_BYTES,
	processStagedIngestJob,
	recordHealthHeartbeat,
	stageBytesForTramiteIngest
} from '$lib/server/tramitesIngestCore';
import type { TramiteBitacoraEntry, TramiteExpediente } from '$lib/tramites/tramiteTypes';
import {
	buildGmailTramiteQueries,
	buildIdempotentIngestJobId,
	classifyTramiteMatchDecision,
	decodeGmailBase64Url,
	extractGmailParts,
	extractSenderEmail,
	isLikelyEmailSignatureImage,
	isSupportedTramiteAttachment,
	resolveIntervinienteMatch,
	type GmailMimeHeader,
	type GmailMimePart
} from '$lib/tramites/tramitesAutoIngestUtils';
import type { TramiteIngestJob } from '$lib/tramites/tramitesIngestUtils';

const PROCESSED_LABEL_NAME = 'ATAIR/Procesado';
const MAX_MESSAGES_PER_RUN = 5;
const MAX_ATTACHMENTS_PER_RUN = 10;
const RUN_BUDGET_MS = 48_000;

interface GmailMessageFull {
	id: string;
	threadId?: string;
	internalDate?: string;
	payload?: GmailMimePart & { headers?: GmailMimeHeader[] };
}

function getHeader(headers: GmailMimeHeader[] | undefined, name: string): string {
	if (!Array.isArray(headers)) return '';
	const target = name.toLowerCase();
	const found = headers.find((h) => String(h?.name || '').toLowerCase() === target);
	return String(found?.value || '').trim();
}

export async function ensureGmailProcessedLabel(
	accessToken: string,
	labelName = PROCESSED_LABEL_NAME
): Promise<string> {
	const listRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/labels', {
		headers: { Authorization: `Bearer ${accessToken}` },
		signal: AbortSignal.timeout(10_000)
	});
	if (!listRes.ok) {
		throw new Error(`No se pudieron listar etiquetas de Gmail (HTTP ${listRes.status}).`);
	}

	const listData = (await listRes.json()) as {
		labels?: Array<{ id?: string; name?: string }>;
	};
	const existing = listData.labels?.find(
		(l) => String(l.name || '').toLowerCase() === labelName.toLowerCase()
	);
	if (existing?.id) return existing.id;

	const createRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/labels', {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({
			name: labelName,
			labelListVisibility: 'labelShow',
			messageListVisibility: 'show'
		}),
		signal: AbortSignal.timeout(10_000)
	});

	if (!createRes.ok) {
		const errText = await createRes.text().catch(() => '');
		throw new Error(`No se pudo crear etiqueta ${labelName} en Gmail (HTTP ${createRes.status}): ${errText.slice(0, 140)}`);
	}
	const created = (await createRes.json()) as { id?: string };
	if (!created.id) {
		throw new Error(`Gmail no devolvió ID para la etiqueta ${labelName}.`);
	}
	return created.id;
}

async function applyGmailLabel(
	accessToken: string,
	messageId: string,
	labelId: string
): Promise<void> {
	await fetch(
		`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}/modify`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json'
			},
			body: JSON.stringify({ addLabelIds: [labelId] }),
			signal: AbortSignal.timeout(10_000)
		}
	);
}

async function downloadGmailAttachmentBytes(
	accessToken: string,
	messageId: string,
	attachmentId: string
): Promise<Uint8Array> {
	const res = await fetch(
		`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
		{
			headers: { Authorization: `Bearer ${accessToken}` },
			signal: AbortSignal.timeout(25_000)
		}
	);
	if (!res.ok) {
		throw new Error(`No se pudo descargar adjunto de Gmail (HTTP ${res.status}).`);
	}
	const data = (await res.json()) as { data?: string };
	if (!data.data) {
		throw new Error('Adjunto de Gmail sin contenido base64.');
	}
	return new Uint8Array(decodeGmailBase64Url(data.data));
}

export interface GmailPollSummary {
	ok: boolean;
	activeEmails: number;
	queriesRun: number;
	messagesMatched: number;
	attachmentsStaged: number;
	attachmentsProcessed: number;
	textLogged: number;
	needsReviewCreated: number;
	drained: { attempted: number; succeeded: number; failed: number };
}

export async function pollGmailForActiveTramites(
	db: Firestore,
	bucket: Bucket | null
): Promise<GmailPollSummary> {
	const deadlineMs = Date.now() + RUN_BUDGET_MS;
	const summary: GmailPollSummary = {
		ok: true,
		activeEmails: 0,
		queriesRun: 0,
		messagesMatched: 0,
		attachmentsStaged: 0,
		attachmentsProcessed: 0,
		textLogged: 0,
		needsReviewCreated: 0,
		drained: { attempted: 0, succeeded: 0, failed: 0 }
	};

	try {
		const tramitesSnap = await db.collection('tramites').get();
		const emailToTramites = new Map<string, TramiteExpediente[]>();

		for (const docSnap of tramitesSnap.docs) {
			if (docSnap.id.startsWith('__')) continue;
			const data = docSnap.data() as Omit<TramiteExpediente, 'id'>;
			if ((data.estadoGeneral || 'activo') !== 'activo') continue;
			const tramite: TramiteExpediente = { id: docSnap.id, ...data };
			const emails = Array.isArray(tramite.intervinientesEmails)
				? tramite.intervinientesEmails
				: [];
			for (const rawEmail of emails) {
				const email = String(rawEmail || '').trim().toLowerCase();
				if (!email || !email.includes('@')) continue;
				const list = emailToTramites.get(email) || [];
				if (!list.some((t) => t.id === tramite.id)) {
					list.push(tramite);
					emailToTramites.set(email, list);
				}
			}
		}

		const activeEmails = Array.from(emailToTramites.keys());
		summary.activeEmails = activeEmails.length;

		if (activeEmails.length === 0) {
			summary.drained = await drainQueuedTramiteJobs(db, bucket, 4, deadlineMs);
			await recordHealthHeartbeat(
				db,
				'gmailPoll',
				'ok',
				`Sin correos activos en trámites · Cola drenada: ${summary.drained.succeeded}/${summary.drained.attempted}`
			);
			return summary;
		}

		const accessToken = await getGoogleAccessToken(db);
		const processedLabelId = await ensureGmailProcessedLabel(accessToken, PROCESSED_LABEL_NAME);
		const queries = buildGmailTramiteQueries(activeEmails, 25);
		summary.queriesRun = queries.length;

		const messageIdSet = new Set<string>();
		for (const q of queries) {
			if (messageIdSet.size >= MAX_MESSAGES_PER_RUN || Date.now() >= deadlineMs - 10_000) break;
			const remaining = MAX_MESSAGES_PER_RUN - messageIdSet.size;
			const listRes = await fetch(
				`https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(q)}&maxResults=${remaining}`,
				{
					headers: { Authorization: `Bearer ${accessToken}` },
					signal: AbortSignal.timeout(12_000)
				}
			);
			if (!listRes.ok) {
				throw new Error(`Error buscando correos en Gmail (HTTP ${listRes.status}).`);
			}
			const listJson = (await listRes.json()) as {
				messages?: Array<{ id?: string }>;
			};
			for (const msg of listJson.messages || []) {
				if (msg.id && messageIdSet.size < MAX_MESSAGES_PER_RUN) {
					messageIdSet.add(msg.id);
				}
			}
		}

		let totalAttachmentsThisRun = 0;

		for (const msgId of Array.from(messageIdSet)) {
			if (Date.now() >= deadlineMs - 8_000) break;

			const msgRes = await fetch(
				`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msgId)}?format=full`,
				{
					headers: { Authorization: `Bearer ${accessToken}` },
					signal: AbortSignal.timeout(12_000)
				}
			);
			if (!msgRes.ok) continue;

			const msg = (await msgRes.json()) as GmailMessageFull;
			const headers = msg.payload?.headers;
			const fromHeader = getHeader(headers, 'From');
			const replyToHeader = getHeader(headers, 'Reply-To');
			const subject = getHeader(headers, 'Subject') || '(Sin asunto)';
			const fromEmail = extractSenderEmail(fromHeader);
			const replyToEmail = extractSenderEmail(replyToHeader);

			const matchedMap = new Map<string, TramiteExpediente>();
			for (const candidateEmail of [fromEmail, replyToEmail]) {
				if (!candidateEmail) continue;
				const list = emailToTramites.get(candidateEmail) || [];
				for (const t of list) matchedMap.set(t.id, t);
			}

			const matchedTramites = Array.from(matchedMap.values());
			const decision = classifyTramiteMatchDecision(matchedTramites.map((t) => t.id));
			if (decision.action === 'none') {
				// Jamás etiquetar correos que no pertenezcan a un trámite activo
				continue;
			}

			summary.messagesMatched += 1;
			const senderEmail = emailToTramites.has(fromEmail) ? fromEmail : replyToEmail;
			const interMatch = resolveIntervinienteMatch(matchedTramites[0], { email: senderEmail });
			const senderName = interMatch?.nombre || fromHeader || senderEmail;
			const senderRole = interMatch?.rol || 'otro';
			const tsMs = msg.internalDate ? Number(msg.internalDate) : Date.now();
			const safeTsMs = Number.isFinite(tsMs) && tsMs > 0 ? tsMs : Date.now();

			const extracted = extractGmailParts(msg.payload);
			const validAttachments = extracted.attachments.filter(
				(att) =>
					isSupportedTramiteAttachment(att.mimeType, att.filename) &&
					!isLikelyEmailSignatureImage({
						mimeType: att.mimeType,
						fileName: att.filename,
						sizeBytes: att.sizeBytes,
						isInline: att.isInline
					})
			);

			let allHandledForMessage = true;

			if (validAttachments.length > 0) {
				for (let i = 0; i < validAttachments.length; i += 1) {
					if (totalAttachmentsThisRun >= MAX_ATTACHMENTS_PER_RUN) {
						allHandledForMessage = false;
						break;
					}
					const att = validAttachments[i];
					const jobId = buildIdempotentIngestJobId('gmail_att', msg.id, i);
					const existingJob = await db.collection(JOBS_COLLECTION).doc(jobId).get();
					if (existingJob.exists) {
						const prevStatus = (existingJob.data() as TramiteIngestJob).status;
						if (prevStatus === 'ok' || prevStatus === 'queued' || prevStatus === 'processing' || prevStatus === 'needs_review') {
							continue;
						}
					}

					totalAttachmentsThisRun += 1;
					const nowMs = Date.now();

					try {
						if (!bucket) {
							throw new Error('Firebase Storage no configurado para staging de Gmail.');
						}
						if (att.sizeBytes > MAX_GEMINI_FILE_BYTES) {
							throw new Error(`Adjunto Gmail excede 25 MB (${Math.round(att.sizeBytes / (1024 * 1024))} MB).`);
						}

						const attBytes = await downloadGmailAttachmentBytes(
							accessToken,
							msg.id,
							att.attachmentId
						);
						const staged = await stageBytesForTramiteIngest(bucket, {
							jobId,
							fileName: att.filename,
							mimeType: att.mimeType,
							bytes: attBytes
						});
						summary.attachmentsStaged += 1;

						if (decision.action === 'single') {
							await createOrUpdateIngestJob(db, jobId, {
								status: 'queued',
								source: 'gmail',
								tramiteId: decision.tramiteId,
								fileName: att.filename,
								mimeType: att.mimeType,
								sizeBytes: staged.sizeBytes,
								stagingPath: staged.stagingPath,
								gmailMessageId: msg.id,
								gmailAttachmentId: att.attachmentId,
								senderInfo: senderName,
								senderEmail,
								senderRole,
								iaResumen: `Asunto: ${subject}`,
								createdAt: nowMs
							});

							if (Date.now() < deadlineMs - 10_000) {
								await processStagedIngestJob({
									db,
									bucket,
									jobId,
									actorEmail: 'gmail_poll'
								});
								summary.attachmentsProcessed += 1;
							}
						} else {
							await createOrUpdateIngestJob(db, jobId, {
								status: 'needs_review',
								source: 'gmail',
								candidateTramiteIds: decision.candidateTramiteIds,
								fileName: att.filename,
								mimeType: att.mimeType,
								sizeBytes: staged.sizeBytes,
								stagingPath: staged.stagingPath,
								gmailMessageId: msg.id,
								gmailAttachmentId: att.attachmentId,
								senderInfo: senderName,
								senderEmail,
								senderRole,
								iaResumen: `Correo ambiguo (${decision.candidateTramiteIds.length} trámites activos). Asunto: ${subject}`,
								createdAt: nowMs
							});
							summary.needsReviewCreated += 1;
						}
					} catch (err) {
						const errMsg = err instanceof Error ? err.message : String(err);
						await createOrUpdateIngestJob(db, jobId, {
							status: 'failed',
							source: 'gmail',
							...(decision.action === 'single'
								? { tramiteId: decision.tramiteId }
								: { candidateTramiteIds: decision.candidateTramiteIds }),
							fileName: att.filename,
							mimeType: att.mimeType,
							gmailMessageId: msg.id,
							gmailAttachmentId: att.attachmentId,
							senderInfo: senderName,
							senderEmail,
							senderRole,
							errorMessage: errMsg.slice(0, 380),
							createdAt: nowMs
						});
					}
				}
			} else {
				const snippetText = extracted.plainText
					? `Asunto: ${subject}\n\n${extracted.plainText}`
					: `Asunto: ${subject}`;

				if (decision.action === 'single') {
					const bitId = `gmail_${msg.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 72)}`;
					const bitRef = db
						.collection('tramites')
						.doc(decision.tramiteId)
						.collection('bitacora')
						.doc(bitId);
					const bitSnap = await bitRef.get();
					if (!bitSnap.exists) {
						const entry: TramiteBitacoraEntry = {
							id: bitId,
							tramiteId: decision.tramiteId,
							canal: 'gmail',
							direccion: 'inbound',
							autorNombre: senderName,
							autorRol: senderRole,
							texto: snippetText.slice(0, 2200),
							timestampMs: safeTsMs,
							fechaIso: new Date(safeTsMs).toISOString(),
							messageId: msg.id,
							esInterno: false
						};
						await bitRef.set(entry);
						summary.textLogged += 1;
					}
				} else {
					const jobId = buildIdempotentIngestJobId('gmail_txt', msg.id);
					const existingJob = await db.collection(JOBS_COLLECTION).doc(jobId).get();
					if (!existingJob.exists) {
						await createOrUpdateIngestJob(db, jobId, {
							status: 'needs_review',
							source: 'gmail',
							candidateTramiteIds: decision.candidateTramiteIds,
							fileName: `Correo: ${subject.slice(0, 80)}`,
							mimeType: 'text/plain',
							gmailMessageId: msg.id,
							messageId: msg.id,
							senderInfo: senderName,
							senderEmail,
							senderRole,
							rawText: snippetText.slice(0, 2200),
							iaResumen: `Correo sin adjuntos con ${decision.candidateTramiteIds.length} trámites activos coincidentes. Asunto: ${subject.slice(0, 120)}`,
							createdAt: Date.now()
						});
						summary.needsReviewCreated += 1;
					}
				}
			}

			if (allHandledForMessage) {
				await applyGmailLabel(accessToken, msg.id, processedLabelId).catch((err) =>
					console.warn(`[GmailPoll] No se pudo etiquetar mensaje ${msg.id}:`, err)
				);
			}
		}

		// Drenar cualquier trabajo en cola (ej. WhatsApp si waitUntil se cortó)
		summary.drained = await drainQueuedTramiteJobs(db, bucket, 3, deadlineMs);

		await recordHealthHeartbeat(
			db,
			'gmailPoll',
			'ok',
			`${summary.messagesMatched} correo(s), ${summary.attachmentsProcessed} adj. procesados, ${summary.textLogged} notas · Cola: ${summary.drained.succeeded}/${summary.drained.attempted}`
		);

		return summary;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		await recordHealthHeartbeat(db, 'gmailPoll', 'error', message.slice(0, 180));
		if (!(err instanceof GoogleOAuthInvalidGrantError)) {
			await sendPushoverAlert({
				title: 'ATAIR Trámites: Fallo cron Gmail',
				message: message.slice(0, 200),
				priority: 1,
				onlyPrimaryAdmin: true,
				url: 'https://atair.vercel.app/tramites',
				urlTitle: 'Abrir Monitor Trámites'
			}).catch(() => {});
		}
		throw err;
	}
}
