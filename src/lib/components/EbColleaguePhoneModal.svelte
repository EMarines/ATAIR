<script lang="ts">
	import type { Property } from '$lib/types';
	import {
		resolveColleaguePhone,
		saveColleaguePhone,
		sendColleagueWhatsApp
	} from '$lib/functions/propertiesEB';
	import { ebColleaguesStore } from '$lib/stores/dataStore';
	import { notifications } from '$lib/stores/notificationStore';

	export let open = false;
	export let property: Partial<Property> | null = null;
	export let mode: 'wa1' | 'wa2' = 'wa1';
	export let onClose: () => void = () => {};
	export let onSent: (payload: { mode: 'wa1' | 'wa2'; phone: string; nowMs: number }) => void = () => {};

	let phoneInput = '';
	let saving = false;
	let lastPropId = '';

	$: if (open && property) {
		const id = String(property.public_id || property.id || '');
		if (id !== lastPropId) {
			lastPropId = id;
			phoneInput = resolveColleaguePhone(property, $ebColleaguesStore) || '';
		}
	}
	$: if (!open) {
		lastPropId = '';
	}

	async function handleSubmit() {
		if (!property || saving) return;
		saving = true;
		try {
			const { phone } = await saveColleaguePhone(property, phoneInput);
			const res = await sendColleagueWhatsApp(property, mode, phone);
			notifications.success(
				mode === 'wa1'
					? `📲 WhatsApp de autorización abierto para ${property.agencyName || 'colega'}.`
					: `📲 WhatsApp de reconfirmación (>30d) abierto.`,
				4500
			);
			onSent({ mode, phone, nowMs: res.nowMs });
			onClose();
		} catch (err: any) {
			notifications.error(err?.message || 'No se pudo guardar el teléfono o abrir WhatsApp.', 5000);
		} finally {
			saving = false;
		}
	}
</script>

{#if open && property}
	<div class="eb-modal-backdrop" on:click={onClose} role="presentation">
		<div
			class="eb-modal-card"
			on:click|stopPropagation
			on:keydown|stopPropagation
			role="dialog"
			aria-modal="true"
			aria-label="Teléfono del compañero EasyBroker"
		>
			<h3>
				{mode === 'wa1'
					? '📲 Pedir disponibilidad y autorización (WA 1)'
					: '🔄 Reconfirmar vigencia >30 días (WA 2)'}
			</h3>
			<p class="eb-modal-sub">
				<strong>{property.public_id || ''}</strong> · {property.title || 'Propiedad compartida'}
			</p>
			<div class="eb-modal-meta">
				<span>🏢 {property.agencyName || 'Inmobiliaria por confirmar'}</span>
				{#if property.agentName}
					<span>👤 {property.agentName}</span>
				{/if}
			</div>

			<label class="eb-modal-label" for="eb-colleague-phone">
				Teléfono WhatsApp del compañero (se guardará para futuras propiedades):
			</label>
			<input
				id="eb-colleague-phone"
				type="tel"
				class="eb-modal-input"
				placeholder="Ej. 614 123 4567"
				bind:value={phoneInput}
				on:keydown={(e) => e.key === 'Enter' && handleSubmit()}
			/>

			<div class="eb-modal-actions">
				<button type="button" class="eb-btn-cancel" disabled={saving} on:click={onClose}>
					Cancelar
				</button>
				<button type="button" class="eb-btn-send" disabled={saving} on:click={handleSubmit}>
					<i class="fa-brands fa-whatsapp"></i>
					{saving ? 'Guardando...' : 'Guardar y abrir WhatsApp'}
				</button>
			</div>
		</div>
	</div>
{/if}

<style>
	.eb-modal-backdrop {
		position: fixed;
		inset: 0;
		background: rgba(0, 0, 0, 0.72);
		display: flex;
		align-items: center;
		justify-content: center;
		z-index: 9999;
		padding: 1rem;
	}
	.eb-modal-card {
		background: #1e293b;
		color: #f8fafc;
		border: 1px solid rgba(148, 163, 184, 0.3);
		border-radius: 12px;
		padding: 1.25rem;
		width: 100%;
		max-width: 440px;
		box-shadow: 0 20px 50px rgba(0, 0, 0, 0.5);
	}
	h3 {
		margin: 0 0 0.4rem;
		font-size: 1.05rem;
	}
	.eb-modal-sub {
		margin: 0 0 0.6rem;
		font-size: 0.88rem;
		color: #cbd5e1;
	}
	.eb-modal-meta {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem;
		font-size: 0.82rem;
		color: #94a3b8;
		margin-bottom: 0.9rem;
	}
	.eb-modal-label {
		display: block;
		font-size: 0.82rem;
		color: #cbd5e1;
		margin-bottom: 0.35rem;
	}
	.eb-modal-input {
		width: 100%;
		padding: 0.6rem 0.75rem;
		border-radius: 8px;
		border: 1px solid #475569;
		background: #0f172a;
		color: #ffffff;
		font-size: 0.95rem;
		box-sizing: border-box;
		margin-bottom: 1rem;
	}
	.eb-modal-actions {
		display: flex;
		justify-content: flex-end;
		gap: 0.6rem;
	}
	.eb-btn-cancel {
		background: transparent;
		border: 1px solid #475569;
		color: #cbd5e1;
		padding: 0.5rem 0.9rem;
		border-radius: 8px;
		cursor: pointer;
	}
	.eb-btn-send {
		background: #16a34a;
		border: none;
		color: #ffffff;
		padding: 0.5rem 1rem;
		border-radius: 8px;
		font-weight: 600;
		cursor: pointer;
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
	}
	.eb-btn-send:hover:not(:disabled) {
		background: #15803d;
	}
	.eb-btn-send:disabled {
		opacity: 0.65;
		cursor: wait;
	}
</style>
