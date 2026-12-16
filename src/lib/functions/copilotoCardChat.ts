import type { Binnacle, CopilotoTodoMeta } from '$lib/types';

export type CardChatRole = 'user' | 'assistant';

export interface CardChatHistoryMessage {
	role: CardChatRole;
	text: string;
}

export interface CardChatProposal {
	hasCardUpdate: boolean;
	action?: string;
	objective?: string;
	why?: string;
	recommendedExecution?: 'whatsapp' | 'call' | 'e3_form' | '';
	whatsappDraft?: string;
	suggestedStageChange?: 'NONE' | 'E2' | 'E3' | 'E4' | 'IN' | 'PAU' | '';
	coldStep?: 'step1_check' | 'step2_send_link' | 'post_step2_inactive' | '';
	includeBuscarLink?: boolean;
}

export interface CardChatResponse {
	reply: string;
	proposal: CardChatProposal;
	modelUsed?: string;
}

export interface BuildCardChatPromptInput {
	contactId: string;
	contact: Record<string, any> | null;
	binnacles: Binnacle[];
	currentCard: Partial<CopilotoTodoMeta>;
	history: CardChatHistoryMessage[];
	userMessage: string;
}

export function buildBuscarUrl(contactId: string): string {
	return `https://matchhome.vercel.app/buscar?c=${encodeURIComponent(String(contactId || '').trim())}`;
}

function formatChihuahuaTimestamp(tsMs: number): string {
	if (!tsMs || Number.isNaN(tsMs)) return 'Sin fecha';
	try {
		const parts = new Intl.DateTimeFormat('sv-SE', {
			timeZone: 'America/Chihuahua',
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			hour12: false
		}).formatToParts(new Date(tsMs));
		const get = (t: string) => parts.find((p) => p.type === t)?.value || '00';
		return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
	} catch {
		return new Date(tsMs).toISOString().slice(0, 16).replace('T', ' ');
	}
}

export function formatRecentBinnacles(binnacles: Binnacle[], limit = 30): string {
	if (!Array.isArray(binnacles) || binnacles.length === 0) {
		return 'Sin registros en bitácora.';
	}

	const sorted = [...binnacles]
		.sort((a, b) => (Number(b?.date) || 0) - (Number(a?.date) || 0))
		.slice(0, Math.max(1, limit))
		.reverse();

	return sorted
		.map((b) => {
			const dateStr = formatChihuahuaTimestamp(Number(b?.date) || 0);
			const dirLabel =
				b?.direction === 'inbound'
					? 'CLIENTE'
					: b?.direction === 'outbound'
						? 'ASESOR'
						: 'REGISTRO';
			const action = String(b?.action || '').trim();
			const rawComment = String(b?.comment || b?.summary || '').trim().replace(/\s+/g, ' ');
			const comment = rawComment.length > 320 ? `${rawComment.slice(0, 317)}...` : rawComment;
			return `- ${dateStr} [${dirLabel}] ${action}${comment ? ` ${comment}` : ''}`.trim();
		})
		.join('\n');
}

export const CARD_CHAT_RESPONSE_SCHEMA = {
	type: 'OBJECT',
	properties: {
		reply: {
			type: 'STRING',
			description: 'Respuesta breve, directa y práctica en español de México para Enrique.'
		},
		proposal: {
			type: 'OBJECT',
			properties: {
				hasCardUpdate: {
					type: 'BOOLEAN',
					description:
						'true solo si propones actualizar campos o borrador de la tarjeta; false si solo respondes una duda analítica.'
				},
				action: {
					type: 'STRING',
					description: 'Nueva acción sugerida corta para la tarjeta (vacío si no cambia).'
				},
				objective: {
					type: 'STRING',
					description: 'Nuevo objetivo concreto (vacío si no cambia).'
				},
				why: {
					type: 'STRING',
					description: 'Breve explicación basada en bitácora y criterio del asesor (vacío si no cambia).'
				},
				recommendedExecution: {
					type: 'STRING',
					enum: ['NONE', 'whatsapp', 'call', 'e3_form'],
					description: 'Canal recomendado si cambia; usa NONE si no aplica.'
				},
				whatsappDraft: {
					type: 'STRING',
					description: 'Nuevo borrador de WhatsApp listo para enviar (vacío si no cambia).'
				},
				suggestedStageChange: {
					type: 'STRING',
					enum: ['NONE', 'E2', 'E3', 'E4', 'IN', 'PAU'],
					description: 'Etapa sugerida de embudo para aprobar manualmente; usa NONE si no cambia.'
				},
				coldStep: {
					type: 'STRING',
					enum: ['NONE', 'step1_check', 'step2_send_link', 'post_step2_inactive'],
					description: 'Paso del flujo E3/búsqueda si aplica; usa NONE si no aplica.'
				},
				includeBuscarLink: {
					type: 'BOOLEAN',
					description: 'true solo si se debe incluir el link /buscar?c=... ahora mismo en whatsappDraft.'
				}
			},
			required: [
				'hasCardUpdate',
				'action',
				'objective',
				'why',
				'recommendedExecution',
				'whatsappDraft',
				'suggestedStageChange',
				'coldStep',
				'includeBuscarLink'
			]
		}
	},
	required: ['reply', 'proposal']
};

export function buildCardChatPrompt(input: BuildCardChatPromptInput): string {
	const { contactId, contact, binnacles, currentCard, history, userMessage } = input;
	const buscarUrl = String(currentCard?.e3FormUrl || '').trim() || buildBuscarUrl(contactId);

	const fullName =
		[contact?.name, contact?.lastname].filter(Boolean).join(' ').trim() ||
		String(currentCard?.fullName || 'Lead');
	const locations = Array.isArray(contact?.locaProperty)
		? contact.locaProperty.join(', ')
		: String(contact?.locaProperty || '');
	const sendedCount = Array.isArray(contact?.sendedProperties) ? contact.sendedProperties.length : 0;

	const profileLines = [
		`Nombre: ${fullName}`,
		`ID contacto: ${contactId}`,
		`Etapa en CRM: ${contact?.contactStage || contact?.stage || currentCard?.stage || 'N/D'}`,
		`Activo: ${contact?.isActive === false ? `NO (${contact?.inactiveReason || 'inactivo'})` : 'SÍ'}`,
		`Presupuesto: ${contact?.budget || 'N/D'}`,
		`Tipo propiedad / operación: ${contact?.selecTP || 'N/D'} / ${contact?.selecTO || contact?.typeOperation || 'N/D'}`,
		`Zonas / colonias: ${locations || 'N/D'}`,
		`Recámaras / Baños: ${contact?.numBeds || 'N/D'} / ${contact?.numBaths || 'N/D'}`,
		`Forma de pago: ${contact?.modePay || 'N/D'}`,
		`Propiedad de origen (propCont): ${contact?.propCont || 'N/D'}`,
		`Comentarios / Notas ficha: ${[contact?.comContact, contact?.notes].filter(Boolean).join(' | ') || 'N/D'}`,
		`Propiedades enviadas acumuladas: ${sendedCount}`
	].join('\n');

	const currentCardLines = [
		`Etapa tarjeta: ${currentCard?.stage || 'N/D'}`,
		`Acción actual: ${currentCard?.action || 'N/D'}`,
		`Objetivo actual: ${currentCard?.objective || 'N/D'}`,
		`Porqué actual: ${currentCard?.why || 'N/D'}`,
		`Ejecución recomendada: ${currentCard?.recommendedExecution || 'N/D'}`,
		`Etapa sugerida actual: ${currentCard?.suggestedStageChange || 'NONE'}`,
		`Paso frío / formulario actual (coldStep): ${currentCard?.coldStep || 'N/D'}`,
		`Links propiedades en tarjeta: ${Array.isArray(currentCard?.propertyLinks) && currentCard.propertyLinks.length > 0 ? currentCard.propertyLinks.join(', ') : 'Ninguno'}`,
		`Link formulario /buscar: ${buscarUrl}`,
		`Borrador WhatsApp actual:\n${currentCard?.whatsappDraft || '(vacío)'}`
	].join('\n');

	const recentHistory = Array.isArray(history) ? history.slice(-8) : [];
	const historyText =
		recentHistory.length > 0
			? recentHistory
					.map((m) => `${m.role === 'user' ? 'Enrique' : 'CIA'}: ${String(m.text || '').trim()}`)
					.join('\n')
			: 'Sin conversación previa en esta tarjeta.';

	return `Eres CIA (Copiloto IA de Enrique Marines en Match Home / ATAIR CRM, Chihuahua).
Enrique está viendo la tarjeta de tarea de este lead y te escribe para afinar la estrategia o cambiar el mensaje/acción de la tarjeta.

REGLAS ESTRICTAS DE OPERACIÓN:
1. NUNCA digas que ya guardaste cambios en la ficha del contacto, bitácora o etapa. Tú SOLO sugieres; Enrique aprobará si aplica el cambio a la tarjeta o ejecuta el envío.
2. Responde en español de México, tono cercano, práctico, directo y conciso.
3. Reglas del embudo ATAIR para E2 -> E3 y formulario de búsqueda (/buscar):
   - Paso 1 (coldStep="step1_check"): cuando el cliente NO ha confirmado todavía si quiere recibir el formulario de búsqueda (ej. tratarlo como E2 hacia E3 para preguntarle si quiere el form), redacta un WhatsApp corto y natural preguntándole si le gustaría recibir el enlace para definir lo que busca, SIN incluir URL/link (includeBuscarLink=false), salvo que Enrique pida explícitamente mandar el link ya mismo.
   - Paso 2 (coldStep="step2_send_link"): solo cuando el cliente ya aceptó o Enrique pide incluir el link ahora, pon includeBuscarLink=true e incluye literalmente ${buscarUrl}.
4. REGLA GLOBAL (CUALQUIER ETAPA): Si el cliente pidió bajar el ritmo, esperar o pausar ("ahorita no", "por ahora no", "más adelante"), NO incluyas links de propiedades ni /buscar (includeBuscarLink=false), y sugiere suggestedStageChange="PAU". Si ya compró/rentó, ya no busca o pidió no recibir mensajes, NO incluyas ningún link y sugiere suggestedStageChange="IN".
5. Si Enrique solo hace una pregunta analítica sin pedir cambios a la tarjeta, responde con claridad, pon proposal.hasCardUpdate=false, deja vacíos action/objective/why/whatsappDraft y usa "NONE" en recommendedExecution, suggestedStageChange y coldStep (y "NONE" en cualquiera de esos campos enum que no cambie).
6. Si Enrique pide cambiar el mensaje, la estrategia o la acción (ej. reenfocar el lead, redactar otro WhatsApp, pedir el form de búsqueda), pon proposal.hasCardUpdate=true y llena action, objective, why, recommendedExecution, whatsappDraft, suggestedStageChange y coldStep de forma coherente. En whatsappDraft no uses hashtags.

PERFIL DEL CONTACTO (SOLO LECTURA):
${profileLines}

BITÁCORA RECIENTE (CRONOLÓGICA):
${formatRecentBinnacles(binnacles, 30)}

ESTADO ACTUAL DE ESTA TARJETA:
${currentCardLines}

HISTORIAL DEL CHAT EN ESTA TARJETA:
${historyText}

MENSAJE ACTUAL DE ENRIQUE:
${String(userMessage || '').trim()}`;
}

const VALID_EXECS = new Set(['whatsapp', 'call', 'e3_form']);
const VALID_STAGES = new Set(['NONE', 'E2', 'E3', 'E4', 'IN', 'PAU']);
const VALID_COLD_STEPS = new Set(['step1_check', 'step2_send_link', 'post_step2_inactive']);

export function normalizeCardChatResponse(rawParsed: any, contactId: string): CardChatResponse {
	const reply = String(rawParsed?.reply || '').trim() || 'Listo, revisa la sugerencia propuesta.';
	const rawProposal = rawParsed?.proposal && typeof rawParsed.proposal === 'object' ? rawParsed.proposal : {};

	const action = String(rawProposal.action || '').trim();
	const objective = String(rawProposal.objective || '').trim();
	const why = String(rawProposal.why || '').trim();
	const rawExec = String(rawProposal.recommendedExecution || '').trim();
	const recommendedExecution = VALID_EXECS.has(rawExec)
		? (rawExec as CardChatProposal['recommendedExecution'])
		: '';
	const rawStage = String(rawProposal.suggestedStageChange || '').trim().toUpperCase();
	const suggestedStageChange = VALID_STAGES.has(rawStage)
		? (rawStage as CardChatProposal['suggestedStageChange'])
		: '';
	const rawColdStep = String(rawProposal.coldStep || '').trim();
	const coldStep = VALID_COLD_STEPS.has(rawColdStep)
		? (rawColdStep as CardChatProposal['coldStep'])
		: '';
	const includeBuscarLink = Boolean(rawProposal.includeBuscarLink);

	let whatsappDraft = String(rawProposal.whatsappDraft || '').trim();
	if (includeBuscarLink && whatsappDraft && !whatsappDraft.includes('matchhome.vercel.app/buscar')) {
		whatsappDraft = `${whatsappDraft}\n\n${buildBuscarUrl(contactId)}`;
	}

	const hasStageUpdate = Boolean(suggestedStageChange && suggestedStageChange !== 'NONE');
	const hasAnyField = Boolean(
		action ||
			objective ||
			why ||
			whatsappDraft ||
			recommendedExecution ||
			hasStageUpdate ||
			coldStep
	);

	const hasCardUpdate = Boolean(rawProposal.hasCardUpdate && hasAnyField);

	return {
		reply,
		proposal: {
			hasCardUpdate,
			action,
			objective,
			why,
			recommendedExecution,
			whatsappDraft,
			suggestedStageChange,
			coldStep,
			includeBuscarLink
		}
	};
}

export function applyProposalToCopilotoMeta(
	currentMeta: CopilotoTodoMeta,
	proposal: CardChatProposal
): CopilotoTodoMeta {
	const next: Record<string, any> = { ...currentMeta };

	if (proposal.action) next.action = proposal.action;
	if (proposal.objective) next.objective = proposal.objective;
	if (proposal.why) next.why = proposal.why;
	if (proposal.whatsappDraft) next.whatsappDraft = proposal.whatsappDraft;
	if (proposal.recommendedExecution) next.recommendedExecution = proposal.recommendedExecution;
	if (proposal.suggestedStageChange) next.suggestedStageChange = proposal.suggestedStageChange;
	if (proposal.coldStep) next.coldStep = proposal.coldStep;

	const switchesToE3Flow =
		proposal.recommendedExecution === 'e3_form' ||
		proposal.coldStep === 'step1_check' ||
		proposal.coldStep === 'step2_send_link' ||
		Boolean(proposal.includeBuscarLink);

	if (switchesToE3Flow) {
		next.e3FormUrl = String(currentMeta?.e3FormUrl || '').trim() || buildBuscarUrl(currentMeta.contactId);
		next.propertyIds = [];
		next.propertyLinks = [];
		next.e2Step = '';
	}

	const cleaned: Record<string, any> = {};
	for (const [key, value] of Object.entries(next)) {
		if (value !== undefined) {
			cleaned[key] = value;
		}
	}
	return cleaned as CopilotoTodoMeta;
}
