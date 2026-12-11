<script lang="ts">
	import type { WaGroupConfigItem } from '$lib/types';
	import { waGroupSettingsStore } from '$lib/stores/dataStore';
	import { saveWaGroupSettings } from '$lib/functions/propertiesWA';
	import { notifications } from '$lib/stores/notificationStore';

	export let open = false;
	export let onClose: () => void = () => {};
	export let onSaved: () => void = () => {};

	let loading = false;
	let saving = false;
	let loadError = '';
	let searchQuery = '';
	let groups: WaGroupConfigItem[] = [];
	let lookbackDays = 2;
	let wasOpen = false;

	$: if (open && !wasOpen) {
		wasOpen = true;
		initAndLoad();
	}
	$: if (!open && wasOpen) {
		wasOpen = false;
	}

	async function initAndLoad() {
		loading = true;
		loadError = '';
		const currentSettings = $waGroupSettingsStore;
		lookbackDays = Number(currentSettings?.lookbackDays || 2);

		const savedMap = new Map<string, WaGroupConfigItem>();
		for (const item of currentSettings?.enabledGroups || []) {
			if (item?.jid) savedMap.set(item.jid, item);
		}

		try {
			const res = await fetch('/api/wa-groups/list');
			const data = await res.json().catch(() => ({}));
			if (!res.ok || !data?.success) {
				throw new Error(data?.error || `Error consultando grupos (${res.status})`);
			}

			const merged = new Map<string, WaGroupConfigItem>();
			for (const g of data.groups || []) {
				const prev = savedMap.get(g.jid);
				merged.set(g.jid, {
					jid: g.jid,
					name: g.name || prev?.name || g.jid,
					enabled: Boolean(prev?.enabled),
					participantCount: Number(g.participantCount || prev?.participantCount || 0),
					lastMessageTime: g.lastMessageTime || prev?.lastMessageTime || undefined,
					lastProcessedTsMs: prev?.lastProcessedTsMs
				});
			}

			// Conservar grupos previamente guardados aunque GOWA no los devuelva en esta lectura
			for (const [jid, prev] of savedMap.entries()) {
				if (!merged.has(jid)) {
					merged.set(jid, prev);
				}
			}

			groups = Array.from(merged.values());
		} catch (err: any) {
			loadError = err?.message || 'No se pudieron cargar los grupos desde GOWA.';
			groups = Array.from(savedMap.values());
		} finally {
			loading = false;
		}
	}

	$: filteredGroups = groups.filter((g) => {
		const q = searchQuery
			.trim()
			.toLowerCase()
			.normalize('NFD')
			.replace(/[\u0300-\u036f]/g, '');
		if (!q) return true;
		const hay = `${g.name || ''} ${g.jid || ''}`
			.toLowerCase()
			.normalize('NFD')
			.replace(/[\u0300-\u036f]/g, '');
		return hay.includes(q);
	});

	$: enabledCount = groups.filter((g) => g.enabled).length;

	function toggleGroup(jid: string) {
		groups = groups.map((g) => (g.jid === jid ? { ...g, enabled: !g.enabled } : g));
	}

	function formatTime(raw?: string): string {
		if (!raw) return '';
		const d = new Date(raw);
		if (isNaN(d.getTime())) return '';
		return d.toLocaleDateString('es-MX', { day: '2-digit', month: 'short' });
	}

	async function handleSave() {
		if (saving) return;
		saving = true;
		try {
			await saveWaGroupSettings({
				enabledGroups: groups,
				lookbackDays: Number(lookbackDays || 2)
			});
			notifications.success(
				`✅ Configuración guardada (${enabledCount} grupo${enabledCount === 1 ? '' : 's'} habilitado${enabledCount === 1 ? '' : 's'}).`,
				4000
			);
			onSaved();
			onClose();
		} catch (err: any) {
			notifications.error(err?.message || 'No se pudo guardar la configuración.', 5000);
		} finally {
			saving = false;
		}
	}
</script>

{#if open}
	<div class="wa-modal-backdrop" on:click={onClose} role="presentation">
		<div
			class="wa-modal-card"
			on:click|stopPropagation
			on:keydown|stopPropagation
			role="dialog"
			aria-modal="true"
			aria-label="Configurar Grupos de WhatsApp"
		>
			<div class="wa-modal-head">
				<div>
					<h3>⚙️ Configurar Grupos de WhatsApp (L2)</h3>
					<p class="wa-modal-sub">
						Selecciona únicamente las bolsas inmobiliarias para evitar ruido de grupos personales.
					</p>
				</div>
				<button type="button" class="wa-close-x" on:click={onClose} aria-label="Cerrar">✕</button>
			</div>

			<div class="wa-modal-controls">
				<input
					type="search"
					class="wa-search-input"
					placeholder="Buscar grupo por nombre..."
					bind:value={searchQuery}
				/>
				<label class="wa-lookback-label">
					Ventana inicial:
					<select bind:value={lookbackDays} class="wa-lookback-select">
						<option value={1}>1 día</option>
						<option value={2}>2 días</option>
						<option value={7}>7 días</option>
						<option value={14}>14 días</option>
					</select>
				</label>
			</div>

			{#if loadError}
				<div class="wa-error-box">⚠️ {loadError}</div>
			{/if}

			<div class="wa-groups-list">
				{#if loading}
					<div class="wa-list-empty">Cargando grupos desde GOWA...</div>
				{:else if filteredGroups.length === 0}
					<div class="wa-list-empty">
						No se encontraron grupos{searchQuery ? ' con ese filtro' : ''}.
					</div>
				{:else}
					{#each filteredGroups as grp (grp.jid)}
						<label class="wa-group-row" class:is-checked={grp.enabled}>
							<input
								type="checkbox"
								checked={grp.enabled}
								on:change={() => toggleGroup(grp.jid)}
							/>
							<div class="wa-group-info">
								<span class="wa-group-name">{grp.name}</span>
								<span class="wa-group-meta">
									{grp.participantCount ? `${grp.participantCount} miembros` : grp.jid}
									{#if grp.lastMessageTime}
										· Activo {formatTime(grp.lastMessageTime)}
									{/if}
								</span>
							</div>
						</label>
					{/each}
				{/if}
			</div>

			<div class="wa-modal-footer">
				<span class="wa-selected-count">
					<strong>{enabledCount}</strong> grupo{enabledCount === 1 ? '' : 's'} seleccionado{enabledCount === 1 ? '' : 's'}
				</span>
				<div class="wa-modal-actions">
					<button type="button" class="wa-btn-refresh" disabled={loading} on:click={initAndLoad}>
						🔄 Recargar
					</button>
					<button type="button" class="wa-btn-cancel" disabled={saving} on:click={onClose}>
						Cancelar
					</button>
					<button type="button" class="wa-btn-save" disabled={saving} on:click={handleSave}>
						{saving ? 'Guardando...' : 'Guardar lista blanca'}
					</button>
				</div>
			</div>
		</div>
	</div>
{/if}

<style>
	.wa-modal-backdrop {
		position: fixed;
		inset: 0;
		background: rgba(0, 0, 0, 0.74);
		display: flex;
		align-items: center;
		justify-content: center;
		z-index: 9999;
		padding: 1rem;
	}
	.wa-modal-card {
		background: #0f172a;
		color: #f8fafc;
		border: 1px solid rgba(52, 211, 153, 0.35);
		border-radius: 14px;
		padding: 1.25rem;
		width: 100%;
		max-width: 620px;
		max-height: 86vh;
		display: flex;
		flex-direction: column;
		gap: 0.85rem;
		box-shadow: 0 24px 60px rgba(0, 0, 0, 0.6);
	}
	.wa-modal-head {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 0.75rem;
	}
	h3 {
		margin: 0 0 0.25rem;
		font-size: 1.08rem;
	}
	.wa-modal-sub {
		margin: 0;
		font-size: 0.82rem;
		color: #94a3b8;
	}
	.wa-close-x {
		background: transparent;
		border: 1px solid #334155;
		color: #cbd5e1;
		border-radius: 8px;
		width: 30px;
		height: 30px;
		cursor: pointer;
	}
	.wa-modal-controls {
		display: flex;
		flex-wrap: wrap;
		gap: 0.6rem;
		align-items: center;
	}
	.wa-search-input {
		flex: 1 1 220px;
		padding: 0.5rem 0.75rem;
		border-radius: 8px;
		border: 1px solid #334155;
		background: #1e293b;
		color: #f8fafc;
		font-size: 0.88rem;
	}
	.wa-lookback-label {
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
		font-size: 0.8rem;
		color: #cbd5e1;
	}
	.wa-lookback-select {
		background: #1e293b;
		color: #f8fafc;
		border: 1px solid #334155;
		border-radius: 8px;
		padding: 0.42rem 0.6rem;
		font-size: 0.82rem;
	}
	.wa-error-box {
		background: rgba(239, 68, 68, 0.14);
		border: 1px solid rgba(239, 68, 68, 0.4);
		color: #fca5a5;
		padding: 0.55rem 0.75rem;
		border-radius: 8px;
		font-size: 0.8rem;
	}
	.wa-groups-list {
		flex: 1;
		min-height: 200px;
		max-height: 46vh;
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		padding-right: 0.25rem;
	}
	.wa-list-empty {
		text-align: center;
		padding: 2rem 1rem;
		color: #94a3b8;
		font-size: 0.86rem;
	}
	.wa-group-row {
		display: flex;
		align-items: center;
		gap: 0.7rem;
		padding: 0.55rem 0.7rem;
		border-radius: 8px;
		border: 1px solid rgba(148, 163, 184, 0.18);
		background: rgba(30, 41, 59, 0.65);
		cursor: pointer;
		transition: border-color 0.15s ease, background 0.15s ease;
	}
	.wa-group-row.is-checked {
		border-color: rgba(16, 185, 129, 0.55);
		background: rgba(6, 78, 59, 0.35);
	}
	.wa-group-row input[type='checkbox'] {
		width: 17px;
		height: 17px;
		accent-color: #10b981;
		cursor: pointer;
	}
	.wa-group-info {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.wa-group-name {
		font-size: 0.88rem;
		font-weight: 600;
		color: #f8fafc;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.wa-group-meta {
		font-size: 0.73rem;
		color: #94a3b8;
	}
	.wa-modal-footer {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: center;
		gap: 0.6rem;
		border-top: 1px solid rgba(148, 163, 184, 0.18);
		padding-top: 0.75rem;
	}
	.wa-selected-count {
		font-size: 0.82rem;
		color: #6ee7b7;
	}
	.wa-modal-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.45rem;
	}
	.wa-btn-refresh,
	.wa-btn-cancel {
		background: transparent;
		border: 1px solid #475569;
		color: #cbd5e1;
		padding: 0.45rem 0.75rem;
		border-radius: 8px;
		font-size: 0.82rem;
		cursor: pointer;
	}
	.wa-btn-save {
		background: #059669;
		border: none;
		color: #ffffff;
		padding: 0.45rem 0.95rem;
		border-radius: 8px;
		font-size: 0.82rem;
		font-weight: 600;
		cursor: pointer;
	}
	.wa-btn-save:hover:not(:disabled) {
		background: #047857;
	}
	.wa-btn-save:disabled {
		opacity: 0.65;
		cursor: wait;
	}
</style>
