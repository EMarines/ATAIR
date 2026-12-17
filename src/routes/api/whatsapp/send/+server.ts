import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { sendZernioMessage } from '$lib/services/whatsapp';
import { getFirebaseAdmin } from '$lib/server/firebaseAdmin';
import {
	authorizeWhatsAppSendRequest,
	evaluatePropertySendGuards,
	formatPhoneForZernio,
	type WaSendMode,
	type WaSendOrigin
} from '$lib/server/waSendCore';
import { getProposalUrl, ensureContactInProposalUrl } from '$lib/functions/urlUtils';
import {
	isStage4ForBroadcast,
	isStage4Base,
	isWithinMaxAgeYears,
	isStage3Or4ForBroadcast
} from '$lib/functions/contactBadge';
import { capitalize } from '$lib/functions/capitalize';
import { formatZona } from '$lib/functions/tagConverters';

/**
 * Limpia saltos de línea, tabulaciones y espacios múltiples prohibidos por plantillas WhatsApp (#132018).
 */
function sanitizeParam(value: any, fallback: string): string {
	const cleaned = String(value ?? '')
		.replace(/[\r\n\t]+/g, ' ')
		.replace(/\s{2,}/g, ' ')
		.trim();
	return cleaned || fallback;
}

/**
 * Extrae una ubicación legible (Colonia o Zona) para la plantilla nuevo_inventario_match.
 */
function resolvePropertyLocation(property: any): string {
	if (!property) return 'tu zona de interés';

	let raw = '';
	if (typeof property.colonia === 'string' && property.colonia.trim()) {
		raw = property.colonia;
	} else if (typeof property.location === 'string' && property.location.trim()) {
		raw = property.location;
	} else if (property.location && typeof property.location.name === 'string') {
		raw = property.location.name;
	} else if (typeof property.ubicacion === 'string' && property.ubicacion.trim()) {
		raw = property.ubicacion;
	}

	const cleaned = raw
		.replace(/,?\s*Chihuahua,?\s*Chihuahua/gi, '')
		.replace(/,?\s*Chihuahua/gi, '')
		.replace(/^colonia\s+/i, '')
		.replace(/^col\.?\s+/i, '')
		.trim();

	if (cleaned) {
		return sanitizeParam(cleaned, 'tu zona de interés');
	}

	const zona = formatZona(property);
	if (zona) {
		return sanitizeParam(`Zona ${zona}`, 'tu zona de interés');
	}

	return 'Chihuahua';
}

function resolveSendOrigin(mode: WaSendMode, isInternal: boolean): WaSendOrigin {
	if (mode === 'eva' || isInternal) return 'eva';
	if (mode === 'broadcast') return 'crm_broadcast';
	if (mode === 'manual') return 'crm_manual';
	return 'crm_welcome';
}

export const POST: RequestHandler = async ({ request }) => {
	try {
		const admin = getFirebaseAdmin();
		const authCheck = await authorizeWhatsAppSendRequest({
			internalSecretHeader: request.headers.get('x-internal-secret'),
			authorizationHeader: request.headers.get('authorization'),
			expectedInternalSecret: env.ATAIR_INTERNAL_API_SECRET,
			adminEmailsEnv: env.ATAIR_ADMIN_EMAILS,
			verifyIdToken: admin ? (token) => admin.auth.verifyIdToken(token) : null
		});

		if ('status' in authCheck) {
			return json({ success: false, error: authCheck.error }, { status: authCheck.status });
		}

		const body = await request.json();
		const { contact, property, templateName, text, messageType } = body || {};
		const effectiveMode: WaSendMode = (body?.mode as WaSendMode) || 'welcome';

		if (!contact || !contact.telephon) {
			return json({ success: false, error: 'Falta el teléfono del contacto.' }, { status: 400 });
		}

		const template = templateName || env.TEMPLATE_NAME || 'nuevo_inventario_match';
		const warnings: string[] = [];

		// Candados unificados de propiedad (disponibilidad + compatibilidad de pago)
		// Nota: `needsConfirmation` advierte en `warnings` sin bloquear a Eva ni al CRM.
		if (property) {
			const guard = evaluatePropertySendGuards(property, contact);
			if (!guard.allowed) {
				return json({ success: false, error: guard.error }, { status: 403 });
			}
			if (guard.warning) {
				warnings.push(guard.warning);
			}
		}

		// Candado estricto de negocio para envíos masivos:
		// - Difusión de propiedades ('nuevo_inventario_match' / por defecto): SOLO Etapa 4 (E4) y alta <= 2 años
		// - Plantilla de reactivación E3 ('reactivacion_permiso_matchhome'): Etapa 3 o 4
		if (effectiveMode === 'broadcast') {
			const allowed =
				template === 'reactivacion_permiso_matchhome'
					? isStage3Or4ForBroadcast(contact)
					: isStage4ForBroadcast(contact);

			if (!allowed) {
				let errorReason =
					'Envío bloqueado por regla de negocio: la difusión masiva de propiedades por API solo está permitida para contactos activos en Etapa 4 (E4) con hasta 2 años de alta.';
				if (template === 'reactivacion_permiso_matchhome') {
					errorReason = 'Envío bloqueado: la reactivación solo aplica para Etapa 3 o Etapa 4.';
				} else if (isStage4Base(contact) && !isWithinMaxAgeYears(contact, 2)) {
					errorReason =
						'Envío bloqueado por regla de negocio: el contacto supera el límite máximo de 2 años desde su alta.';
				}
				return json({ success: false, error: errorReason }, { status: 403 });
			}
		}

		const to = formatPhoneForZernio(contact.telephon);
		if (to.length < 10) {
			return json(
				{ success: false, error: `Número telefónico inválido (${contact.telephon}).` },
				{ status: 400 }
			);
		}

		const origin = resolveSendOrigin(effectiveMode, authCheck.isInternal);
		const sendAsText = messageType === 'text' || (typeof text === 'string' && text.trim().length > 0);

		let result;
		if (sendAsText) {
			result = await sendZernioMessage({
				to,
				type: 'text',
				text: String(text || '').trim(),
				contactId: contact.id || null,
				conversationId: contact.waConversationId || null,
				origin,
				actorId: authCheck.actorId
			});
		} else {
			const rawFirstName = String(contact.name || 'Cliente').trim().split(/\s+/)[0] || 'Cliente';
			const firstName = sanitizeParam(capitalize(rawFirstName), 'Cliente');

			let lang = 'es_MX';
			let components: any[] = [];

			const isNewContact = (contact as any)?.isNew ?? !contact?.id;
			const contactIdentifier = isNewContact
				? contact?.name || contact?.id
				: contact?.id || contact?.name;

			const propertyLink = property?.public_id
				? getProposalUrl(property.public_id, contactIdentifier)
				: ensureContactInProposalUrl(contact?.publicUrl, contactIdentifier) ||
					'https://matchhome.vercel.app';

			if (template === 'hello_world') {
				lang = 'en_US';
				components = [];
			} else if (template === 'nuevo_inventario_match') {
				lang = 'es_MX';
				const locationText = resolvePropertyLocation(property);
				const priceNum = Number(property?.price || 0);
				const formattedPrice =
					priceNum > 0
						? `$${new Intl.NumberFormat('es-MX').format(priceNum)}`
						: 'precio de oportunidad';

				components = [
					{
						type: 'body',
						parameters: [
							{ type: 'text', text: firstName },
							{ type: 'text', text: locationText },
							{ type: 'text', text: sanitizeParam(formattedPrice, 'precio de oportunidad') },
							{ type: 'text', text: sanitizeParam(propertyLink, 'https://matchhome.vercel.app') }
						]
					}
				];
			} else if (template === 'reactivacion_permiso_matchhome') {
				lang = 'es_MX';
				const rawZone =
					Array.isArray(contact.locaProperty) && contact.locaProperty.length > 0
						? capitalize(String(contact.locaProperty[0]))
						: resolvePropertyLocation(property);

				components = [
					{
						type: 'body',
						parameters: [
							{ type: 'text', text: firstName },
							{ type: 'text', text: sanitizeParam(rawZone, 'Chihuahua') }
						]
					}
				];
			} else {
				lang = 'es_MX';
				components = [
					{
						type: 'body',
						parameters: [
							{ type: 'text', text: firstName },
							{
								type: 'text',
								text: sanitizeParam(property?.title || 'la propiedad', 'la propiedad')
							},
							{ type: 'text', text: sanitizeParam(propertyLink, 'https://matchhome.vercel.app') }
						]
					}
				];
			}

			result = await sendZernioMessage({
				to,
				type: 'template',
				templateName: template,
				languageCode: lang,
				components,
				contactId: contact.id || null,
				conversationId: contact.waConversationId || null,
				origin,
				actorId: authCheck.actorId
			});
		}

		// Bitácora auditable de salida en Firestore (invariante ATAIR)
		if (admin && contact.id) {
			const nowMs = Date.now();
			const binnacleId = result.wamid
				? `outbound_${result.wamid.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64)}`
				: `outbound_${nowMs}`;
			await admin.db
				.collection('contacts')
				.doc(contact.id)
				.collection('binnacles')
				.doc(binnacleId)
				.set(
					{
						date: nowMs,
						createdAt: nowMs,
						action: sendAsText ? 'whatsapp_outbound_text' : `whatsapp_outbound_${effectiveMode}`,
						comment: sendAsText
							? String(text || '').trim()
							: `Plantilla ${template}${property?.public_id ? ` (${property.public_id})` : ''}`,
						direction: 'outbound',
						channel: 'zernio_api',
						messageId: result.wamid ?? null,
						actorType: authCheck.actorType,
						actorId: authCheck.actorId,
						auditStatus: warnings.length > 0 ? 'needs_review' : 'ok',
						evidence: JSON.stringify({
							mode: effectiveMode,
							origin,
							wamid: result.wamid ?? null,
							warnings
						})
					},
					{ merge: true }
				)
				.catch((err) => console.warn('[API WhatsApp] Error escribiendo bitácora auditable:', err));
		}

		return json({
			success: true,
			mode: effectiveMode,
			template: sendAsText ? null : template,
			to,
			wamid: result.wamid ?? null,
			warnings,
			data: result.raw
		});
	} catch (error: any) {
		console.error('[API WhatsApp] Error:', error);
		return json(
			{ success: false, error: error?.message || 'Error interno al enviar WhatsApp.' },
			{ status: 500 }
		);
	}
};
