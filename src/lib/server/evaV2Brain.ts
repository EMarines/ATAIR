import { env } from '$env/dynamic/private';
import type { Bucket } from '@google-cloud/storage';
import type { Contact, WaAttachment } from '$lib/types';
import {
	buildEvaV2AnalyzerPrompt,
	normalizeAudioMimeType,
	validateEvaReplySafety,
	type EvaExtractedProfile,
	type EvaIntent,
	type EvaTurnAnalysis,
	type EvaUrgency
} from '$lib/server/evaV2Core';

const MAX_AUDIO_CLIPS = 2;
const MAX_AUDIO_BYTES = 8 * 1024 * 1024; // 8 MB por nota de voz

const VALID_INTENTS = new Set<EvaIntent>([
	'general_inquiry',
	'property_inquiry',
	'search_options',
	'provide_criteria',
	'appointment_request',
	'price_negotiation',
	'legal_technical',
	'human_request_or_frustration',
	'stop',
	'pause'
]);

const VALID_APPT_CONF = new Set<'none' | 'tentative' | 'explicit'>(['none', 'tentative', 'explicit']);
const VALID_URGENCY = new Set<EvaUrgency>(['inmediata', '1_3_meses', '3_6_meses', 'explorando']);

export interface GeminiAudioClip {
	mimeType: string;
	base64: string;
	filename: string;
}

function getGeminiApiKey(): string {
	return (env.GEMINI_API_KEY || env.VITE_GEMINI_API_KEY || '').trim();
}

/**
 * Descarga hasta 2 notas de voz desde Admin Storage para pasarlas como inlineData a Gemini.
 * Nunca lanza excepción si falla un archivo para no frenar el turno de conversación.
 */
export async function loadAudioClipsForGemini(
	bucket: Bucket | null,
	attachments: WaAttachment[]
): Promise<GeminiAudioClip[]> {
	if (!bucket || !Array.isArray(attachments) || attachments.length === 0) return [];

	const clips: GeminiAudioClip[] = [];
	for (const att of attachments) {
		if (clips.length >= MAX_AUDIO_CLIPS) break;
		if (!att?.path) continue;
		const mime = normalizeAudioMimeType(att.mimeType);
		const isAudio = att.mediaType === 'audio' || Boolean(mime);
		if (!isAudio || !mime) continue;
		if (typeof att.sizeBytes === 'number' && att.sizeBytes > MAX_AUDIO_BYTES) continue;

		try {
			const [buf] = await bucket.file(att.path).download();
			if (!buf || buf.byteLength === 0 || buf.byteLength > MAX_AUDIO_BYTES) continue;
			clips.push({
				mimeType: mime,
				base64: buf.toString('base64'),
				filename: att.filename || `audio_${clips.length + 1}`
			});
		} catch (err) {
			console.warn('[Eva v2 Audio] Error descargando audio desde Storage:', err);
		}
	}

	return clips;
}

function stripJsonCodeFences(raw: string): string {
	const trimmed = String(raw || '').trim();
	const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
	return fenced ? fenced[1].trim() : trimmed;
}

function sanitizeExtractedProfile(raw: unknown): EvaExtractedProfile {
	if (!raw || typeof raw !== 'object') return {};
	const rec = raw as Record<string, unknown>;
	const op = rec.operation === 'sale' || rec.operation === 'rental' ? rec.operation : null;
	const toNum = (v: unknown): number | null => {
		if (typeof v === 'number' && Number.isFinite(v)) return v;
		if (typeof v === 'string' && v.trim()) {
			const parsed = Number(v.replace(/[$,\s]/g, ''));
			return Number.isFinite(parsed) ? parsed : null;
		}
		return null;
	};
	const toStrArr = (v: unknown): string[] =>
		Array.isArray(v)
			? v.map((item) => String(item || '').trim()).filter(Boolean)
			: [];

	const urgencyRaw = String(rec.urgency || '').trim().toLowerCase() as EvaUrgency;
	return {
		operation: op,
		propertyType: typeof rec.propertyType === 'string' ? rec.propertyType.trim() : null,
		zones: toStrArr(rec.zones),
		coloniaQuery: typeof rec.coloniaQuery === 'string' ? rec.coloniaQuery.trim() : null,
		budget: toNum(rec.budget),
		bedrooms: toNum(rec.bedrooms),
		bathrooms: toNum(rec.bathrooms),
		parking: toNum(rec.parking),
		paymentMode: typeof rec.paymentMode === 'string' ? rec.paymentMode.trim() : null,
		preApproved: typeof rec.preApproved === 'boolean' ? rec.preApproved : null,
		urgency: VALID_URGENCY.has(urgencyRaw) ? urgencyRaw : null,
		hasPropertyToSell: typeof rec.hasPropertyToSell === 'boolean' ? rec.hasPropertyToSell : null,
		amenities: toStrArr(rec.amenities)
	};
}

function extractGeminiText(data: Record<string, any>): string {
	const parts = data?.candidates?.[0]?.content?.parts;
	if (!Array.isArray(parts)) return '';
	return parts
		.filter((part: any) => part && part.thought !== true && typeof part.text === 'string')
		.map((part: any) => String(part.text))
		.join('')
		.trim();
}

function parseTurnAnalysisJson(rawText: string): EvaTurnAnalysis | null {
	try {
		const cleaned = stripJsonCodeFences(rawText);
		const firstBrace = cleaned.indexOf('{');
		const lastBrace = cleaned.lastIndexOf('}');
		const jsonCandidate =
			firstBrace !== -1 && lastBrace > firstBrace
				? cleaned.slice(firstBrace, lastBrace + 1)
				: cleaned;
		const parsed = JSON.parse(jsonCandidate) as Record<string, unknown>;
		const rawIntent = String(parsed.intent || '').trim() as EvaIntent;
		const intent: EvaIntent = VALID_INTENTS.has(rawIntent) ? rawIntent : 'general_inquiry';
		const rawConf = String(parsed.appointmentConfidence || 'none').trim() as
			| 'none'
			| 'tentative'
			| 'explicit';
		const appointmentConfidence = VALID_APPT_CONF.has(rawConf) ? rawConf : 'none';
		const mentioned =
			typeof parsed.mentionedPublicId === 'string' && parsed.mentionedPublicId.trim()
				? parsed.mentionedPublicId.trim().toUpperCase()
				: null;
		const audioTranscript =
			typeof parsed.audioTranscript === 'string' && parsed.audioTranscript.trim()
				? parsed.audioTranscript.trim()
				: null;

		return {
			intent,
			audioTranscript,
			mentionedPublicId: mentioned,
			needsInventorySearch: Boolean(parsed.needsInventorySearch),
			appointmentConfidence,
			extractedProfile: sanitizeExtractedProfile(parsed.extractedProfile)
		};
	} catch {
		return null;
	}
}

/**
 * Paso A de Eva v2: Extractor/Router JSON estricto con soporte multimodal para notas de voz.
 */
export async function analyzeLeadTurnWithGemini(params: {
	historyText: string;
	currentText: string;
	audioClips: GeminiAudioClip[];
	existingContact: Partial<Contact>;
	groundedPublicId?: string;
}): Promise<{ analysis: EvaTurnAnalysis | null; modelUsed: string }> {
	const apiKey = getGeminiApiKey();
	if (!apiKey) {
		return { analysis: null, modelUsed: 'analyzer_no_key' };
	}

	const hasAudio = params.audioClips.length > 0;
	const promptText = buildEvaV2AnalyzerPrompt({
		historyText: params.historyText,
		currentText: params.currentText,
		hasAudio,
		existingContact: params.existingContact,
		groundedPublicId: params.groundedPublicId
	});

	const parts: Array<Record<string, unknown>> = [{ text: promptText }];
	for (const clip of params.audioClips) {
		parts.push({
			inlineData: {
				mimeType: clip.mimeType,
				data: clip.base64
			}
		});
	}

	const models = hasAudio
		? ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite-preview']
		: ['gemini-3.1-flash-lite', 'gemini-3.1-flash-lite-preview', 'gemini-3.5-flash-lite'];
	const timeoutMs = hasAudio ? 14_000 : 10_000;

	for (const model of models) {
		try {
			const res = await fetch(
				`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						contents: [{ role: 'user', parts }],
						generationConfig: {
							temperature: 0.1,
							maxOutputTokens: 768,
							responseMimeType: 'application/json'
						}
					}),
					signal: AbortSignal.timeout(timeoutMs)
				}
			);
			if (!res.ok) {
				const errBody = await res.text().catch(() => '');
				console.warn(
					`[Eva v2 Analyzer] model=${model} HTTP=${res.status} body=${errBody.slice(0, 200)}`
				);
				continue;
			}
			const data = (await res.json()) as Record<string, any>;
			const text = extractGeminiText(data);
			if (!text) continue;
			const analysis = parseTurnAnalysisJson(text);
			if (analysis) {
				return { analysis, modelUsed: model };
			}
		} catch (err) {
			console.warn(
				`[Eva v2 Analyzer] model=${model} error=${err instanceof Error ? err.message : 'unknown'}`
			);
		}
	}

	return { analysis: null, modelUsed: 'analyzer_fallback' };
}

/**
 * Paso C de Eva v2: Redactor corto con neuroventas + guardia anti-alucinación de URLs/largo.
 */
export async function composeEvaV2ReplyWithGemini(params: {
	systemPrompt: string;
	userMessage: string;
	allowedUrls: string[];
	fallbackReply: string;
}): Promise<{ reply: string; modelUsed: string; safetyReason?: string }> {
	const apiKey = getGeminiApiKey();
	if (!apiKey) {
		return { reply: params.fallbackReply, modelUsed: 'fallback_no_key' };
	}

	const models = ['gemini-3.1-flash-lite', 'gemini-3.1-flash-lite-preview', 'gemini-3.5-flash-lite'];
	for (const model of models) {
		try {
			const res = await fetch(
				`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						systemInstruction: { parts: [{ text: params.systemPrompt }] },
						contents: [{ role: 'user', parts: [{ text: params.userMessage }] }],
						generationConfig: {
							temperature: 0.35,
							maxOutputTokens: 420
						}
					}),
					signal: AbortSignal.timeout(10_000)
				}
			);
			if (!res.ok) {
				const errBody = await res.text().catch(() => '');
				console.warn(
					`[Eva v2 Reply] model=${model} HTTP=${res.status} body=${errBody.slice(0, 200)}`
				);
				continue;
			}
			const data = (await res.json()) as Record<string, any>;
			const text = extractGeminiText(data);
			if (!text) continue;

			const safety = validateEvaReplySafety({
				reply: text,
				allowedUrls: params.allowedUrls
			});
			if (!safety.valid) {
				return {
					reply: params.fallbackReply,
					modelUsed: 'fallback_safety',
					safetyReason: safety.reason
				};
			}
			return { reply: text, modelUsed: model };
		} catch (err) {
			console.warn(
				`[Eva v2 Reply] model=${model} error=${err instanceof Error ? err.message : 'unknown'}`
			);
		}
	}

	return { reply: params.fallbackReply, modelUsed: 'fallback_error' };
}
