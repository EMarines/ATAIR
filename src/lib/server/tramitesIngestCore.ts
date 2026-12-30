import { timingSafeEqual } from 'node:crypto';
import { env } from '$env/dynamic/private';
import type { Bucket } from '@google-cloud/storage';
import type { Firestore } from 'firebase-admin/firestore';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import { sendPushoverAlert } from '$lib/server/pushover';
import { authorizeWhatsAppSendRequest, type AuthCheckResult } from '$lib/server/waSendCore';
import { crearCatalogoMaestroInicial } from '$lib/tramites/catalogoBaseTramites';
import {
	evaluarRequisitosTramite,
	inferirConfiguracionDesdeExpediente,
	REGISTRO_DATOS_SISTEMA,
	sanitizeDriveFolderName
} from '$lib/tramites/motorRequisitos';
import {
	buildImmutableTramiteFilename,
	convertImageBytesToLetterPdf
} from '$lib/tramites/pdfImageConverter';
import { sanitizeStagingFilename } from '$lib/tramites/tramitesAutoIngestUtils';
import type {
	ConfiguracionMaestraTramites,
	TramiteBitacoraEntry,
	TramiteExpediente
} from '$lib/tramites/tramiteTypes';
import {
	buildGeminiExtractionPrompt,
	detectOAuthInvalidGrant,
	isValidDriveResumableLocation,
	mergeIaExtractionSafe,
	parseGeminiExtractionJson,
	type GeminiExtractionResult,
	type HealthComponentStatus,
	type TramiteHealthSnapshot,
	type TramiteIngestJob
} from '$lib/tramites/tramitesIngestUtils';

const DEFAULT_ADMIN_ALLOWLIST = 'matchhomebr@gmail.com,emarines@live.com.mx,cla-ve@hotmail.com';
const HEALTH_COLLECTION = 'system_config';
const HEALTH_DOC_ID = 'tramites_health';
export const JOBS_COLLECTION = 'tramites_ingest_jobs';
export const MAX_INLINE_GEMINI_BYTES = 4 * 1024 * 1024; // 4 MB inline base64
export const MAX_GEMINI_FILE_BYTES = 25 * 1024 * 1024; // 25 MB Files API limit
export const MAX_DRIVE_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB hard cap

export interface TramitesEnvReadiness {
	driveConfigured: boolean;
	gmailConfigured: boolean;
	geminiConfigured: boolean;
	whatsappConfigured: boolean;
	missingDriveVars: string[];
}

export class GoogleOAuthInvalidGrantError extends Error {
	constructor(message = 'Token OAuth2 de Google expirado o revocado (invalid_grant).') {
		super(message);
		this.name = 'GoogleOAuthInvalidGrantError';
	}
}

export function getTramitesEnvReadiness(): TramitesEnvReadiness {
	const missingDriveVars: string[] = [];
	if (!env.GOOGLE_OAUTH_CLIENT_ID?.trim()) missingDriveVars.push('GOOGLE_OAUTH_CLIENT_ID');
	if (!env.GOOGLE_OAUTH_CLIENT_SECRET?.trim()) missingDriveVars.push('GOOGLE_OAUTH_CLIENT_SECRET');
	if (!env.GOOGLE_OAUTH_REFRESH_TOKEN?.trim()) missingDriveVars.push('GOOGLE_OAUTH_REFRESH_TOKEN');
	if (!env.GOOGLE_DRIVE_TRAMITES_ROOT_FOLDER_ID?.trim()) {
		missingDriveVars.push('GOOGLE_DRIVE_TRAMITES_ROOT_FOLDER_ID');
	}

	const driveConfigured = missingDriveVars.length === 0;
	const geminiConfigured = Boolean((env.GEMINI_API_KEY || env.GOOGLE_GEMINI_API_KEY || '').trim());
	const whatsappConfigured = Boolean((env.ZERNIO_API_KEY || env.LATE_API_KEY || '').trim());
	const gmailConfigured =
		driveConfigured &&
		Boolean(
			(env.CRON_SECRET || env.ATAIR_INTERNAL_API_SECRET || env.N8N_INTERNAL_SECRET || '').trim()
		);

	return {
		driveConfigured,
		gmailConfigured,
		geminiConfigured,
		whatsappConfigured,
		missingDriveVars
	};
}

function safeSecretEqual(provided: string, expected: string): boolean {
	const a = Buffer.from(provided, 'utf8');
	const b = Buffer.from(expected, 'utf8');
	if (a.length === 0 || a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

export function authorizeCronOrInternalRequest(
	request: Request
): { authorized: true; actorId: string } | { authorized: false; status: 401 | 503; error: string } {
	const internalSecret = (env.ATAIR_INTERNAL_API_SECRET || env.N8N_INTERNAL_SECRET || '').trim();
	const cronSecret = (env.CRON_SECRET || '').trim();

	if (!internalSecret && !cronSecret) {
		return {
			authorized: false,
			status: 503,
			error: 'Faltan secretos de servidor (ATAIR_INTERNAL_API_SECRET / CRON_SECRET).'
		};
	}

	const providedInternal = (request.headers.get('x-internal-secret') || '').trim();
	if (internalSecret && providedInternal && safeSecretEqual(providedInternal, internalSecret)) {
		return { authorized: true, actorId: 'internal_secret' };
	}

	const authHeader = (request.headers.get('authorization') || '').trim();
	const bearerToken = /^Bearer\s+(.+)$/i.test(authHeader)
		? authHeader.replace(/^Bearer\s+/i, '').trim()
		: '';
	const providedCron = (request.headers.get('x-cron-secret') || '').trim() || bearerToken;

	if (cronSecret && providedCron && safeSecretEqual(providedCron, cronSecret)) {
		return { authorized: true, actorId: 'cron_secret' };
	}

	// Permitir que CRON_SECRET o ATAIR_INTERNAL_API_SECRET funcionen si el caller manda x-cron-secret con internal
	if (internalSecret && bearerToken && safeSecretEqual(bearerToken, internalSecret)) {
		return { authorized: true, actorId: 'internal_bearer' };
	}

	return {
		authorized: false,
		status: 401,
		error: 'No autorizado para ejecutar tarea interna o cron.'
	};
}

export async function findActiveTramitesByIdentifiers(
	db: Firestore,
	params: { phoneLast10?: string; contactId?: string; email?: string }
): Promise<TramiteExpediente[]> {
	const queries: Promise<FirebaseFirestore.QuerySnapshot>[] = [];
	const phone = String(params.phoneLast10 || '').replace(/\D/g, '').slice(-10);
	const contactId = String(params.contactId || '').trim();
	const email = String(params.email || '').trim().toLowerCase();

	if (phone.length === 10) {
		queries.push(
			db
				.collection('tramites')
				.where('intervinientesPhones', 'array-contains', phone)
				.limit(15)
				.get()
		);
	}
	if (contactId) {
		queries.push(
			db
				.collection('tramites')
				.where('intervinientesContactIds', 'array-contains', contactId)
				.limit(15)
				.get()
		);
	}
	if (email && email.includes('@')) {
		queries.push(
			db
				.collection('tramites')
				.where('intervinientesEmails', 'array-contains', email)
				.limit(15)
				.get()
		);
	}

	if (queries.length === 0) return [];

	const snapshots = await Promise.all(queries);
	const merged = new Map<string, TramiteExpediente>();
	for (const snap of snapshots) {
		for (const docSnap of snap.docs) {
			if (docSnap.id.startsWith('__')) continue;
			const data = docSnap.data() as Omit<TramiteExpediente, 'id'>;
			const estadoGeneral = data.estadoGeneral || 'activo';
			if (estadoGeneral !== 'activo') continue;
			if (!merged.has(docSnap.id)) {
				merged.set(docSnap.id, { id: docSnap.id, ...data });
			}
		}
	}

	return Array.from(merged.values());
}

export async function stageBytesForTramiteIngest(
	bucket: Bucket,
	params: {
		jobId: string;
		fileName: string;
		mimeType: string;
		bytes: Uint8Array;
	}
): Promise<{ stagingPath: string; sizeBytes: number }> {
	if (!params.bytes || params.bytes.byteLength === 0) {
		throw new Error('Archivo vacío; no se puede preparar en staging.');
	}
	if (params.bytes.byteLength > MAX_GEMINI_FILE_BYTES) {
		throw new Error(
			`El archivo excede el límite de 25 MB para staging automático (${Math.round(params.bytes.byteLength / (1024 * 1024))} MB).`
		);
	}

	const fallbackExt = params.mimeType.includes('pdf')
		? 'pdf'
		: params.mimeType.includes('png')
			? 'png'
			: params.mimeType.includes('webp')
				? 'webp'
				: 'jpg';
	const safeName = sanitizeStagingFilename(params.fileName, fallbackExt);
	const stagingPath = `tramites_staging/${params.jobId}/${safeName}`;

	await bucket.file(stagingPath).save(Buffer.from(params.bytes), {
		resumable: false,
		metadata: {
			contentType: params.mimeType || 'application/octet-stream'
		}
	});

	return {
		stagingPath,
		sizeBytes: params.bytes.byteLength
	};
}

export async function authorizeTramiteAdmin(request: Request): Promise<AuthCheckResult> {
	const admin = getFirebaseAdmin();
	return authorizeWhatsAppSendRequest({
		internalSecretHeader: request.headers.get('x-internal-secret'),
		authorizationHeader: request.headers.get('authorization'),
		expectedInternalSecret: env.ATAIR_INTERNAL_API_SECRET || env.N8N_INTERNAL_SECRET,
		adminEmailsEnv: env.ATAIR_ADMIN_EMAILS?.trim() || DEFAULT_ADMIN_ALLOWLIST,
		verifyIdToken: admin?.auth ? (token) => admin.auth.verifyIdToken(token) : null
	});
}

export async function recordHealthHeartbeat(
	db: Firestore,
	component: keyof Omit<TramiteHealthSnapshot, 'updatedAt'>,
	status: HealthComponentStatus,
	message?: string
): Promise<void> {
	const now = Date.now();
	try {
		await db
			.collection(HEALTH_COLLECTION)
			.doc(HEALTH_DOC_ID)
			.set(
				{
					[component]: {
						status,
						...(message ? { message: message.slice(0, 240) } : {}),
						updatedAt: now
					},
					updatedAt: now
				},
				{ merge: true }
			);
	} catch (err) {
		console.warn('[TramitesHealth] No se pudo guardar heartbeat:', err);
	}
}

export async function createOrUpdateIngestJob(
	db: Firestore,
	jobId: string,
	patch: Partial<TramiteIngestJob>
): Promise<void> {
	const now = Date.now();
	await db
		.collection(JOBS_COLLECTION)
		.doc(jobId)
		.set(
			{
				...patch,
				id: jobId,
				updatedAt: now
			},
			{ merge: true }
		);
}

export async function getGoogleAccessToken(db: Firestore): Promise<string> {
	const clientId = env.GOOGLE_OAUTH_CLIENT_ID?.trim();
	const clientSecret = env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
	const refreshToken = env.GOOGLE_OAUTH_REFRESH_TOKEN?.trim();

	if (!clientId || !clientSecret || !refreshToken) {
		await recordHealthHeartbeat(
			db,
			'driveOauth',
			'not_configured',
			'Faltan credenciales OAuth2 de Google Drive (TASK-005).'
		);
		throw new Error('Google Drive OAuth2 no configurado (faltan credenciales en variables de entorno).');
	}

	const form = new URLSearchParams({
		client_id: clientId,
		client_secret: clientSecret,
		refresh_token: refreshToken,
		grant_type: 'refresh_token'
	});

	const res = await fetch('https://oauth2.googleapis.com/token', {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: form.toString(),
		signal: AbortSignal.timeout(10_000)
	});

	const text = await res.text();
	if (!res.ok) {
		if (detectOAuthInvalidGrant(res.status, text)) {
			const msg = 'Token OAuth2 expirado/revocado (invalid_grant)';
			await recordHealthHeartbeat(db, 'driveOauth', 'error', msg);
			await sendPushoverAlert({
				title: 'ATAIR Trámites: Drive OAuth2 desconectado',
				message:
					'El refresh token de Google Drive expiró o fue revocado (invalid_grant). Reconectar en TASK-005.',
				priority: 1,
				onlyPrimaryAdmin: true,
				url: 'https://atair.vercel.app/tramites',
				urlTitle: 'Abrir Monitor Trámites'
			});
			throw new GoogleOAuthInvalidGrantError(msg);
		}
		await recordHealthHeartbeat(db, 'driveOauth', 'error', `Error OAuth2 HTTP ${res.status}`);
		throw new Error(`No se pudo renovar el token OAuth2 de Google (HTTP ${res.status}).`);
	}

	let parsed: { access_token?: string };
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error('Respuesta OAuth2 de Google no es JSON válido.');
	}

	if (!parsed.access_token) {
		throw new Error('Google OAuth2 no devolvió access_token.');
	}

	await recordHealthHeartbeat(db, 'driveOauth', 'ok', 'Token OAuth2 activo');
	return parsed.access_token;
}

function escapeDriveQueryValue(val: string): string {
	return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export async function ensureTramiteDriveFolder(
	accessToken: string,
	rootFolderId: string,
	folderNameSanitized: string,
	existingFolderId?: string
): Promise<{ folderId: string; folderUrl: string }> {
	if (existingFolderId) {
		const checkRes = await fetch(
			`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(existingFolderId)}?fields=id,trashed,webViewLink`,
			{
				headers: { Authorization: `Bearer ${accessToken}` },
				signal: AbortSignal.timeout(10_000)
			}
		);
		if (checkRes.ok) {
			const meta = (await checkRes.json()) as { id?: string; trashed?: boolean; webViewLink?: string };
			if (meta.id && !meta.trashed) {
				return {
					folderId: meta.id,
					folderUrl: meta.webViewLink || `https://drive.google.com/drive/folders/${meta.id}`
				};
			}
		}
	}

	const q = `name='${escapeDriveQueryValue(folderNameSanitized)}' and '${escapeDriveQueryValue(rootFolderId)}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`;
	const searchUrl = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,webViewLink)&pageSize=5`;

	const searchRes = await fetch(searchUrl, {
		headers: { Authorization: `Bearer ${accessToken}` },
		signal: AbortSignal.timeout(10_000)
	});
	if (searchRes.ok) {
		const data = (await searchRes.json()) as { files?: Array<{ id: string; webViewLink?: string }> };
		const first = data.files?.[0];
		if (first?.id) {
			return {
				folderId: first.id,
				folderUrl: first.webViewLink || `https://drive.google.com/drive/folders/${first.id}`
			};
		}
	}

	const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id,webViewLink', {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({
			name: folderNameSanitized,
			mimeType: 'application/vnd.google-apps.folder',
			parents: [rootFolderId]
		}),
		signal: AbortSignal.timeout(10_000)
	});

	if (!createRes.ok) {
		const errText = await createRes.text().catch(() => '');
		throw new Error(`Error creando carpeta en Google Drive (HTTP ${createRes.status}): ${errText.slice(0, 180)}`);
	}

	const created = (await createRes.json()) as { id: string; webViewLink?: string };
	return {
		folderId: created.id,
		folderUrl: created.webViewLink || `https://drive.google.com/drive/folders/${created.id}`
	};
}

export async function initDriveResumableUpload(params: {
	accessToken: string;
	folderId: string;
	fileName: string;
	mimeType: string;
	origin?: string | null;
}): Promise<{ uploadUrl: string }> {
	const headers: Record<string, string> = {
		Authorization: `Bearer ${params.accessToken}`,
		'Content-Type': 'application/json; charset=UTF-8',
		'X-Upload-Content-Type': params.mimeType
	};
	if (params.origin && /^https?:\/\//i.test(params.origin)) {
		headers.Origin = params.origin;
	}

	const res = await fetch(
		'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink,mimeType,size',
		{
			method: 'POST',
			headers,
			body: JSON.stringify({
				name: params.fileName,
				parents: [params.folderId]
			}),
			signal: AbortSignal.timeout(12_000)
		}
	);

	if (!res.ok) {
		const errText = await res.text().catch(() => '');
		throw new Error(`No se pudo iniciar subida resumible en Drive (HTTP ${res.status}): ${errText.slice(0, 180)}`);
	}

	const location = res.headers.get('location') || res.headers.get('Location') || '';
	if (!isValidDriveResumableLocation(location)) {
		throw new Error('URL de sesión resumible de Google Drive inválida o no autorizada.');
	}

	return { uploadUrl: location };
}

export async function getDriveFileMetadata(
	accessToken: string,
	fileId: string
): Promise<{ id: string; name: string; webViewLink: string; sizeBytes?: number }> {
	const res = await fetch(
		`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,webViewLink,size`,
		{
			headers: { Authorization: `Bearer ${accessToken}` },
			signal: AbortSignal.timeout(10_000)
		}
	);
	if (!res.ok) {
		throw new Error(`No se pudo leer metadatos del archivo en Drive (HTTP ${res.status}).`);
	}
	const meta = (await res.json()) as {
		id: string;
		name?: string;
		webViewLink?: string;
		size?: string;
	};
	return {
		id: meta.id,
		name: meta.name || `${fileId}.pdf`,
		webViewLink: meta.webViewLink || `https://drive.google.com/file/d/${meta.id}/view`,
		sizeBytes: meta.size ? Number(meta.size) : undefined
	};
}

export async function downloadDriveFileBytes(accessToken: string, fileId: string): Promise<Uint8Array> {
	const res = await fetch(
		`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
		{
			headers: { Authorization: `Bearer ${accessToken}` },
			signal: AbortSignal.timeout(30_000)
		}
	);
	if (!res.ok) {
		throw new Error(`No se pudo descargar archivo de Drive para lectura IA (HTTP ${res.status}).`);
	}
	return new Uint8Array(await res.arrayBuffer());
}

export async function uploadBinaryToDriveMultipart(
	accessToken: string,
	folderId: string,
	fileName: string,
	mimeType: string,
	bytes: Uint8Array
): Promise<{ id: string; name: string; webViewLink: string }> {
	const safeMime = mimeType || 'application/octet-stream';
	const boundary = `atair_drive_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
	const metadataJson = JSON.stringify({
		name: fileName,
		parents: [folderId],
		mimeType: safeMime
	});

	const prefix = Buffer.from(
		`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataJson}\r\n--${boundary}\r\nContent-Type: ${safeMime}\r\n\r\n`,
		'utf8'
	);
	const suffix = Buffer.from(`\r\n--${boundary}--`, 'utf8');
	const body = Buffer.concat([prefix, Buffer.from(bytes), suffix]);

	const res = await fetch(
		'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink',
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': `multipart/related; boundary=${boundary}`
			},
			body,
			signal: AbortSignal.timeout(30_000)
		}
	);

	if (!res.ok) {
		const errText = await res.text().catch(() => '');
		throw new Error(`Error subiendo archivo a Drive (HTTP ${res.status}): ${errText.slice(0, 180)}`);
	}
	const created = (await res.json()) as { id: string; name?: string; webViewLink?: string };
	return {
		id: created.id,
		name: created.name || fileName,
		webViewLink: created.webViewLink || `https://drive.google.com/file/d/${created.id}/view`
	};
}

export async function uploadPdfToDriveMultipart(
	accessToken: string,
	folderId: string,
	fileName: string,
	pdfBytes: Uint8Array
): Promise<{ id: string; name: string; webViewLink: string }> {
	return uploadBinaryToDriveMultipart(accessToken, folderId, fileName, 'application/pdf', pdfBytes);
}

export interface GeminiAnalysisOutcome {
	extraction: GeminiExtractionResult | null;
	skippedLargeFile?: boolean;
	skippedNoApiKey?: boolean;
}

export async function analyzePdfWithGemini(
	db: Firestore,
	pdfBytes: Uint8Array,
	fileName: string,
	requisitos: Array<{ id: string; titulo: string; parte: string }>,
	datosKeys: string[]
): Promise<GeminiAnalysisOutcome> {
	const apiKey = (env.GEMINI_API_KEY || env.GOOGLE_GEMINI_API_KEY || '').trim();
	if (!apiKey) {
		await recordHealthHeartbeat(db, 'geminiIa', 'not_configured', 'GEMINI_API_KEY no configurada');
		return { extraction: null, skippedNoApiKey: true };
	}

	if (pdfBytes.byteLength > MAX_GEMINI_FILE_BYTES) {
		return { extraction: null, skippedLargeFile: true };
	}

	const prompt = buildGeminiExtractionPrompt(requisitos, datosKeys);
	let remoteFileName: string | null = null;

	try {
		let filePart: Record<string, unknown>;

		if (pdfBytes.byteLength <= MAX_INLINE_GEMINI_BYTES) {
			filePart = {
				inlineData: {
					mimeType: 'application/pdf',
					data: Buffer.from(pdfBytes).toString('base64')
				}
			};
		} else {
			// Branch B: > 4 MB && <= 25 MB -> Gemini Files API temporal
			const uploadRes = await fetch(
				`https://generativelanguage.googleapis.com/upload/v1beta/files?uploadType=media&key=${encodeURIComponent(apiKey)}`,
				{
					method: 'POST',
					headers: {
						'Content-Type': 'application/pdf',
						'X-Goog-Upload-File-Name': encodeURIComponent(fileName)
					},
					body: Buffer.from(pdfBytes),
					signal: AbortSignal.timeout(30_000)
				}
			);
			if (!uploadRes.ok) {
				const errText = await uploadRes.text().catch(() => '');
				throw new Error(`Error subiendo PDF a Gemini Files API (HTTP ${uploadRes.status}): ${errText.slice(0, 160)}`);
			}
			const uploadJson = (await uploadRes.json()) as {
				file?: { name?: string; uri?: string; state?: string };
				name?: string;
				uri?: string;
				state?: string;
			};
			const fObj = uploadJson.file || uploadJson;
			remoteFileName = fObj.name || null;
			let state = fObj.state || 'ACTIVE';
			const uri = fObj.uri;

			if (!remoteFileName || !uri) {
				throw new Error('Gemini Files API no devolvió name/uri del archivo temporal.');
			}

			// Esperar a ACTIVE (máx ~15s)
			const started = Date.now();
			while (state === 'PROCESSING' && Date.now() - started < 15_000) {
				await new Promise((r) => setTimeout(r, 1500));
				const pollRes = await fetch(
					`https://generativelanguage.googleapis.com/v1beta/${remoteFileName}?key=${encodeURIComponent(apiKey)}`,
					{ signal: AbortSignal.timeout(8_000) }
				);
				if (pollRes.ok) {
					const pollJson = (await pollRes.json()) as { state?: string };
					state = pollJson.state || 'ACTIVE';
				} else {
					break;
				}
			}

			if (state === 'FAILED') {
				throw new Error('Gemini Files API falló procesando el PDF grande.');
			}

			filePart = {
				fileData: {
					mimeType: 'application/pdf',
					fileUri: uri
				}
			};
		}

		const genRes = await fetch(
			`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					contents: [{ role: 'user', parts: [{ text: prompt }, filePart] }],
					generationConfig: {
						responseMimeType: 'application/json',
						temperature: 0
					}
				}),
				signal: AbortSignal.timeout(40_000)
			}
		);

		if (!genRes.ok) {
			const errText = await genRes.text().catch(() => '');
			throw new Error(`Gemini 2.5 Flash HTTP ${genRes.status}: ${errText.slice(0, 180)}`);
		}

		const genJson = (await genRes.json()) as {
			candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
		};
		const rawText = genJson.candidates?.[0]?.content?.parts?.[0]?.text || '';
		const extraction = parseGeminiExtractionJson(rawText);
		await recordHealthHeartbeat(db, 'geminiIa', 'ok', `Última lectura: ${fileName.slice(0, 48)}`);
		return { extraction };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		await recordHealthHeartbeat(db, 'geminiIa', 'error', msg.slice(0, 180));
		throw err;
	} finally {
		if (remoteFileName) {
			await fetch(
				`https://generativelanguage.googleapis.com/v1beta/${remoteFileName}?key=${encodeURIComponent(apiKey)}`,
				{
					method: 'DELETE',
					signal: AbortSignal.timeout(8_000)
				}
			).catch(() => {});
		}
	}
}

export interface ProcessDriveUploadResult {
	ok: boolean;
	jobStatus: TramiteIngestJob['status'];
	matchedRequisitoId: string | null;
	driveWebViewLink: string;
	driveFileName: string;
	iaResumen: string;
	iaConfianza?: number;
	proposedDatosCount: number;
	skippedLargeFile?: boolean;
	skippedNoApiKey?: boolean;
}

export async function processCompletedDriveUpload(params: {
	db: Firestore;
	tramiteId: string;
	jobId: string;
	driveFileId: string;
	driveWebViewLink?: string;
	fileName?: string;
	explicitRequisitoId?: string;
	actorEmail?: string;
}): Promise<ProcessDriveUploadResult> {
	const { db, tramiteId, jobId, driveFileId } = params;

	await createOrUpdateIngestJob(db, jobId, {
		status: 'processing',
		tramiteId,
		driveFileId,
		...(params.driveWebViewLink ? { driveWebViewLink: params.driveWebViewLink } : {}),
		...(params.fileName ? { fileName: params.fileName } : {}),
		...(params.explicitRequisitoId ? { requisitoId: params.explicitRequisitoId } : {}),
		errorMessage: ''
	});

	try {
		const tramiteRef = db.collection('tramites').doc(tramiteId);
		const tramiteSnap = await tramiteRef.get();
		if (!tramiteSnap.exists) {
			throw new Error(`Expediente ${tramiteId} no encontrado en Firestore.`);
		}
		const tramite = { id: tramiteSnap.id, ...(tramiteSnap.data() as Omit<TramiteExpediente, 'id'>) };

		const maestraSnap = await db.collection('tramites').doc('__config_maestra__').get();
		const configMaestra: ConfiguracionMaestraTramites = maestraSnap.exists
			? (maestraSnap.data() as ConfiguracionMaestraTramites)
			: crearCatalogoMaestroInicial();

		const accessToken = await getGoogleAccessToken(db);
		const meta = await getDriveFileMetadata(accessToken, driveFileId);
		const driveFileName = params.fileName?.trim() || meta.name;
		const driveWebViewLink = params.driveWebViewLink?.trim() || meta.webViewLink;

		// Evaluar catálogo activo exacto de este expediente
		const config = inferirConfiguracionDesdeExpediente(tramite);
		const evaluacion = evaluarRequisitosTramite(config, tramite, configMaestra);
		const requisitosDocs = evaluacion.requisitos
			.filter((r) => r.tipo === 'documento')
			.map((r) => ({ id: r.id, titulo: r.concepto, parte: r.parte }));
		const datosKeys = Object.keys(REGISTRO_DATOS_SISTEMA);

		let analysis: GeminiAnalysisOutcome;
		if (meta.sizeBytes && meta.sizeBytes > MAX_GEMINI_FILE_BYTES) {
			analysis = { extraction: null, skippedLargeFile: true };
		} else {
			const pdfBytes = await downloadDriveFileBytes(accessToken, driveFileId);
			analysis = await analyzePdfWithGemini(db, pdfBytes, driveFileName, requisitosDocs, datosKeys);
		}

		// Validar que matchedRequisitoId pertenezca realmente al catálogo del expediente
		const validReqIds = new Set(requisitosDocs.map((r) => r.id));
		let safeExtraction = analysis.extraction;
		if (
			safeExtraction?.matchedRequisitoId &&
			!validReqIds.has(safeExtraction.matchedRequisitoId)
		) {
			safeExtraction = {
				...safeExtraction,
				matchedRequisitoId: null
			};
		}

		const explicitReq =
			params.explicitRequisitoId && validReqIds.has(params.explicitRequisitoId)
				? params.explicitRequisitoId
				: undefined;

		const merged = mergeIaExtractionSafe(
			tramite,
			safeExtraction,
			{
				driveFileId,
				driveWebViewLink,
				driveFileName,
				skippedLargeFile: analysis.skippedLargeFile,
				skippedNoApiKey: analysis.skippedNoApiKey
			},
			explicitReq
		);

		const updatePayload: Record<string, unknown> = {
			documentos: merged.vaultDocs,
			updatedAt: Date.now()
		};
		if (merged.matchedRequisitoId && merged.checklistEntry) {
			updatePayload[`controlChecklist.${merged.matchedRequisitoId}`] = merged.checklistEntry;
		}
		await tramiteRef.update(updatePayload);

		const nowMs = Date.now();
		const bitEntry: TramiteBitacoraEntry = {
			id: `bit_ia_${nowMs.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
			tramiteId,
			canal: 'ia',
			direccion: 'interno',
			autorNombre: 'Gemini 2.5 Flash (IA)',
			autorRol: 'sistema',
			texto: merged.bitacoraTexto,
			timestampMs: nowMs,
			fechaIso: new Date(nowMs).toISOString(),
			archivoNombre: driveFileName,
			driveWebViewLink,
			esInterno: false
		};
		await tramiteRef.collection('bitacora').doc(bitEntry.id).set(bitEntry);

		const needsReview =
			!merged.matchedRequisitoId ||
			Boolean(analysis.skippedLargeFile) ||
			Boolean(analysis.skippedNoApiKey);
		const jobStatus: TramiteIngestJob['status'] = needsReview ? 'needs_review' : 'ok';

		const iaResumen =
			merged.checklistEntry?.iaResumen ||
			safeExtraction?.resumen ||
			(analysis.skippedLargeFile
				? 'Archivo >25 MB archivado en Drive para revisión manual.'
				: 'Archivo archivado en Drive sin coincidencia automática.');

		await createOrUpdateIngestJob(db, jobId, {
			status: jobStatus,
			tramiteId,
			driveFileId,
			driveWebViewLink,
			fileName: driveFileName,
			matchedRequisitoId: merged.matchedRequisitoId,
			iaResumen,
			...(safeExtraction ? { iaConfianza: safeExtraction.confidence } : {}),
			errorMessage: ''
		});

		return {
			ok: true,
			jobStatus,
			matchedRequisitoId: merged.matchedRequisitoId,
			driveWebViewLink,
			driveFileName,
			iaResumen,
			iaConfianza: safeExtraction?.confidence,
			proposedDatosCount: Object.keys(merged.proposedDatos).length,
			skippedLargeFile: analysis.skippedLargeFile,
			skippedNoApiKey: analysis.skippedNoApiKey
		};
	} catch (err) {
		const errorMessage = err instanceof Error ? err.message : String(err);
		await createOrUpdateIngestJob(db, jobId, {
			status: 'failed',
			tramiteId,
			driveFileId,
			errorMessage: errorMessage.slice(0, 400)
		});

		if (!(err instanceof GoogleOAuthInvalidGrantError)) {
			await sendPushoverAlert({
				title: 'ATAIR Trámites: Fallo procesando archivo',
				message: `${params.fileName || driveFileId} en ${tramiteId}: ${errorMessage.slice(0, 180)}`,
				priority: 1,
				onlyPrimaryAdmin: true,
				url: 'https://atair.vercel.app/tramites',
				urlTitle: 'Abrir Monitor Trámites'
			}).catch(() => {});
		}

		throw err;
	}
}

export async function processStagedIngestJob(params: {
	db: Firestore;
	bucket: Bucket | null;
	jobId: string;
	overrideTramiteId?: string;
	overrideRequisitoId?: string;
	actorEmail?: string;
}): Promise<{
	ok: boolean;
	jobStatus: TramiteIngestJob['status'];
	tramiteId: string;
	driveWebViewLink?: string;
	driveFileName?: string;
	matchedRequisitoId?: string | null;
	iaResumen?: string;
}> {
	const { db, bucket, jobId } = params;
	const jobSnap = await db.collection(JOBS_COLLECTION).doc(jobId).get();
	if (!jobSnap.exists) {
		throw new Error(`Trabajo ${jobId} no encontrado en ${JOBS_COLLECTION}.`);
	}

	const job = jobSnap.data() as TramiteIngestJob;
	const tramiteId = String(params.overrideTramiteId || job.tramiteId || '').trim();
	if (!tramiteId) {
		throw new Error(`El trabajo ${jobId} no tiene expediente asignado.`);
	}

	const explicitRequisitoId = params.overrideRequisitoId || job.requisitoId;

	if (job.driveFileId) {
		const res = await processCompletedDriveUpload({
			db,
			tramiteId,
			jobId,
			driveFileId: job.driveFileId,
			driveWebViewLink: job.driveWebViewLink,
			fileName: job.fileName,
			explicitRequisitoId,
			actorEmail: params.actorEmail
		});
		return {
			ok: res.ok,
			jobStatus: res.jobStatus,
			tramiteId,
			driveWebViewLink: res.driveWebViewLink,
			driveFileName: res.driveFileName,
			matchedRequisitoId: res.matchedRequisitoId,
			iaResumen: res.iaResumen
		};
	}

	if (job.stagingPath) {
		if (!bucket) {
			const msg = 'Firebase Storage no configurado para leer staging.';
			await createOrUpdateIngestJob(db, jobId, { status: 'failed', tramiteId, errorMessage: msg });
			throw new Error(msg);
		}
		const rootFolderId = env.GOOGLE_DRIVE_TRAMITES_ROOT_FOLDER_ID?.trim();
		if (!rootFolderId) {
			const msg = 'Falta GOOGLE_DRIVE_TRAMITES_ROOT_FOLDER_ID en variables de entorno.';
			await createOrUpdateIngestJob(db, jobId, { status: 'failed', tramiteId, errorMessage: msg });
			throw new Error(msg);
		}

		await createOrUpdateIngestJob(db, jobId, {
			status: 'processing',
			tramiteId,
			...(explicitRequisitoId ? { requisitoId: explicitRequisitoId } : {}),
			errorMessage: ''
		});

		try {
			const tramiteRef = db.collection('tramites').doc(tramiteId);
			const tramiteSnap = await tramiteRef.get();
			if (!tramiteSnap.exists) {
				throw new Error(`Expediente ${tramiteId} no encontrado en Firestore.`);
			}
			const tramite = {
				id: tramiteSnap.id,
				...(tramiteSnap.data() as Omit<TramiteExpediente, 'id'>)
			};

			const accessToken = await getGoogleAccessToken(db);
			const folderNameSanitized = sanitizeDriveFolderName(tramite.folderName || tramite.id);
			const folder = await ensureTramiteDriveFolder(
				accessToken,
				rootFolderId,
				folderNameSanitized,
				tramite.driveFolderId
			);

			if (!tramite.driveFolderId || !tramite.driveFolderUrl) {
				await tramiteRef
					.set(
						{
							driveFolderId: folder.folderId,
							driveFolderUrl: folder.folderUrl,
							updatedAt: Date.now()
						},
						{ merge: true }
					)
					.catch(() => {});
			}

			const [downloadedBuf] = await bucket.file(job.stagingPath).download();
			const rawBytes = new Uint8Array(downloadedBuf);
			const mimeLower = String(job.mimeType || '').toLowerCase();
			const nameLower = String(job.fileName || '').toLowerCase();

			const isPdf = mimeLower === 'application/pdf' || nameLower.endsWith('.pdf');
			const isJpeg =
				mimeLower === 'image/jpeg' ||
				mimeLower === 'image/jpg' ||
				nameLower.endsWith('.jpg') ||
				nameLower.endsWith('.jpeg');
			const isPng = mimeLower === 'image/png' || nameLower.endsWith('.png');
			const isWebp = mimeLower === 'image/webp' || nameLower.endsWith('.webp');

			if (isWebp) {
				const safeWebpName = sanitizeStagingFilename(job.fileName || 'imagen.webp', 'webp');
				const uploadedWebp = await uploadBinaryToDriveMultipart(
					accessToken,
					folder.folderId,
					safeWebpName,
					'image/webp',
					rawBytes
				);

				const nowMs = Date.now();
				const existingDocs = Array.isArray(tramite.documentos) ? [...tramite.documentos] : [];
				existingDocs.unshift({
					nombre: uploadedWebp.name,
					tipo: explicitRequisitoId || 'Imagen WEBP',
					estatus: 'Archivado en Drive (revisión manual)',
					url: uploadedWebp.webViewLink
				});
				await tramiteRef.update({ documentos: existingDocs, updatedAt: nowMs });

				const bitEntry: TramiteBitacoraEntry = {
					id: `bit_auto_${jobId}`,
					tramiteId,
					canal: job.source === 'whatsapp' ? 'whatsapp' : job.source === 'gmail' ? 'gmail' : 'manual',
					direccion: 'inbound',
					autorNombre: job.senderInfo || 'Ingesta automática',
					autorRol: 'sistema',
					texto: `Imagen WEBP archivada en Google Drive (${uploadedWebp.name}) sin conversión PDF automática en servidor; revisar y asignar manualmente.`,
					timestampMs: nowMs,
					fechaIso: new Date(nowMs).toISOString(),
					archivoNombre: uploadedWebp.name,
					driveWebViewLink: uploadedWebp.webViewLink,
					esInterno: false
				};
				await tramiteRef.collection('bitacora').doc(bitEntry.id).set(bitEntry);

				await createOrUpdateIngestJob(db, jobId, {
					status: 'needs_review',
					tramiteId,
					driveFileId: uploadedWebp.id,
					driveWebViewLink: uploadedWebp.webViewLink,
					fileName: uploadedWebp.name,
					stagingPath: '',
					iaResumen:
						'Imagen WEBP archivada en Drive sin conversión PDF automática en servidor. Revisión manual recomendada.',
					errorMessage: ''
				});

				await bucket.file(job.stagingPath).delete({ ignoreNotFound: true }).catch(() => {});

				return {
					ok: true,
					jobStatus: 'needs_review',
					tramiteId,
					driveWebViewLink: uploadedWebp.webViewLink,
					driveFileName: uploadedWebp.name,
					matchedRequisitoId: null,
					iaResumen: 'Imagen WEBP archivada en Drive para revisión manual.'
				};
			}

			let pdfBytes: Uint8Array;
			if (isPdf) {
				pdfBytes = rawBytes;
			} else if (isJpeg) {
				pdfBytes = await convertImageBytesToLetterPdf(rawBytes, 'image/jpeg');
			} else if (isPng) {
				pdfBytes = await convertImageBytesToLetterPdf(rawBytes, 'image/png');
			} else {
				throw new Error(`Formato no soportado para conversión automática: ${job.mimeType || job.fileName}`);
			}

			const finalFileName = buildImmutableTramiteFilename(
				explicitRequisitoId || undefined,
				job.fileName || 'documento.pdf'
			);
			const uploadedPdf = await uploadPdfToDriveMultipart(
				accessToken,
				folder.folderId,
				finalFileName,
				pdfBytes
			);

			await createOrUpdateIngestJob(db, jobId, {
				driveFileId: uploadedPdf.id,
				driveWebViewLink: uploadedPdf.webViewLink,
				fileName: uploadedPdf.name,
				stagingPath: ''
			});

			const result = await processCompletedDriveUpload({
				db,
				tramiteId,
				jobId,
				driveFileId: uploadedPdf.id,
				driveWebViewLink: uploadedPdf.webViewLink,
				fileName: uploadedPdf.name,
				explicitRequisitoId,
				actorEmail: params.actorEmail
			});

			await bucket.file(job.stagingPath).delete({ ignoreNotFound: true }).catch(() => {});

			return {
				ok: result.ok,
				jobStatus: result.jobStatus,
				tramiteId,
				driveWebViewLink: result.driveWebViewLink,
				driveFileName: result.driveFileName,
				matchedRequisitoId: result.matchedRequisitoId,
				iaResumen: result.iaResumen
			};
		} catch (err) {
			const errorMessage = err instanceof Error ? err.message : String(err);
			await createOrUpdateIngestJob(db, jobId, {
				status: 'failed',
				tramiteId,
				errorMessage: errorMessage.slice(0, 400)
			});

			if (!(err instanceof GoogleOAuthInvalidGrantError)) {
				await sendPushoverAlert({
					title: 'ATAIR Trámites: Fallo procesando staging',
					message: `${job.fileName || jobId} en ${tramiteId}: ${errorMessage.slice(0, 180)}`,
					priority: 1,
					onlyPrimaryAdmin: true,
					url: 'https://atair.vercel.app/tramites',
					urlTitle: 'Abrir Monitor Trámites'
				}).catch(() => {});
			}

			throw err;
		}
	}

	// Trabajo de solo texto (ej. mensaje ambiguo asignado manualmente desde DLQ)
	const nowMs = Date.now();
	const bitDocId = `bit_dlq_${jobId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 72)}`;
	const bitEntry: TramiteBitacoraEntry = {
		id: bitDocId,
		tramiteId,
		canal: job.source === 'whatsapp' ? 'whatsapp' : job.source === 'gmail' ? 'gmail' : 'manual',
		direccion: 'inbound',
		autorNombre: job.senderInfo || 'Asignado desde Cola DLQ',
		autorRol: (job.senderRole as TramiteBitacoraEntry['autorRol']) || 'sistema',
		texto: job.rawText || job.iaResumen || `Elemento asignado manualmente: ${job.fileName}`,
		timestampMs: nowMs,
		fechaIso: new Date(nowMs).toISOString(),
		...(job.waConversationId ? { waConversationId: job.waConversationId } : {}),
		...(job.messageId ? { messageId: job.messageId } : {}),
		esInterno: false
	};
	await db.collection('tramites').doc(tramiteId).collection('bitacora').doc(bitEntry.id).set(bitEntry);

	await createOrUpdateIngestJob(db, jobId, {
		status: 'ok',
		tramiteId,
		errorMessage: ''
	});

	return {
		ok: true,
		jobStatus: 'ok',
		tramiteId,
		iaResumen: bitEntry.texto.slice(0, 180)
	};
}

export async function drainQueuedTramiteJobs(
	db: Firestore,
	bucket: Bucket | null,
	maxJobs = 4,
	deadlineMs?: number
): Promise<{ attempted: number; succeeded: number; failed: number }> {
	const snap = await db
		.collection(JOBS_COLLECTION)
		.where('status', '==', 'queued')
		.limit(maxJobs * 2)
		.get();

	let attempted = 0;
	let succeeded = 0;
	let failed = 0;

	for (const docSnap of snap.docs) {
		if (attempted >= maxJobs) break;
		if (deadlineMs && Date.now() >= deadlineMs - 5_000) break;

		const job = docSnap.data() as TramiteIngestJob;
		if (!job.tramiteId || (!job.stagingPath && !job.driveFileId)) continue;

		attempted += 1;
		try {
			await processStagedIngestJob({
				db,
				bucket,
				jobId: docSnap.id,
				actorEmail: 'cron_drain'
			});
			succeeded += 1;
		} catch (err) {
			failed += 1;
			console.warn(
				`[TramitesDrain] Fallo drenando job ${docSnap.id}:`,
				err instanceof Error ? err.message : err
			);
		}
	}

	return { attempted, succeeded, failed };
}

export async function triggerTramiteIngestWorker(baseUrl: string, jobId: string): Promise<void> {
	const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
	if (!cleanBase) return;

	const headers: Record<string, string> = {
		'Content-Type': 'application/json'
	};
	const internalSecret = (env.ATAIR_INTERNAL_API_SECRET || env.N8N_INTERNAL_SECRET || '').trim();
	const cronSecret = (env.CRON_SECRET || '').trim();
	if (internalSecret) headers['x-internal-secret'] = internalSecret;
	if (cronSecret) headers['x-cron-secret'] = cronSecret;

	try {
		const res = await fetch(`${cleanBase}/api/tramites/ingest/worker`, {
			method: 'POST',
			headers,
			body: JSON.stringify({ jobId }),
			signal: AbortSignal.timeout(55_000)
		});
		if (!res.ok) {
			console.warn(`[TramitesWorkerTrigger] jobId=${jobId} HTTP ${res.status}`);
		}
	} catch (err) {
		console.warn(
			`[TramitesWorkerTrigger] jobId=${jobId} error:`,
			err instanceof Error ? err.message : err
		);
	}
}
