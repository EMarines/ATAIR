/**
 * Utilidades puras para ingesta documental (Drive + Gemini IA) y monitoreo de salud/DLQ.
 * Cero imports de `$app/*` o `$env/*` para pruebas unitarias directas en Node (`tsx`).
 */
import type { RegistroControlChecklist, TramiteExpediente } from './tramiteTypes';

export type IngestJobStatus =
	| 'queued'
	| 'processing'
	| 'ok'
	| 'needs_review'
	| 'failed'
	| 'dismissed';

export type IngestJobSource = 'manual' | 'whatsapp' | 'gmail';

export interface TramiteIngestJob {
	id: string;
	status: IngestJobStatus;
	source: IngestJobSource;
	tramiteId?: string;
	candidateTramiteIds?: string[];
	requisitoId?: string;
	fileName: string;
	mimeType: string;
	sizeBytes?: number;
	driveFileId?: string;
	driveWebViewLink?: string;
	stagingPath?: string;
	senderInfo?: string;
	errorMessage?: string;
	iaResumen?: string;
	iaConfianza?: number;
	matchedRequisitoId?: string | null;
	rawText?: string;
	waConversationId?: string;
	messageId?: string;
	gmailMessageId?: string;
	gmailAttachmentId?: string;
	senderEmail?: string;
	senderRole?: string;
	createdAt: number;
	updatedAt: number;
	createdBy?: string;
	dismissedBy?: string;
}

export type HealthComponentStatus = 'ok' | 'warning' | 'error' | 'not_configured' | 'idle';

export interface HealthComponentState {
	status: HealthComponentStatus;
	message?: string;
	updatedAt?: number;
}

export interface TramiteHealthSnapshot {
	driveOauth: HealthComponentState;
	gmailPoll: HealthComponentState;
	whatsappZernio: HealthComponentState;
	geminiIa: HealthComponentState;
	updatedAt: number;
}

export interface GeminiExtractionResult {
	matchedRequisitoId: string | null;
	confidence: number;
	fechaEmisionDocumento?: string;
	fechaVencimiento?: string;
	resumen: string;
	alertasCalidad: string[];
	datosExtraidos: Record<string, string>;
}

export interface DriveMergeMetadata {
	driveFileId: string;
	driveWebViewLink: string;
	driveFileName: string;
	skippedLargeFile?: boolean;
	skippedNoApiKey?: boolean;
}

export interface SafeIaMergeResult {
	matchedRequisitoId: string | null;
	checklistEntry: RegistroControlChecklist | null;
	vaultDocs: TramiteExpediente['documentos'];
	proposedDatos: Record<string, string>;
	bitacoraTexto: string;
}

export function isValidDriveResumableLocation(rawUrl: string): boolean {
	if (!rawUrl || typeof rawUrl !== 'string') return false;
	try {
		const parsed = new URL(rawUrl.trim());
		if (parsed.protocol !== 'https:') return false;
		const host = parsed.hostname.toLowerCase();
		return host === 'www.googleapis.com' || host.endsWith('.googleapis.com');
	} catch {
		return false;
	}
}

export function detectOAuthInvalidGrant(status: number, bodyText: string): boolean {
	if (status !== 400 && status !== 401) return false;
	return /invalid_grant|token has been expired or revoked/i.test(String(bodyText || ''));
}

export function buildGeminiExtractionPrompt(
	requisitos: Array<{ id: string; titulo: string; parte: string }>,
	datosKeys: string[]
): string {
	const reqLines =
		requisitos.length > 0
			? requisitos.map((r) => `- ${r.id} [${r.parte}]: ${r.titulo}`).join('\n')
			: '- (sin requisitos activos)';
	const keysText = datosKeys.length > 0 ? datosKeys.join(', ') : 'compradorCurp, compradorRfc, compradorNss, vendedorCurp, vendedorRfc, vendedorClabe, claveCatastral, folioReal';

	return [
		'Eres un auditor documental inmobiliario en Chihuahua, México.',
		'Analiza el PDF adjunto y devuelve ÚNICAMENTE un objeto JSON válido (sin markdown, sin texto extra) con esta estructura exacta:',
		'{',
		'  "matchedRequisitoId": "ID exacto del catálogo o null si no coincide con ninguno",',
		'  "confidence": 0.0,',
		'  "fechaEmisionDocumento": "YYYY-MM-DD o null",',
		'  "fechaVencimiento": "YYYY-MM-DD o null",',
		'  "resumen": "Resumen claro y breve en español de qué es el documento, titular y hallazgos clave (máx 220 caracteres)",',
		'  "alertasCalidad": ["Lista breve de alertas: borroso, cortado, vencido, sin firma, ilegible, etc. Vacía si está bien."],',
		'  "datosExtraidos": { "claveDato": "valor literal extraído" }',
		'}',
		'',
		'Reglas estrictas:',
		'1. matchedRequisitoId DEBE ser exactamente uno de los IDs listados abajo o null.',
		'2. confidence DEBE ser un número entre 0 y 1.',
		'3. Solo incluye fechas en formato estricto YYYY-MM-DD cuando estén claramente visibles.',
		'4. En datosExtraidos usa únicamente claves de esta lista cuando el valor sea legible y exacto:',
		keysText,
		'5. No inventes datos faltantes; omite claves que no aparezcan con claridad.',
		'',
		'Catálogo de requisitos documentales activos:',
		reqLines
	].join('\n');
}

function normalizeIsoDate(raw: unknown): string | undefined {
	if (typeof raw !== 'string') return undefined;
	const trimmed = raw.trim();
	return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : undefined;
}

export function parseGeminiExtractionJson(rawText: string): GeminiExtractionResult {
	const fallback: GeminiExtractionResult = {
		matchedRequisitoId: null,
		confidence: 0,
		resumen: 'No se pudo interpretar respuesta estructurada de IA',
		alertasCalidad: ['Respuesta IA no estructurada'],
		datosExtraidos: {}
	};

	if (!rawText || typeof rawText !== 'string') return fallback;

	let cleaned = rawText.trim();
	const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fenced?.[1]) {
		cleaned = fenced[1].trim();
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(cleaned);
	} catch {
		return fallback;
	}

	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return fallback;
	}

	const obj = parsed as Record<string, unknown>;
	const rawReqId = obj.matchedRequisitoId;
	const matchedRequisitoId =
		typeof rawReqId === 'string' && rawReqId.trim() && rawReqId.trim().toLowerCase() !== 'null'
			? rawReqId.trim()
			: null;

	const rawConf = typeof obj.confidence === 'number' ? obj.confidence : Number(obj.confidence);
	const confidence = Number.isFinite(rawConf) ? Math.min(1, Math.max(0, rawConf)) : 0;

	const fechaEmisionDocumento = normalizeIsoDate(obj.fechaEmisionDocumento);
	const fechaVencimiento = normalizeIsoDate(obj.fechaVencimiento);

	const resumen =
		typeof obj.resumen === 'string' && obj.resumen.trim()
			? obj.resumen.trim().slice(0, 320)
			: 'Documento procesado por IA';

	const alertasCalidad = Array.isArray(obj.alertasCalidad)
		? obj.alertasCalidad
				.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
				.map((a) => a.trim().slice(0, 180))
				.slice(0, 8)
		: [];

	const datosExtraidos: Record<string, string> = {};
	if (obj.datosExtraidos && typeof obj.datosExtraidos === 'object' && !Array.isArray(obj.datosExtraidos)) {
		for (const [key, val] of Object.entries(obj.datosExtraidos as Record<string, unknown>)) {
			const k = key.trim();
			if (!k) continue;
			if (typeof val === 'string' || typeof val === 'number') {
				const s = String(val).trim();
				if (s && s.toLowerCase() !== 'null' && s.toLowerCase() !== 'n/a') {
					datosExtraidos[k] = s;
				}
			}
		}
	}

	return {
		matchedRequisitoId,
		confidence,
		fechaEmisionDocumento,
		fechaVencimiento,
		resumen,
		alertasCalidad,
		datosExtraidos
	};
}

export function mergeIaExtractionSafe(
	tramite: TramiteExpediente,
	extraction: GeminiExtractionResult | null,
	driveMeta: DriveMergeMetadata,
	explicitRequisitoId?: string,
	todayIso?: string
): SafeIaMergeResult {
	const today = (todayIso || new Date().toISOString().slice(0, 10)).slice(0, 10);
	const targetReqId = explicitRequisitoId?.trim() || extraction?.matchedRequisitoId || null;

	const estatusBoveda = driveMeta.skippedLargeFile
		? 'Archivado en Drive (>25MB)'
		: driveMeta.skippedNoApiKey
			? 'Archivado en Drive (sin IA)'
			: 'Detectado por IA';

	const existingDocs = Array.isArray(tramite.documentos) ? [...tramite.documentos] : [];
	const docEntry = {
		nombre: driveMeta.driveFileName,
		tipo: targetReqId || 'Documento IA',
		estatus: estatusBoveda,
		url: driveMeta.driveWebViewLink
	};

	const idxExisting = existingDocs.findIndex(
		(d) => (driveMeta.driveWebViewLink && d.url === driveMeta.driveWebViewLink) || d.nombre === driveMeta.driveFileName
	);
	if (idxExisting >= 0) {
		existingDocs[idxExisting] = { ...existingDocs[idxExisting], ...docEntry };
	} else {
		existingDocs.unshift(docEntry);
	}

	// Nunca proponer sobrescribir datos ya capturados en el expediente
	const proposedDatos: Record<string, string> = {};
	const captured = tramite.datosCapturados || {};
	if (extraction?.datosExtraidos) {
		for (const [k, v] of Object.entries(extraction.datosExtraidos)) {
			const existingVal = captured[k];
			if (existingVal === undefined || existingVal === null || String(existingVal).trim() === '') {
				proposedDatos[k] = v;
			}
		}
	}

	let checklistEntry: RegistroControlChecklist | null = null;
	if (targetReqId) {
		const prev = tramite.controlChecklist?.[targetReqId];
		// Regla no destructiva: jamás degradar un estado ya validado o cotejado manualmente
		const preservedEstado =
			prev?.estado === 'validado_sistema' || prev?.estado === 'cotejado_admin'
				? prev.estado
				: 'detectado_ia';

		const nextProposed =
			Object.keys(proposedDatos).length > 0 ? proposedDatos : prev?.iaDatosExtraidos;

		checklistEntry = {
			...(prev || {}),
			estado: preservedEstado,
			actualizadoEn: today,
			driveFileId: driveMeta.driveFileId,
			driveWebViewLink: driveMeta.driveWebViewLink,
			driveFileName: driveMeta.driveFileName,
			archivoUrl: driveMeta.driveWebViewLink,
			archivoNombre: driveMeta.driveFileName,
			...(prev?.fechaEmisionDocumento || extraction?.fechaEmisionDocumento
				? { fechaEmisionDocumento: prev?.fechaEmisionDocumento || extraction?.fechaEmisionDocumento }
				: {}),
			...(prev?.fechaVencimiento || extraction?.fechaVencimiento
				? { fechaVencimiento: prev?.fechaVencimiento || extraction?.fechaVencimiento }
				: {}),
			iaResumen: driveMeta.skippedLargeFile
				? 'Archivo mayor a 25 MB: archivado en Drive para revisión manual.'
				: driveMeta.skippedNoApiKey
					? 'Archivo guardado en Drive (GEMINI_API_KEY pendiente de configurar).'
					: extraction?.resumen || prev?.iaResumen,
			iaConfianza: extraction ? extraction.confidence : prev?.iaConfianza,
			iaAlertas:
				extraction && extraction.alertasCalidad.length > 0
					? extraction.alertasCalidad
					: prev?.iaAlertas,
			...(nextProposed ? { iaDatosExtraidos: nextProposed } : {})
		};
	}

	const summaryPart = driveMeta.skippedLargeFile
		? 'Archivo >25 MB archivado en Google Drive; pendiente de revisión manual.'
		: driveMeta.skippedNoApiKey
			? 'Archivo archivado en Google Drive; análisis IA omitido por falta de API key.'
			: extraction?.resumen || 'Documento analizado y archivado en Google Drive.';

	const proposedCount = Object.keys(proposedDatos).length;
	const extraNote = proposedCount > 0 ? ` (${proposedCount} dato(s) sugerido(s) por IA para confirmar)` : '';
	const reqNote = targetReqId ? ` · Requisito: ${targetReqId}` : ' · Requisito sin asignar';

	const bitacoraTexto = `Archivo procesado: ${driveMeta.driveFileName}${reqNote}. ${summaryPart}${extraNote}`;

	return {
		matchedRequisitoId: targetReqId,
		checklistEntry,
		vaultDocs: existingDocs,
		proposedDatos,
		bitacoraTexto
	};
}
