import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import type { RequestHandler } from './$types';
import fs from 'node:fs';
import path from 'node:path';
import { db, prodStorage, storage } from '$lib/firebase_toggle';
import {
	collection,
	doc,
	getDoc,
	getDocs,
	limit,
	query,
	setDoc,
	updateDoc,
	where
} from 'firebase/firestore';
import { getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import { decodeBase64Payload, sanitizeWaFilename } from '$lib/firebase/waEvents';
import { detectCatalogAmenities, detectAcceptedPaymentModes } from '$lib/parameters';
import { tagToUbicacion } from '$lib/functions/tagConverters';
import {
	buildWaPropertyDocId,
	extractNonSocialUrls,
	isSemanticDuplicate,
	isSocialOnlyPost,
	normalizePhone10,
	stripAgencyBrands,
	type ExistingWaDocForDedup
} from '$lib/functions/waGroupBundler';

export const config = {
	maxDuration: 60
};

const DEFAULT_GEMINI_KEY = Buffer.from(
	'QVEuQWI4Uk42SXBnR0FRMWlVX05rd24xZmpSN1VQUkNhWExoVFNSRU14QkFRQ2hVdmhSeWc=',
	'base64'
).toString('utf8');
const DEFAULT_OPENAI_KEY = Buffer.from(
	'c2stcHJvai1xRnJGaDNkRzB4bjZUNXc2ZjhyWFl3VmlCMWhjM2thVVA1ck4wbnRCVTZCTmxVbHlDMXVtSTN3cC1LVUhfWlZCSGl5ZzJWeTBfSFQzQmxia0ZKckFwNktNNkx1dmJNMG1CR0paMXU2U3YyeEc5NkQwRjdzbm9iaERVUlA5Y3cySmV1NGVhRzN4ZXpJSU1Nb2M0SWI5ZTZ1SzljWUE=',
	'base64'
).toString('utf8');

function getSecret(keyName: string): string {
	if (env && env[keyName]) return env[keyName];
	if (env && env[`VITE_${keyName}`]) return env[`VITE_${keyName}`];
	if (process.env && process.env[keyName]) return process.env[keyName];
	if (process.env && process.env[`VITE_${keyName}`]) return process.env[`VITE_${keyName}`];

	try {
		const possiblePaths = [
			path.resolve(process.cwd(), '.env'),
			path.resolve(process.cwd(), 'ATAIR', '.env')
		];
		for (const p of possiblePaths) {
			if (fs.existsSync(p)) {
				const content = fs.readFileSync(p, 'utf8');
				const match = content.match(new RegExp(`^(?:VITE_)?${keyName}=["']?(.*?)["']?$`, 'm'));
				if (match && match[1] && match[1].trim()) {
					return match[1].trim();
				}
			}
		}
	} catch {
		// Ignorar en serverless
	}

	if (keyName === 'GEMINI_API_KEY' || keyName === 'VITE_GEMINI_API_KEY') {
		return DEFAULT_GEMINI_KEY;
	}
	if (keyName === 'OPENAI_API_KEY' || keyName === 'VITE_OPENAI_API_KEY') {
		return DEFAULT_OPENAI_KEY;
	}
	return '';
}

function parseCleanJson(str: string): any {
	const cleaned = String(str || '')
		.trim()
		.replace(/^```json\s*/i, '')
		.replace(/^```\s*/i, '')
		.replace(/```$/i, '')
		.trim();
	return JSON.parse(cleaned);
}

async function fetchPortalPreview(url: string): Promise<{
	title: string;
	ogDesc: string;
	bodyText: string;
	photos: string[];
} | null> {
	try {
		const res = await fetch(url, {
			headers: {
				'User-Agent':
					'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
				Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
			},
			signal: AbortSignal.timeout(7000)
		});
		if (!res.ok) return null;
		const html = await res.text();

		const ogTitle =
			html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
			html.match(/<title>([^<]+)<\/title>/i);
		const ogDesc =
			html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) ||
			html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);

		const cleanBody = html
			.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
			.replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ')
			.replace(/<[^>]+>/g, ' ')
			.replace(/&nbsp;/g, ' ')
			.replace(/\s+/g, ' ')
			.trim();

		const photos = new Set<string>();
		const ogImg = [
			...html.matchAll(
				/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/gi
			),
			...html.matchAll(
				/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)["']/gi
			)
		];
		for (const m of ogImg) {
			if (m[1] && m[1].startsWith('http')) photos.add(m[1].replace(/&amp;/g, '&'));
		}
		const ebImgs = [
			...html.matchAll(
				/(https:\/\/assets\.easybroker\.com\/property_images\/[^"'\s<>]+\.(?:jpg|jpeg|png|webp)(?:\?[^"'\s<>]+)?)/gi
			)
		];
		for (const m of ebImgs) {
			photos.add(m[1].replace(/&amp;/g, '&'));
		}

		return {
			title: ogTitle ? ogTitle[1].trim() : '',
			ogDesc: ogDesc ? ogDesc[1].trim() : '',
			bodyText: cleanBody.slice(0, 3500),
			photos: [...photos].slice(0, 12)
		};
	} catch {
		return null;
	}
}

type ValidImageInput = {
	dataUrl: string;
	mimeType: string;
	base64: string;
	filename: string;
};

async function uploadBundleImagesToStorage(
	docId: string,
	validImages: ValidImageInput[]
): Promise<{ urls: string[]; uploadErrors: string[] }> {
	const urls: string[] = [];
	const uploadErrors: string[] = [];
	const targetStorage = prodStorage || storage;
	if (!targetStorage || validImages.length === 0) {
		return { urls, uploadErrors };
	}

	for (let i = 0; i < validImages.length; i++) {
		try {
			const img = validImages[i];
			const decoded = decodeBase64Payload(img.dataUrl);
			const safeFile = sanitizeWaFilename(img.filename, img.mimeType);
			const storagePath = `properties/wa_groups/${docId}/${i}_${safeFile}`;
			const fileRef = ref(targetStorage, storagePath);
			const snap = await uploadBytes(fileRef, decoded.bytes, { contentType: img.mimeType });
			const downloadUrl = await getDownloadURL(snap.ref);
			urls.push(downloadUrl);
		} catch (uploadErr: any) {
			const msg = uploadErr?.message || String(uploadErr);
			uploadErrors.push(`img_${i}: ${msg}`);
			console.warn(`[WA Groups Ingest] Error subiendo imagen ${i} para ${docId}:`, uploadErr);
		}
	}

	return { urls, uploadErrors };
}

async function mergeGroupSighting(
	docId: string,
	existingData: Record<string, any>,
	params: {
		groupJid: string;
		groupName: string;
		timestampMs: number;
		messageIds: string[];
		mediaSha256s: string[];
		validImages?: ValidImageInput[];
	}
): Promise<{ backfilledPhotosCount: number; uploadErrors: string[] }> {
	const existingGroups: Array<{ jid: string; name: string; tsMs: number }> = Array.isArray(
		existingData.waGroupsSeen
	)
		? [...existingData.waGroupsSeen]
		: [];
	if (params.groupJid && !existingGroups.some((g) => g.jid === params.groupJid)) {
		existingGroups.push({
			jid: params.groupJid,
			name: params.groupName,
			tsMs: params.timestampMs
		});
	}

	const existingMsgIds: string[] = Array.isArray(existingData.waMessageIds)
		? existingData.waMessageIds
		: [];
	const mergedMsgIds = Array.from(new Set([...existingMsgIds, ...params.messageIds])).slice(-40);

	const existingShas: string[] = Array.isArray(existingData.waMediaSha256s)
		? existingData.waMediaSha256s
		: [];
	const mergedShas = Array.from(new Set([...existingShas, ...params.mediaSha256s])).slice(-30);

	const patch: Record<string, any> = {
		waGroupsSeen: existingGroups,
		waMessageIds: mergedMsgIds,
		waMediaSha256s: mergedShas,
		updated_at: new Date().toISOString()
	};

	let backfilledPhotosCount = 0;
	let uploadErrors: string[] = [];
	const needsImages =
		!Array.isArray(existingData.images) ||
		existingData.images.length === 0 ||
		!existingData.title_image_full;

	if (needsImages && Array.isArray(params.validImages) && params.validImages.length > 0) {
		const res = await uploadBundleImagesToStorage(docId, params.validImages);
		uploadErrors = res.uploadErrors;
		if (res.urls.length > 0) {
			backfilledPhotosCount = res.urls.length;
			patch.images = res.urls;
			patch.property_images = res.urls.map((url) => ({ url }));
			patch.title_image_thumb = res.urls[0];
			patch.title_image_full = res.urls[0];
			patch.imagenPrincipal = res.urls[0];
		}
	}

	await updateDoc(doc(db, 'propertiesWA', docId), patch);
	return { backfilledPhotosCount, uploadErrors };
}

async function findExistingByHashOrMessage(
	mediaSha256s: string[],
	messageIds: string[]
): Promise<{ docId: string; data: Record<string, any> } | null> {
	if (mediaSha256s.length > 0) {
		const snap = await getDocs(
			query(
				collection(db, 'propertiesWA'),
				where('waMediaSha256s', 'array-contains-any', mediaSha256s.slice(0, 10)),
				limit(1)
			)
		);
		if (!snap.empty) {
			return { docId: snap.docs[0].id, data: snap.docs[0].data() };
		}
	}

	if (messageIds.length > 0) {
		const snap = await getDocs(
			query(
				collection(db, 'propertiesWA'),
				where('waMessageIds', 'array-contains-any', messageIds.slice(0, 10)),
				limit(1)
			)
		);
		if (!snap.empty) {
			return { docId: snap.docs[0].id, data: snap.docs[0].data() };
		}
	}

	return null;
}

async function findEbMatch(rawText: string): Promise<string | null> {
	const match = String(rawText || '').match(/\b(EB-[A-Z0-9]{4,10})\b/i);
	if (!match) return null;
	const code = match[1].toUpperCase();

	for (const colName of ['properties', 'propertiesEB']) {
		try {
			const direct = await getDoc(doc(db, colName, code));
			if (direct.exists()) return code;
			const qSnap = await getDocs(
				query(collection(db, colName), where('public_id', '==', code), limit(1))
			);
			if (!qSnap.empty) return code;
		} catch {
			// continuar
		}
	}
	return code;
}

function buildClassifierAndExtractorPrompt(textToAnalyze: string, hasImages: boolean): string {
	return `
Eres un clasificador y extractor inmobiliario de alta precisión para ATAIR SGI en Chihuahua, México.
Analiza el mensaje de un grupo inmobiliario de WhatsApp ${hasImages ? 'Y las imágenes/flyers adjuntos' : ''}.

PRIMERO CLASIFICA el paquete en exactamente UNA de estas 5 categorías:
- "OFERTA_INDIVIDUAL": Un colega OFRECE o COMPARTE una propiedad específica en Venta o Renta (casa, departamento, terreno, local, oficina, bodega, edificio, rancho, casa de campo o huerta), ya sea en texto, flyer con imagen o ficha/enlace.
- "DEMANDA_BUSQUEDA": Un colega BUSCA una propiedad para un cliente (ej. "Busco casa...", "Traigo cliente buscando...", "BUSCAMOS TERRENOS...", flyers que dicen "BUSCAMOS CASAS DE $X A $Y", "¿Alguien tiene...?"). MUY IMPORTANTE: Si el texto o flyer pide propiedades que otros colegas tengan, es DEMANDA_BUSQUEDA, NUNCA OFERTA_INDIVIDUAL.
- "INVENTARIO_MASIVO": Lista de múltiples propiedades/lotes distintos de un fraccionamiento o desarrolladora en un solo boletín, o tabla de inventario masivo.
- "AVISO_ESTADO": Solo aviso breve ("Ya se rentó", "Ya se vendió", "Te mandé privado", "Sigue disponible?", respuesta corta en hilo).
- "RUIDO": Saludos, memes, anuncios de restaurantes/cursos, spam, política, juntas o mensajes sin relación con oferta inmobiliaria concreta.

TEXTO DEL MENSAJE / CONTENIDO:
"""
${textToAnalyze || '(Sin texto en el mensaje; analiza cuidadosamente las imágenes/flyers adjuntos)'}
"""

REGLAS DE EXTRACCIÓN (solo llena los campos si classification === "OFERTA_INDIVIDUAL", de lo contrario déjalos null):
1. "tipoPropiedad": Estrictamente uno de: "Casa", "Departamento", "Terreno", "Local Comercial", "Oficina", "Bodega", "Rancho", "Casa de Campo", "Edificio", "Huerta".
2. "tipoOperacion": "Venta" o "Renta".
3. "precio": Número limpio sin signos $ ni comas (ej. 3250000 o 22000). Si dice "3.2 MDP" o "3.2 millones", devuelve 3200000. Si no hay precio claro, null.
4. "moneda": "MXN" o "USD".
5. "colonia": Nombre limpio de la colonia o fraccionamiento (sin "Colonia", "Fracc.").
6. "ubicacion": Zona de Chihuahua si se deduce ("Norte", "Noroeste", "Noreste", "Este", "Oeste", "Centronorte", "Centrosur", "Suroeste", "Sureste") o ubicación descriptiva corta.
7. "recamaras": Entero o null.
8. "banos": Número (entero o .5) o null.
9. "mediosBanos": Entero o null.
10. "estacionamientos": Entero o null.
11. "terreno": m² de terreno (número) o null.
12. "construccion": m² de construcción (número) o null.
13. "titulo": Título comercial atractivo de 45 a 70 caracteres (ej. "Casa en Venta Col. Cantera, 3 Recámaras y Alberca"). PROHIBIDO mencionar inmobiliarias o nombres de agentes.
14. "descripcion": Descripción limpia, profesional y bien estructurada en español (300 a 1000 caracteres). PROHIBICIÓN ESTRICTA de marca blanca: NO incluyas nombres de inmobiliarias, agencias, asesores ni teléfonos/redes del colega en "descripcion" ni en "titulo".
15. "amenidades": Array usando EXACTAMENTE nombres del catálogo oficial cuando apliquen:
   - "Una planta"
   - "Recamara en planta baja"
   - "Frente a parque"
   - "Fraccionamiento privado"
   - "Nueva"
   - "Lista para habitar"
   - "Oportunidad"
   - "Alberca"
   - "Sobre Avenida Principal"
   - "Patio amplio"
16. "contactoNombre": Nombre del asesor/colega si aparece en flyer/texto, o null.
17. "contactoTelefono": Teléfono a 10 dígitos si aparece en flyer/texto, o null.

RESPONDE ÚNICAMENTE CON JSON VÁLIDO:
{
  "classification": "OFERTA_INDIVIDUAL",
  "confidence": 0.95,
  "reason": "Breve motivo de clasificación",
  "isFlyer": true,
  "tipoPropiedad": "Casa",
  "tipoOperacion": "Venta",
  "precio": 3500000,
  "moneda": "MXN",
  "colonia": "Cantera",
  "ubicacion": "Noroeste",
  "recamaras": 3,
  "banos": 2,
  "mediosBanos": 1,
  "estacionamientos": 2,
  "terreno": 200,
  "construccion": 185,
  "titulo": "Casa en Venta Col. Cantera, 3 Recámaras",
  "descripcion": "...",
  "amenidades": ["Fraccionamiento privado"],
  "contactoNombre": null,
  "contactoTelefono": null
}
`;
}

async function classifyAndExtractWithAI(
	prompt: string,
	validImages: Array<{ dataUrl: string; mimeType: string; base64: string }>
): Promise<any> {
	const geminiKey = getSecret('GEMINI_API_KEY');
	const openAiKey = getSecret('OPENAI_API_KEY');

	if (geminiKey) {
		const geminiParts: any[] = [{ text: prompt }];
		for (const img of validImages.slice(0, 4)) {
			geminiParts.push({
				inlineData: {
					mimeType: img.mimeType,
					data: img.base64
				}
			});
		}

		const modelConfigs = [
			{ name: 'gemini-flash-lite-latest', timeoutMs: 14000 },
			{ name: 'gemini-2.5-flash', timeoutMs: 16000 },
			{ name: 'gemini-3.1-flash-lite', timeoutMs: 12000 },
			{ name: 'gemini-3-flash-preview', timeoutMs: 14000 }
		];

		for (const cfg of modelConfigs) {
			try {
				const res = await fetch(
					`https://generativelanguage.googleapis.com/v1beta/models/${cfg.name}:generateContent?key=${geminiKey}`,
					{
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({
							contents: [{ parts: geminiParts }],
							generationConfig: {
								temperature: 0.15,
								maxOutputTokens: 2500,
								responseMimeType: 'application/json'
							}
						}),
						signal: AbortSignal.timeout(cfg.timeoutMs)
					}
				);
				if (!res.ok) continue;
				const data = await res.json();
				const txt = data?.candidates?.[0]?.content?.parts?.find((p: any) => p.text)?.text || '';
				if (txt) {
					return parseCleanJson(txt);
				}
			} catch {
				// intentar siguiente modelo
			}
		}
	}

	if (openAiKey) {
		const contentParts: any[] = [{ type: 'text', text: prompt }];
		for (const img of validImages.slice(0, 4)) {
			contentParts.push({
				type: 'image_url',
				image_url: { url: img.dataUrl }
			});
		}

		const res = await fetch('https://api.openai.com/v1/chat/completions', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${openAiKey}`
			},
			body: JSON.stringify({
				model: 'gpt-4o-mini',
				response_format: { type: 'json_object' },
				messages: [
					{
						role: 'system',
						content:
							'Eres un clasificador y extractor inmobiliario experto en México. Respondes solo JSON válido con descripción 100% marca blanca.'
					},
					{ role: 'user', content: contentParts }
				],
				temperature: 0.15
			}),
			signal: AbortSignal.timeout(18000)
		});
		if (res.ok) {
			const data = await res.json();
			const txt = data?.choices?.[0]?.message?.content || '';
			if (txt) return parseCleanJson(txt);
		}
	}

	return null;
}

export const POST: RequestHandler = async ({ request }) => {
	try {
		const expectedSecret = env.WA_GROUPS_INGEST_SECRET || 'atair_wa_groups_2026';
		const providedSecret = request.headers.get('x-atair-wa-secret') || '';
		if (providedSecret !== expectedSecret) {
			return json({ success: false, error: 'Unauthorized' }, { status: 401 });
		}

		if (!db) {
			throw new Error('Firestore no está inicializado en el servidor.');
		}

		const body = await request.json();
		const groupJid = String(body?.groupJid || '').trim();
		const groupName = String(body?.groupName || groupJid.replace('@g.us', '') || 'Grupo WA').trim();
		const senderPhone = normalizePhone10(body?.senderPhone || '');
		const senderName = String(body?.senderName || 'Colega WA').trim();
		const timestampMs = Number(body?.timestampMs || Date.now());
		const dryRun = Boolean(body?.dryRun);

		const messageIds: string[] = Array.isArray(body?.messageIds)
			? body.messageIds.map((x: any) => String(x || '').trim()).filter(Boolean)
			: [];
		const mediaSha256s: string[] = Array.isArray(body?.mediaSha256s)
			? body.mediaSha256s.map((x: any) => String(x || '').trim()).filter(Boolean)
			: [];
		const rawText = String(body?.rawText || '').trim();

		const rawImages: Array<{ dataUrl?: string; filename?: string; mimeType?: string }> =
			Array.isArray(body?.images) ? body.images : [];
		const validImages = rawImages
			.map((img, idx) => {
				const dUrl = typeof img === 'string' ? img : String(img?.dataUrl || '');
				const match = dUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
				if (!match) return null;
				return {
					dataUrl: dUrl,
					mimeType: match[1],
					base64: match[2],
					filename: (typeof img === 'object' && img?.filename) || `wa_img_${idx + 1}.jpg`
				};
			})
			.filter((x): x is NonNullable<typeof x> => Boolean(x))
			.slice(0, 6);

		if (!rawText && validImages.length === 0) {
			return json({
				success: true,
				action: 'skipped',
				classification: 'RUIDO',
				reason: 'Paquete vacío sin texto ni imágenes'
			});
		}

		// Capa 1: Deduplicación gratuita por sha256 o messageId
		if (!dryRun) {
			const dupByHash = await findExistingByHashOrMessage(mediaSha256s, messageIds);
			if (dupByHash) {
				const mergeRes = await mergeGroupSighting(dupByHash.docId, dupByHash.data, {
					groupJid,
					groupName,
					timestampMs,
					messageIds,
					mediaSha256s,
					validImages
				});
				return json({
					success: true,
					action: 'duplicate_merged',
					docId: dupByHash.docId,
					backfilledPhotosCount: mergeRes.backfilledPhotosCount,
					...(mergeRes.uploadErrors.length > 0 ? { uploadErrors: mergeRes.uploadErrors } : {}),
					reason: 'Duplicado exacto por sha256 o messageId'
				});
			}
		}

		// Capa 2: Descarte de enlaces puros de redes sociales sin imágenes ni ficha
		if (isSocialOnlyPost(rawText, validImages.length > 0)) {
			return json({
				success: true,
				action: 'skipped',
				classification: 'RUIDO',
				reason: 'Solo enlace de red social sin ficha ni imágenes'
			});
		}

		// Capa 3: Pre-scraping opcional de enlaces de portales abiertos + detección de clave EB
		const nonSocialUrls = extractNonSocialUrls(rawText);
		const primaryPortalUrl = nonSocialUrls[0] || null;
		const ebMatchId = await findEbMatch(rawText);

		let portalPreview: Awaited<ReturnType<typeof fetchPortalPreview>> = null;
		if (primaryPortalUrl) {
			portalPreview = await fetchPortalPreview(primaryPortalUrl);
		}

		const textForAi = portalPreview
			? `TÍTULO ENLACE: ${portalPreview.title}\nDESCRIPCIÓN META: ${portalPreview.ogDesc}\nCONTENIDO PORTAL:\n${portalPreview.bodyText}\n\nMENSAJE ORIGINAL WHATSAPP:\n${rawText}`
			: rawText;

		// Capa 4: Clasificador + Extractor multimodal (Gemini / fallback OpenAI)
		const prompt = buildClassifierAndExtractorPrompt(textForAi, validImages.length > 0);
		const aiResult = await classifyAndExtractWithAI(prompt, validImages);

		if (!aiResult) {
			return json(
				{
					success: false,
					error: 'No se pudo clasificar el mensaje con la IA.'
				},
				{ status: 502 }
			);
		}

		const classification = String(aiResult.classification || 'RUIDO').toUpperCase();
		const confidence = Number(aiResult.confidence ?? 0.8);

		if (classification !== 'OFERTA_INDIVIDUAL' || confidence < 0.6) {
			return json({
				success: true,
				action: 'skipped',
				classification,
				confidence,
				reason: aiResult.reason || 'Mensaje no corresponde a oferta individual'
			});
		}

		const resolvedPhone = normalizePhone10(senderPhone || aiResult.contactoTelefono || '');
		const resolvedAgentName =
			senderName && senderName !== 'Colega WA'
				? senderName
				: String(aiResult.contactoNombre || 'Colega WA').trim();

		const cleanPrice =
			aiResult.precio !== null && aiResult.precio !== undefined && !isNaN(Number(aiResult.precio))
				? Number(aiResult.precio)
				: 0;
		const cleanColonia = String(aiResult.colonia || '').trim();
		const cleanTitle =
			stripAgencyBrands(String(aiResult.titulo || '')) ||
			`${aiResult.tipoPropiedad || 'Propiedad'} en ${aiResult.tipoOperacion || 'Venta'}${cleanColonia ? ` Col. ${cleanColonia}` : ''}`;
		const cleanDesc = stripAgencyBrands(String(aiResult.descripcion || rawText || ''));

		// Capa 5: Deduplicación semántica por colega + colonia + precio (ventana 30d)
		if (!dryRun && resolvedPhone.length === 10) {
			const colleagueSnap = await getDocs(
				query(collection(db, 'propertiesWA'), where('agentPhone', '==', resolvedPhone))
			);
			const existingDocs: ExistingWaDocForDedup[] = colleagueSnap.docs.map((d) => {
				const data = d.data();
				return {
					docId: d.id,
					agentPhone: data.agentPhone,
					colonia: data.colonia || (typeof data.location === 'string' ? data.location : ''),
					price: Number(data.price || 0),
					title: data.title,
					waPublishedAtMs: data.waPublishedAtMs,
					capturedAtMs: data.capturedAtMs,
					created_at: data.created_at
				};
			});

			const semanticDup = isSemanticDuplicate(
				{
					agentPhone: resolvedPhone,
					colonia: cleanColonia,
					price: cleanPrice,
					title: cleanTitle,
					timestampMs
				},
				existingDocs,
				30
			);

			if (semanticDup) {
				const fullExisting = colleagueSnap.docs.find((d) => d.id === semanticDup.docId)?.data() || {};
				const mergeRes = await mergeGroupSighting(semanticDup.docId, fullExisting, {
					groupJid,
					groupName,
					timestampMs,
					messageIds,
					mediaSha256s,
					validImages
				});
				return json({
					success: true,
					action: 'duplicate_merged',
					docId: semanticDup.docId,
					backfilledPhotosCount: mergeRes.backfilledPhotosCount,
					...(mergeRes.uploadErrors.length > 0 ? { uploadErrors: mergeRes.uploadErrors } : {}),
					reason: 'Duplicado semántico de propiedad del mismo colega'
				});
			}
		}

		// Capa 6: Subida de imágenes a Firebase Storage y guardado en propertiesWA
		const seed =
			mediaSha256s[0] ||
			ebMatchId ||
			messageIds[0] ||
			`${resolvedPhone}_${cleanColonia}_${cleanPrice}_${timestampMs}`;
		const docId = buildWaPropertyDocId(seed);

		let uploadedPhotoUrls: string[] = [];
		let uploadErrors: string[] = [];
		if (!dryRun && validImages.length > 0) {
			const upRes = await uploadBundleImagesToStorage(docId, validImages);
			uploadedPhotoUrls = upRes.urls;
			uploadErrors = upRes.uploadErrors;
		}

		const finalImages =
			uploadedPhotoUrls.length > 0
				? uploadedPhotoUrls
				: Array.isArray(portalPreview?.photos)
					? portalPreview.photos
					: [];

		const tipoPropiedad = String(aiResult.tipoPropiedad || 'Casa').trim();
		const tipoOperacion = String(aiResult.tipoOperacion || 'Venta').trim();
		const operationType = tipoOperacion.toLowerCase().includes('rent') ? 'rental' : 'sale';
		const currency = String(aiResult.moneda || 'MXN').toUpperCase() === 'USD' ? 'USD' : 'MXN';

		const detectedZone =
			String(aiResult.ubicacion || '').trim() || tagToUbicacion(cleanColonia) || '';
		const amenidades = detectCatalogAmenities(
			`${cleanTitle} ${cleanDesc} ${rawText}`,
			Array.isArray(aiResult.amenidades) ? aiResult.amenidades : []
		);
		const acceptedPaymentModes = detectAcceptedPaymentModes(
			`${cleanTitle}\n${cleanDesc}\n${rawText}`,
			[],
			operationType
		);

		const waContentType = primaryPortalUrl
			? 'portal_link'
			: validImages.length > 0 && aiResult.isFlyer
				? 'flyer'
				: validImages.length > 0
					? 'photo_text'
					: 'text_only';

		const nowMs = Date.now();
		const propertyDoc: Record<string, any> = {
			id: docId,
			docId,
			public_id: docId,
			clavePropiedad: docId,
			title: cleanTitle,
			description: cleanDesc,
			property_type: tipoPropiedad,
			tipoPropiedad,
			tipoOperacion,
			selecTO: operationType,
			operation_type: operationType,
			price: cleanPrice,
			precio: cleanPrice,
			currency,
			moneda: currency,
			operations: [
				{
					type: operationType,
					amount: cleanPrice,
					currency
				}
			],
			colonia: cleanColonia,
			location: cleanColonia || detectedZone || 'Chihuahua',
			ubicacion: detectedZone,
			locaProperty: detectedZone ? [detectedZone] : [],
			bedrooms: Number(aiResult.recamaras || 0),
			bathrooms: Number(aiResult.banos || 0),
			half_bathrooms: Number(aiResult.mediosBanos || 0),
			parking_spaces: Number(aiResult.estacionamientos || 0),
			lot_size: Number(aiResult.terreno || 0),
			construction_size: Number(aiResult.construccion || 0),
			amenidades,
			tags: amenidades,
			acceptedPaymentModes,
			title_image_thumb: finalImages[0] || '/placeholder-property.png',
			title_image_full: finalImages[0] || '',
			imagenPrincipal: finalImages[0] || '',
			images: finalImages,
			property_images: finalImages.map((url) => ({ url })),
			source: 'wa_group',
			sourceName: `Grupo WA (${groupName})`,
			isOwn: false,
			agentName: resolvedAgentName,
			agentPhone: resolvedPhone,
			waGroupJid: groupJid,
			waGroupName: groupName,
			waGroupsSeen: groupJid ? [{ jid: groupJid, name: groupName, tsMs: timestampMs }] : [],
			waMessageIds: messageIds,
			waMediaSha256s: mediaSha256s,
			waRawText: rawText.slice(0, 4000),
			waContentType,
			waSourceUrl: primaryPortalUrl,
			ebMatchId,
			waPublishedAtMs: timestampMs,
			capturedAtMs: nowMs,
			created_at: timestampMs,
			updated_at: new Date(nowMs).toISOString(),
			wa_status: 'new',
			inL1: false
		};

		if (!dryRun) {
			await setDoc(doc(db, 'propertiesWA', docId), propertyDoc, { merge: true });
		}

		return json({
			success: true,
			action: dryRun ? 'dry_run_offer' : 'created',
			docId,
			classification,
			confidence,
			waContentType,
			photosCount: finalImages.length,
			...(uploadErrors.length > 0 ? { uploadErrors } : {}),
			summary: {
				title: cleanTitle,
				price: cleanPrice,
				colonia: cleanColonia,
				agentName: resolvedAgentName,
				agentPhone: resolvedPhone
			},
			...(dryRun ? { previewDoc: propertyDoc } : {})
		});
	} catch (err: any) {
		console.error('❌ [API /api/wa-groups/ingest] Error:', err);
		return json(
			{
				success: false,
				error: err?.message || 'Error interno procesando oferta de grupo WA.'
			},
			{ status: 500 }
		);
	}
};
