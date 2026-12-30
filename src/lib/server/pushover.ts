import { env } from '$env/dynamic/private';

export interface PushoverNotificationPayload {
	title: string;
	message: string;
	priority: -1 | 0 | 1 | 2;
	url?: string;
	urlTitle?: string;
	sound?: string;
	onlyPrimaryAdmin?: boolean;
}

export interface PushoverDispatchResult {
	sent: boolean;
	recipientsSent: number;
	skippedReason?: string;
}

function getPushoverRecipientKeys(onlyPrimaryAdmin = false): string[] {
	const rawList = [
		env.PUSHOVER_USER_ENRIQUE,
		env.PUSHOVER_USER_CLAUDIA,
		env.PUSHOVER_USER_KEYS
	]
		.filter(Boolean)
		.join(',');

	const allKeys = Array.from(
		new Set(
			rawList
				.split(/[,\s;]+/)
				.map((s) => s.trim())
				.filter(Boolean)
		)
	);

	if (onlyPrimaryAdmin) {
		const enriqueKey = env.PUSHOVER_USER_ENRIQUE?.trim();
		if (enriqueKey) return [enriqueKey];
		return allKeys.length > 0 ? [allKeys[0]] : [];
	}

	return allKeys;
}

/**
 * Envía alertas Pushover a Enrique y Claudia.
 * - Priority 0: aviso informativo normal.
 * - Priority 2 (Emergency): suena persistente cada 60s por hasta 10 min hasta ACK (para citas).
 */
export async function sendPushoverAlert(
	payload: PushoverNotificationPayload,
	fetchImpl: typeof fetch = fetch
): Promise<PushoverDispatchResult> {
	const token = env.PUSHOVER_APP_TOKEN?.trim();
	const users = getPushoverRecipientKeys(payload.onlyPrimaryAdmin);

	if (!token || users.length === 0) {
		return {
			sent: false,
			recipientsSent: 0,
			skippedReason: 'missing_pushover_credentials'
		};
	}

	let recipientsSent = 0;

	await Promise.allSettled(
		users.map(async (userKey) => {
			const body: Record<string, string | number> = {
				token,
				user: userKey,
				title: payload.title.slice(0, 120),
				message: payload.message.slice(0, 1024),
				priority: payload.priority
			};

			if (payload.url) {
				body.url = payload.url;
				body.url_title = payload.urlTitle || 'Abrir en ATAIR';
			}

			if (payload.priority === 2) {
				body.retry = 60;
				body.expire = 600;
				body.sound = payload.sound || 'persistent';
			} else if (payload.sound) {
				body.sound = payload.sound;
			}

			const res = await fetchImpl('https://api.pushover.net/1/messages.json', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(8_000)
			});

			if (res.ok) {
				recipientsSent += 1;
			}
		})
	);

	return {
		sent: recipientsSent > 0,
		recipientsSent
	};
}
