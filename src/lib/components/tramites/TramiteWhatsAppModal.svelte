<script lang="ts">
	import { createEventDispatcher } from 'svelte';
	import { getFirebaseAuthHeaders } from '$lib/firebase/authHeaders';
	import {
		buildTramiteWhatsAppDraft,
		buildWaMeUrl,
		type UnifiedWaWindow
	} from '$lib/tramites/tramitesAlertsAndWaUtils';
	import type { IntervinienteTramite, TramiteExpediente } from '$lib/tramites/tramiteTypes';

	export let open = false;
	export let tramite: TramiteExpediente | null = null;
	export let interviniente: IntervinienteTramite | null = null;
	export let requisitosPendientes: Array<{ concepto: string; parte: string }> = [];

	const dispatch = createEventDispatcher<{
		close: void;
		sent: { delivery: string; bitacoraId: string };
	}>();

	let messageText = '';
	let loadingWindow = false;
	let sending = false;
	let statusError = '';
	let statusOk = '';
	let waWindow: UnifiedWaWindow | null = null;
	let lastSessionKey = '';

	$: sessionKey = open && tramite && interviniente ? `${tramite.id}::${interviniente.id}` : '';
	$: if (sessionKey && sessionKey !== lastSessionKey) {
		lastSessionKey = sessionKey;
		initModal();
	} else if (!open && lastSessionKey) {
		lastSessionKey = '';
		statusError = '';
		statusOk = '';
	}

	$: waMeHref = interviniente?.telefono
		? buildWaMeUrl(interviniente.telefono, messageText)
		: '';

	async function initModal() {
		if (!tramite || !interviniente) return;
		statusError = '';
		statusOk = '';
		waWindow = null;
		messageText = buildTramiteWhatsAppDraft({
			tramite,
			interviniente,
			requisitosPendientes
		});

		loadingWindow = true;
		try {
			const headers = await getFirebaseAuthHeaders();
			const qs = new URLSearchParams({
				tramiteId: tramite.id,
				intervinienteId: interviniente.id
			});
			const res = await fetch(`/api/tramites/send-whatsapp?${qs.toString()}`, { headers });
			const data = await res.json().catch(() => ({}));
			if (res.ok && data.ok) {
				waWindow = data.window;
			} else {
				statusError = data.error || 'No se pudo consultar la ventana de 24h.';
			}
		} catch (err) {
			statusError = err instanceof Error ? err.message : String(err);
		} finally {
			loadingWindow = false;
		}
	}

	function handleKeydown(e: KeyboardEvent) {
		if (open && e.key === 'Escape') {
			dispatch('close');
		}
	}

	async function sendViaApi() {
		if (!tramite || !interviniente || !messageText.trim()) return;
		sending = true;
		statusError = '';
		statusOk = '';
		try {
			const headers = {
				...(await getFirebaseAuthHeaders()),
				'Content-Type': 'application/json'
			};
			const res = await fetch('/api/tramites/send-whatsapp', {
				method: 'POST',
				headers,
				body: JSON.stringify({
					tramiteId: tramite.id,
					intervinienteId: interviniente.id,
					text: messageText.trim(),
					mode: 'auto'
				})
			});
			const data = await res.json().catch(() => ({}));
			if (res.status === 409 && data.requiresWaMe) {
				waWindow = data.window || { open: false, expiresAtMs: null, conversationId: null, remainingMinutes: 0 };
				statusError = data.error || 'Ventana de 24h cerrada. Usa el botón de wa.me.';
				return;
			}
			if (!res.ok || !data.ok) {
				statusError = data.error || `Error enviando WhatsApp (${res.status})`;
				return;
			}
			statusOk = 'Mensaje enviado vía Zernio API y registrado en Bitácora.';
			dispatch('sent', { delivery: data.delivery, bitacoraId: data.bitacoraId });
		} catch (err) {
			statusError = err instanceof Error ? err.message : String(err);
		} finally {
			sending = false;
		}
	}

	async function logManualWaMe() {
		if (!tramite || !interviniente || !messageText.trim()) return;
		sending = true;
		statusError = '';
		statusOk = '';
		try {
			const headers = {
				...(await getFirebaseAuthHeaders()),
				'Content-Type': 'application/json'
			};
			const res = await fetch('/api/tramites/send-whatsapp', {
				method: 'POST',
				headers,
				body: JSON.stringify({
					tramiteId: tramite.id,
					intervinienteId: interviniente.id,
					text: messageText.trim(),
					mode: 'log_manual_wame'
				})
			});
			const data = await res.json().catch(() => ({}));
			if (!res.ok || !data.ok) {
				statusError = data.error || `Error registrando envío (${res.status})`;
				return;
			}
			statusOk = 'Envío manual registrado en la Bitácora del expediente.';
			dispatch('sent', { delivery: data.delivery, bitacoraId: data.bitacoraId });
		} catch (err) {
			statusError = err instanceof Error ? err.message : String(err);
		} finally {
			sending = false;
		}
	}
</script>

<svelte:window on:keydown={handleKeydown} />

{#if open && tramite && interviniente}
	<div class="wa-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="wa-modal-title">
		<div class="wa-modal-card">
			<div class="wa-modal-header">
				<div>
					<h3 id="wa-modal-title">💬 Seguimiento por WhatsApp</h3>
					<p class="wa-subtitle">
						{interviniente.nombre} · {interviniente.telefono || 'Sin teléfono'} ·
						<span>{tramite.folderName}</span>
					</p>
				</div>
				<button type="button" class="wa-close-btn" aria-label="Cerrar modal" on:click={() => dispatch('close')}>
					✕
				</button>
			</div>

			<div class="wa-window-row">
				{#if loadingWindow}
					<span class="wa-badge loading">Verificando ventana de 24h...</span>
				{:else if waWindow?.open}
					<span class="wa-badge open">
						🟢 Ventana 24h abierta ({Math.floor(waWindow.remainingMinutes / 60)}h {waWindow.remainingMinutes % 60}m restantes)
					</span>
				{:else}
					<span class="wa-badge closed">
						🟡 Ventana 24h cerrada — usa WhatsApp (wa.me) para envío manual seguro
					</span>
				{/if}
			</div>

			<label class="wa-label" for="wa-draft-textarea">Mensaje</label>
			<textarea
				id="wa-draft-textarea"
				rows="7"
				bind:value={messageText}
				disabled={sending}
				placeholder="Escribe el mensaje de seguimiento..."
			></textarea>

			{#if statusError}
				<div class="wa-alert error">{statusError}</div>
			{/if}
			{#if statusOk}
				<div class="wa-alert ok">{statusOk}</div>
			{/if}

			<div class="wa-actions">
				{#if waWindow?.open}
					<button
						type="button"
						class="wa-btn primary"
						disabled={sending || loadingWindow || !messageText.trim()}
						on:click={sendViaApi}
					>
						{sending ? 'Enviando...' : '📤 Enviar directo (Zernio API)'}
					</button>
				{/if}

				{#if waMeHref}
					<a
						class="wa-btn secondary"
						href={waMeHref}
						target="_blank"
						rel="noopener noreferrer"
					>
						💬 Abrir WhatsApp (wa.me)
					</a>
					<button
						type="button"
						class="wa-btn outline"
						disabled={sending || !messageText.trim()}
						on:click={logManualWaMe}
					>
						✅ Registrar envío en Bitácora
					</button>
				{/if}

				<button type="button" class="wa-btn ghost" on:click={() => dispatch('close')}>
					Cerrar
				</button>
			</div>
		</div>
	</div>
{/if}

<style>
	.wa-modal-backdrop {
		position: fixed;
		inset: 0;
		background: rgba(2, 6, 23, 0.72);
		backdrop-filter: blur(4px);
		display: flex;
		align-items: center;
		justify-content: center;
		z-index: 1200;
		padding: 1rem;
	}
	.wa-modal-card {
		width: 100%;
		max-width: 560px;
		background: var(--surface-2, #0f172a);
		border: 1px solid var(--border, rgba(148, 163, 184, 0.28));
		border-radius: 16px;
		padding: 1.25rem;
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		color: var(--text-1, #f8fafc);
		box-shadow: 0 24px 48px rgba(0, 0, 0, 0.45);
	}
	.wa-modal-header {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 0.75rem;
	}
	.wa-modal-header h3 {
		margin: 0;
		font-size: 1.05rem;
	}
	.wa-subtitle {
		margin: 0.2rem 0 0;
		font-size: 0.8rem;
		color: var(--text-muted, #94a3b8);
	}
	.wa-close-btn {
		background: transparent;
		border: 1px solid var(--border, rgba(148, 163, 184, 0.3));
		color: var(--text-1, #f8fafc);
		border-radius: 8px;
		padding: 0.25rem 0.55rem;
		cursor: pointer;
	}
	.wa-window-row {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
	}
	.wa-badge {
		font-size: 0.76rem;
		font-weight: 600;
		padding: 0.28rem 0.65rem;
		border-radius: 999px;
	}
	.wa-badge.open {
		background: rgba(16, 185, 129, 0.16);
		color: #34d399;
		border: 1px solid rgba(16, 185, 129, 0.35);
	}
	.wa-badge.closed {
		background: rgba(245, 158, 11, 0.14);
		color: #fbbf24;
		border: 1px solid rgba(245, 158, 11, 0.32);
	}
	.wa-badge.loading {
		background: rgba(56, 189, 248, 0.14);
		color: #38bdf8;
		border: 1px solid rgba(56, 189, 248, 0.3);
	}
	.wa-label {
		font-size: 0.76rem;
		font-weight: 600;
		color: var(--text-muted, #94a3b8);
	}
	textarea {
		width: 100%;
		border-radius: 10px;
		border: 1px solid var(--border, rgba(148, 163, 184, 0.3));
		background: var(--surface-1, #020617);
		color: var(--text-1, #f8fafc);
		padding: 0.65rem 0.8rem;
		font-family: inherit;
		font-size: 0.88rem;
		resize: vertical;
		box-sizing: border-box;
	}
	.wa-alert {
		font-size: 0.82rem;
		padding: 0.55rem 0.75rem;
		border-radius: 10px;
	}
	.wa-alert.error {
		background: rgba(239, 68, 68, 0.14);
		border: 1px solid rgba(239, 68, 68, 0.38);
		color: #fca5a5;
	}
	.wa-alert.ok {
		background: rgba(16, 185, 129, 0.14);
		border: 1px solid rgba(16, 185, 129, 0.38);
		color: #6ee7b7;
	}
	.wa-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		justify-content: flex-end;
		padding-top: 0.25rem;
	}
	.wa-btn {
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
		font-size: 0.82rem;
		font-weight: 600;
		padding: 0.5rem 0.85rem;
		border-radius: 9px;
		cursor: pointer;
		text-decoration: none;
		border: 1px solid transparent;
	}
	.wa-btn:disabled {
		opacity: 0.55;
		cursor: not-allowed;
	}
	.wa-btn.primary {
		background: #10b981;
		color: #022c22;
	}
	.wa-btn.secondary {
		background: rgba(37, 211, 102, 0.18);
		color: #4ade80;
		border-color: rgba(37, 211, 102, 0.4);
	}
	.wa-btn.outline {
		background: rgba(56, 189, 248, 0.12);
		color: #7dd3fc;
		border-color: rgba(56, 189, 248, 0.35);
	}
	.wa-btn.ghost {
		background: transparent;
		color: var(--text-muted, #94a3b8);
		border-color: var(--border, rgba(148, 163, 184, 0.25));
	}
</style>
