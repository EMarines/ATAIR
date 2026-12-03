import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import type { RequestHandler } from './$types';
import { db } from '$lib/firebase';
import { collection, doc, getDoc, getDocs, query, where } from 'firebase/firestore';
import type { Binnacle, CopilotoTodoMeta } from '$lib/types';
import {
	buildCardChatPrompt,
	CARD_CHAT_RESPONSE_SCHEMA,
	normalizeCardChatResponse,
	type CardChatHistoryMessage
} from '$lib/functions/copilotoCardChat';

export const config = {
	maxDuration: 60
};

function getGeminiApiKey(): string {
	return (
		env?.GEMINI_API_KEY ||
		env?.VITE_GEMINI_API_KEY ||
		process.env.GEMINI_API_KEY ||
		process.env.VITE_GEMINI_API_KEY ||
		''
	).trim();
}

function parseJsonSafe(rawText: string): any {
	const cleaned = String(rawText || '')
		.trim()
		.replace(/^```json\s*/i, '')
		.replace(/^```\s*/i, '')
		.replace(/```$/i, '')
		.trim();
	return JSON.parse(cleaned);
}

export const POST: RequestHandler = async ({ request, fetch }) => {
	try {
		const body = await request.json().catch(() => ({}));
		const contactId = String(body?.contactId || '').trim();
		const userMessage = String(body?.userMessage || '').trim();
		const currentCard = (body?.currentCard && typeof body.currentCard === 'object'
			? body.currentCard
			: {}) as Partial<CopilotoTodoMeta>;
		const rawHistory = Array.isArray(body?.history) ? body.history : [];
		const history: CardChatHistoryMessage[] = rawHistory
			.filter(
				(m: any) =>
					m &&
					(m.role === 'user' || m.role === 'assistant') &&
					typeof m.text === 'string' &&
					m.text.trim()
			)
			.map((m: any) => ({ role: m.role, text: m.text.trim() }));

		if (!contactId || !userMessage) {
			return json(
				{ success: false, error: 'Faltan contactId o userMessage.' },
				{ status: 400 }
			);
		}

		const apiKey = getGeminiApiKey();
		if (!apiKey) {
			return json(
				{ success: false, error: 'GEMINI_API_KEY no configurada en el servidor.' },
				{ status: 500 }
			);
		}

		let contact: Record<string, any> | null = null;
		let binnacles: Binnacle[] = [];

		try {
			const contactSnap = await getDoc(doc(db, 'contacts', contactId));
			if (contactSnap.exists()) {
				contact = { id: contactSnap.id, ...contactSnap.data() };
			}
		} catch (contactErr) {
			console.warn(`[Copiloto CardChat] Error leyendo contacto ${contactId}:`, contactErr);
		}

		try {
			const binnSnap = await getDocs(
				query(collection(db, 'binnacles'), where('to', '==', contactId))
			);
			binnacles = binnSnap.docs.map((docSnap) => ({
				id: docSnap.id,
				...(docSnap.data() as Record<string, any>)
			})) as Binnacle[];
		} catch (binnErr) {
			console.warn(`[Copiloto CardChat] Error leyendo bitácora de ${contactId}:`, binnErr);
		}

		const prompt = buildCardChatPrompt({
			contactId,
			contact,
			binnacles,
			currentCard,
			history,
			userMessage
		});

		const modelConfigs = [
			{ name: 'gemini-3.1-flash-lite', thinkingZero: true },
			{ name: 'gemini-3-flash-preview', thinkingZero: true },
			{ name: 'gemini-2.5-flash', thinkingZero: true }
		];

		let lastErrorMsg = 'Ningún modelo respondió con JSON válido.';

		for (const model of modelConfigs) {
			try {
				const genConfig: Record<string, any> = {
					temperature: 0.4,
					maxOutputTokens: 900,
					responseMimeType: 'application/json',
					responseSchema: CARD_CHAT_RESPONSE_SCHEMA
				};
				if (model.thinkingZero) {
					genConfig.thinkingConfig = { thinkingBudget: 0 };
				}

				const response = await fetch(
					`https://generativelanguage.googleapis.com/v1beta/models/${model.name}:generateContent?key=${apiKey}`,
					{
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({
							contents: [{ parts: [{ text: prompt }] }],
							generationConfig: genConfig
						}),
						signal: AbortSignal.timeout(15000)
					}
				);

				if (!response.ok) {
					const errBody = await response.text().catch(() => '');
					lastErrorMsg = `${model.name} HTTP ${response.status}: ${errBody.slice(0, 180)}`;
					console.warn(`[Copiloto CardChat] ${lastErrorMsg}`);
					continue;
				}

				const data = await response.json();
				const rawText = data?.candidates?.[0]?.content?.parts?.find((p: any) => p?.text)?.text || '';
				if (!rawText) {
					lastErrorMsg = `${model.name} devolvió respuesta vacía.`;
					console.warn(`[Copiloto CardChat] ${lastErrorMsg}`);
					continue;
				}

				const parsed = parseJsonSafe(rawText);
				const normalized = normalizeCardChatResponse(parsed, contactId);

				return json({
					success: true,
					reply: normalized.reply,
					proposal: normalized.proposal,
					modelUsed: model.name
				});
			} catch (modelErr: any) {
				lastErrorMsg = `${model.name}: ${modelErr?.message || modelErr}`;
				console.warn(`[Copiloto CardChat] Error en ${lastErrorMsg}`);
			}
		}

		return json(
			{
				success: false,
				error: `No se pudo obtener respuesta de CIA (${lastErrorMsg}).`
			},
			{ status: 502 }
		);
	} catch (error: any) {
		console.error('[Copiloto CardChat] Error interno:', error);
		return json(
			{
				success: false,
				error: error?.message || 'Error interno en el chat con CIA.'
			},
			{ status: 500 }
		);
	}
};
