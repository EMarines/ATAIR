import { timingSafeEqual } from 'node:crypto';
import type { Contact, Property, WaEvent } from '$lib/types';
import { isAvailableProperty, isPaymentModeCompatible } from '$lib/functions/propertyMatching';

export type WaSendOrigin =
	| 'eva'
	| 'crm_manual'
	| 'crm_broadcast'
	| 'crm_welcome'
	| 'cia_assisted'
	| 'cia_autonomous';
export type WaSendMode = 'welcome' | 'broadcast' | 'manual' | 'eva';

export interface AuthorizedSender {
	authorized: true;
	isInternal: boolean;
	actorType: NonNullable<WaEvent['actorType']>;
	actorId: string;
	email?: string;
}

export interface UnauthorizedSender {
	authorized: false;
	status: 401 | 403 | 503;
	error: string;
}

export type AuthCheckResult = AuthorizedSender | UnauthorizedSender;

export interface DecodedFirebaseTokenLike {
	uid: string;
	email?: string;
	firebase?: {
		sign_in_provider?: string;
	};
}

function safeSecretEqual(a: string, b: string): boolean {
	if (!a || !b) return false;
	const bufA = Buffer.from(a, 'utf8');
	const bufB = Buffer.from(b, 'utf8');
	if (bufA.length !== bufB.length) return false;
	try {
		return timingSafeEqual(bufA, bufB);
	} catch {
		return false;
	}
}

export function parseAdminEmailAllowlist(raw: string | undefined): string[] {
	return String(raw || '')
		.split(/[,\s;]+/)
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);
}

/**
 * Valida la autorización para POST /api/whatsapp/send:
 * 1) `x-internal-secret` (n8n / Eva / servicios internos)
 * 2) `Authorization: Bearer <Firebase ID Token>` no anónimo + email dentro de `ATAIR_ADMIN_EMAILS`.
 */
export async function authorizeWhatsAppSendRequest(params: {
	internalSecretHeader: string | null | undefined;
	authorizationHeader: string | null | undefined;
	expectedInternalSecret: string | undefined;
	adminEmailsEnv: string | undefined;
	verifyIdToken: ((token: string) => Promise<DecodedFirebaseTokenLike>) | null;
}): Promise<AuthCheckResult> {
	const expectedInternal = params.expectedInternalSecret?.trim() || '';
	const providedInternal = params.internalSecretHeader?.trim() || '';

	if (expectedInternal && providedInternal && safeSecretEqual(providedInternal, expectedInternal)) {
		return {
			authorized: true,
			isInternal: true,
			actorType: 'agent',
			actorId: 'n8n_internal'
		};
	}

	const authHeader = params.authorizationHeader?.trim() || '';
	const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
	const idToken = bearerMatch?.[1]?.trim() || '';

	if (!idToken) {
		return {
			authorized: false,
			status: 401,
			error: 'No autorizado: inicia sesión con correo o Google en ATAIR para enviar WhatsApp.'
		};
	}

	if (!params.verifyIdToken) {
		return {
			authorized: false,
			status: 503,
			error: 'Firebase Admin Auth no configurado en el servidor.'
		};
	}

	const allowlist = parseAdminEmailAllowlist(params.adminEmailsEnv);
	if (allowlist.length === 0) {
		return {
			authorized: false,
			status: 503,
			error: 'Lista ATAIR_ADMIN_EMAILS no configurada en el servidor.'
		};
	}

	let decoded: DecodedFirebaseTokenLike;
	try {
		decoded = await params.verifyIdToken(idToken);
	} catch {
		return {
			authorized: false,
			status: 401,
			error: 'Sesión expirada o inválida. Vuelve a iniciar sesión en ATAIR.'
		};
	}

	const provider = decoded.firebase?.sign_in_provider || '';
	const email = String(decoded.email || '').trim().toLowerCase();

	if (provider === 'anonymous' || !email) {
		return {
			authorized: false,
			status: 403,
			error:
				'Acceso rápido anónimo no autorizado para enviar WhatsApp. Inicia sesión con correo o Google.'
		};
	}

	if (!allowlist.includes(email)) {
		return {
			authorized: false,
			status: 403,
			error: `La cuenta ${email} no está autorizada para enviar mensajes de WhatsApp.`
		};
	}

	return {
		authorized: true,
		isInternal: false,
		actorType: 'human',
		actorId: email,
		email
	};
}

/**
 * Normaliza teléfonos de México y E.164 (sin '+') para envío por Zernio/WhatsApp.
 */
export function formatPhoneForZernio(rawPhone: string): string {
	const digits = String(rawPhone || '').replace(/\D/g, '');
	if (digits.length === 10) {
		return `52${digits}`;
	}
	if (digits.length === 13 && digits.startsWith('521')) {
		return `52${digits.slice(3)}`;
	}
	return digits;
}

/**
 * Valida disponibilidad de propiedad y compatibilidad de forma de pago.
 * Regla ATAIR Connect: `needsConfirmation` advierte sin bloquear Eva/CRM.
 */
export function evaluatePropertySendGuards(
	property: Partial<Property> | any | null | undefined,
	contact: Partial<Contact> | any | null | undefined
): { allowed: boolean; error?: string; warning?: string } {
	if (!property) {
		return { allowed: true };
	}

	if (!isAvailableProperty(property)) {
		return {
			allowed: false,
			error: 'Envío bloqueado: la propiedad no está disponible (pausada, vendida, rentada, reservada o no publicada).'
		};
	}

	const paymentCheck = isPaymentModeCompatible(property, contact);
	if (!paymentCheck.compatible) {
		return {
			allowed: false,
			error: `Envío bloqueado: ${paymentCheck.reason}`
		};
	}

	if (paymentCheck.needsConfirmation) {
		return {
			allowed: true,
			warning: paymentCheck.reason
		};
	}

	return { allowed: true };
}

export function extractZernioMessageId(data: Record<string, any> | null | undefined): string | undefined {
	if (!data || typeof data !== 'object') return undefined;
	const candidate =
		data.platformMessageId ||
		data.message?.platformMessageId ||
		data.data?.platformMessageId ||
		data.wamid ||
		data.messageId ||
		data.externalMessageId ||
		data.message?.wamid ||
		data.message?.id ||
		data.data?.wamid ||
		data.data?.messageId ||
		data.data?.id ||
		data.messages?.[0]?.id ||
		data.id;
	const clean = String(candidate || '').trim();
	return clean || undefined;
}
