<script lang="ts">
	import { createEventDispatcher } from 'svelte';
	import { fade } from 'svelte/transition';
	import { getFirebaseAuthHeaders } from '$lib/firebase/authHeaders';
	import type { TramiteExpediente } from '$lib/tramites/tramiteTypes';
	import type {
		HealthComponentState,
		HealthComponentStatus,
		TramiteHealthSnapshot,
		TramiteIngestJob
	} from '$lib/tramites/tramitesIngestUtils';

	export let tramites: TramiteExpediente[] = [];
	export let canPoll = false;

	const dispatch = createEventDispatcher<{
		jobResolved: { jobId: string; action: 'retry' | 'assign' | 'dismiss' };
	}>();

	interface ReadinessFlags {
		driveConfigured: boolean;
		gmailConfigured: boolean;
		geminiConfigured: boolean;
		whatsappConfigured: boolean;
		missingDriveVars: string[];
	}

	let loading = false;
	let loadedOnce = false;
	let lastCanPoll = false;
	let drawerOpen = false;
	let filtroCola: 'pendientes' | 'todos' = 'pendientes';
	let loadError = '';
	let actionBusyId: string | null = null;
	let actionMessage = '';

	let health: TramiteHealthSnapshot | null = null;
	let readiness: ReadinessFlags | null = null;
	let jobs: TramiteIngestJob[] = [];
	let counts = { failed: 0, needsReview: 0, queued: 0, ok: 0 };

	// Selección de expediente destino por jobId para "Asignar"
	let assignTargets: Record<string, string> = {};

	$: if (canPoll && !lastCanPoll) {
		lastCanPoll = true;
		loadHealth();
	} else if (!canPoll && lastCanPoll) {
		lastCanPoll = false;
	}

	async function loadHealth() {
		loading = true;
		loadError = '';
		try {
			const headers = await getFirebaseAuthHeaders();
			const res = await fetch('/api/tramites/health', { headers });
			const data = await res.json().catch(() => ({}));
			if (!res.ok || !data.ok) {
				loadError = data.error || `Error consultando monitor (${res.status})`;
				return;
			}
			health = data.health;
			readiness = data.readiness;
			jobs = data.jobs || [];
			counts = data.counts || { failed: 0, needsReview: 0, queued: 0, ok: 0 };
			loadedOnce = true;

			for (const j of jobs) {
				if (!assignTargets[j.id]) {
					assignTargets[j.id] =
						j.tramiteId || j.candidateTramiteIds?.[0] || tramites[0]?.id || '';
				}
			}
		} catch (err) {
			loadError = err instanceof Error ? err.message : String(err);
		} finally {
			loading = false;
		}
	}

	function pillLabel(status?: HealthComponentStatus): string {
		if (status === 'ok') return 'OK';
		if (status === 'error') return 'Error';
		if (status === 'warning') return 'Alerta';
		if (status === 'idle') return 'Listo';
		return 'Pendiente';
	}

	function pillClass(state?: HealthComponentState): string {
		const s = state?.status;
		if (s === 'ok') return 'ok';
		if (s === 'error') return 'error';
		if (s === 'warning') return 'warning';
		if (s === 'idle') return 'idle';
		return 'off';
	}

	async function runJobAction(
		jobId: string,
		action: 'retry' | 'assign' | 'dismiss'
	) {
		actionBusyId = jobId;
		actionMessage = '';
		loadError = '';
		try {
			const authHeaders = await getFirebaseAuthHeaders();
			const body =
				action === 'assign'
					? JSON.stringify({ tramiteId: assignTargets[jobId] || '' })
					: undefined;

			const res = await fetch(`/api/tramites/jobs/${encodeURIComponent(jobId)}/${action}`, {
				method: 'POST',
				headers: {
					...authHeaders,
					...(body ? { 'Content-Type': 'application/json' } : {})
				},
				...(body ? { body } : {})
			});
			const data = await res.json().catch(() => ({}));
			if (!res.ok || !data.ok) {
				loadError = data.error || `No se pudo ejecutar ${action} (${res.status})`;
				return;
			}
			actionMessage =
				action === 'retry'
					? 'Reintento completado.'
					: action === 'assign'
						? 'Trabajo asignado y procesado.'
						: 'Trabajo descartado.';
			dispatch('jobResolved', { jobId, action });
			await loadHealth();
		} catch (err) {
			loadError = err instanceof Error ? err.message : String(err);
		} finally {
			actionBusyId = null;
		}
	}

	$: visibleJobs = jobs.filter((j) => {
		if (filtroCola === 'pendientes') {
			return j.status === 'failed' || j.status === 'needs_review' || j.status === 'queued' || j.status === 'processing';
		}
		return true;
	});

	$: attentionCount = counts.failed + counts.needsReview;
</script>

<section class="health-bar-shell">
	<div class="health-bar-row">
		<div class="health-pills">
			<span class="health-title">🩺 Salud Ingesta:</span>

			<span
				class="h-pill {pillClass(health?.driveOauth)}"
				title={health?.driveOauth?.message || 'Google Drive OAuth2'}
			>
				<span class="dot"></span>
				Drive OAuth2: <strong>{pillLabel(health?.driveOauth?.status)}</strong>
			</span>

			<span
				class="h-pill {pillClass(health?.gmailPoll)}"
				title={health?.gmailPoll?.message || 'Cron Gmail 15 min'}
			>
				<span class="dot"></span>
				Gmail Poll: <strong>{pillLabel(health?.gmailPoll?.status)}</strong>
			</span>

			<span
				class="h-pill {pillClass(health?.whatsappZernio)}"
				title={health?.whatsappZernio?.message || 'WhatsApp Zernio'}
			>
				<span class="dot"></span>
				WhatsApp Zernio: <strong>{pillLabel(health?.whatsappZernio?.status)}</strong>
			</span>

			<span
				class="h-pill {pillClass(health?.geminiIa)}"
				title={health?.geminiIa?.message || 'Gemini 2.5 Flash IA'}
			>
				<span class="dot"></span>
				Gemini IA: <strong>{pillLabel(health?.geminiIa?.status)}</strong>
			</span>
		</div>

		<div class="health-actions">
			<button
				type="button"
				class="btn-dlq-toggle"
				class:has-error={counts.failed > 0}
				class:has-review={counts.failed === 0 && counts.needsReview > 0}
				on:click={() => {
					drawerOpen = !drawerOpen;
					if (drawerOpen && !loadedOnce && canPoll) loadHealth();
				}}
			>
				📋 Cola DLQ
				{#if attentionCount > 0}
					<span class="dlq-badge" class:red={counts.failed > 0}>{attentionCount}</span>
				{:else}
					<span class="dlq-badge ok">{counts.ok}</span>
				{/if}
			</button>

			<button
				type="button"
				class="btn-refresh-health"
				disabled={loading || !canPoll}
				on:click={loadHealth}
				title="Actualizar semáforo y cola de ingesta"
			>
				{loading ? '⏳' : '🔄'}
			</button>
		</div>
	</div>

	{#if loadError}
		<div class="health-alert err">⚠️ {loadError}</div>
	{/if}
	{#if actionMessage}
		<div class="health-alert ok">✓ {actionMessage}</div>
	{/if}

	{#if drawerOpen}
		<div class="dlq-drawer" transition:fade={{ duration: 150 }}>
			<div class="dlq-drawer-head">
				<div>
					<strong>Monitor Visual de Ingesta y Cola DLQ</strong>
					<p class="dlq-sub">
						Fallidos: <strong>{counts.failed}</strong> • Por revisar: <strong>{counts.needsReview}</strong> • En cola: <strong>{counts.queued}</strong> • OK: <strong>{counts.ok}</strong>
					</p>
				</div>
				<div class="dlq-filters">
					<button
						type="button"
						class="f-btn"
						class:active={filtroCola === 'pendientes'}
						on:click={() => (filtroCola = 'pendientes')}
					>
						Pendientes / Fallidos
					</button>
					<button
						type="button"
						class="f-btn"
						class:active={filtroCola === 'todos'}
						on:click={() => (filtroCola = 'todos')}
					>
						Todos ({jobs.length})
					</button>
				</div>
			</div>

			{#if readiness && !readiness.driveConfigured}
				<div class="env-warning-box">
					🔑 <strong>Google Drive OAuth2 pendiente (TASK-005):</strong> Faltan variables en servidor:
					<code>{readiness.missingDriveVars.join(', ')}</code>. La conversión local de imágenes a PDF Carta sigue disponible en la pestaña Bóveda.
				</div>
			{/if}

			{#if !canPoll}
				<div class="dlq-empty">
					Inicia sesión con correo autorizado y conexión Firestore para consultar la cola DLQ del servidor.
				</div>
			{:else if visibleJobs.length === 0}
				<div class="dlq-empty">
					✅ Sin elementos en esta vista. Todo lo procesado está al día.
				</div>
			{:else}
				<div class="dlq-list">
					{#each visibleJobs as job (job.id)}
						<div class="dlq-item status-{job.status}">
							<div class="dlq-item-main">
								<div class="dlq-item-top">
									<span class="job-status-chip {job.status}">{job.status}</span>
									<span class="job-source-chip">{job.source}</span>
									<strong class="job-file">{job.fileName}</strong>
									{#if job.driveWebViewLink}
										<a
											href={job.driveWebViewLink}
											target="_blank"
											rel="noopener noreferrer"
											class="job-drive-link"
										>
											📂 Ver en Drive
										</a>
									{/if}
								</div>
								{#if job.errorMessage}
									<div class="job-err-text">❌ {job.errorMessage}</div>
								{:else if job.iaResumen}
									<div class="job-ia-text">
										🤖 {job.iaResumen}
										{#if typeof job.iaConfianza === 'number'}
											<span class="conf-tag">({Math.round(job.iaConfianza * 100)}%)</span>
										{/if}
									</div>
								{/if}
								<div class="job-meta">
									Expediente: <strong>{job.tramiteId || 'Sin asignar'}</strong>
									{#if job.matchedRequisitoId}
										• Req: <code>{job.matchedRequisitoId}</code>
									{/if}
									{#if job.senderInfo}
										• Remitente: {job.senderInfo}
									{/if}
									• {new Date(job.updatedAt || job.createdAt).toLocaleString('es-MX')}
								</div>
							</div>

							{#if job.status !== 'dismissed'}
								<div class="dlq-item-actions">
									{#if job.status === 'failed' && job.driveFileId && job.tramiteId}
										<button
											type="button"
											class="j-btn retry"
											disabled={actionBusyId === job.id}
											on:click={() => runJobAction(job.id, 'retry')}
										>
											🔁 Reintentar
										</button>
									{/if}

									{#if (job.status === 'needs_review' || job.status === 'failed') && tramites.length > 0}
										<div class="assign-group">
											<select
												bind:value={assignTargets[job.id]}
												class="assign-select"
												title="Seleccionar expediente destino"
											>
												{#each tramites as t (t.id)}
													<option value={t.id}>{t.folderName}</option>
												{/each}
											</select>
											<button
												type="button"
												class="j-btn assign"
												disabled={actionBusyId === job.id || !assignTargets[job.id]}
												on:click={() => runJobAction(job.id, 'assign')}
											>
												📂 Asignar
											</button>
										</div>
									{/if}

									{#if job.status !== 'ok'}
										<button
											type="button"
											class="j-btn dismiss"
											disabled={actionBusyId === job.id}
											on:click={() => runJobAction(job.id, 'dismiss')}
										>
											✕ Descartar
										</button>
									{/if}
								</div>
							{/if}
						</div>
					{/each}
				</div>
			{/if}
		</div>
	{/if}
</section>

<style>
	.health-bar-shell {
		margin-bottom: 1rem;
		background: var(--surface-card);
		border: 1px solid var(--border);
		border-radius: 12px;
		padding: 0.65rem 0.9rem;
	}

	.health-bar-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		flex-wrap: wrap;
	}

	.health-pills {
		display: flex;
		align-items: center;
		gap: 0.45rem;
		flex-wrap: wrap;
	}

	.health-title {
		font-size: 0.76rem;
		font-weight: 700;
		color: var(--text-muted);
		margin-right: 0.15rem;
	}

	.h-pill {
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
		padding: 0.24rem 0.6rem;
		border-radius: 999px;
		font-size: 0.72rem;
		border: 1px solid var(--border);
		background: var(--surface-1);
		color: var(--text-1);
	}

	.h-pill .dot {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: #64748b;
	}

	.h-pill.ok {
		border-color: rgba(16, 185, 129, 0.4);
		color: #34d399;
	}
	.h-pill.ok .dot {
		background: #10b981;
	}

	.h-pill.error {
		border-color: rgba(239, 68, 68, 0.5);
		background: rgba(239, 68, 68, 0.12);
		color: #fca5a5;
	}
	.h-pill.error .dot {
		background: #ef4444;
	}

	.h-pill.warning {
		border-color: rgba(245, 158, 11, 0.45);
		color: #fcd34d;
	}
	.h-pill.warning .dot {
		background: #f59e0b;
	}

	.h-pill.idle {
		border-color: rgba(56, 189, 248, 0.35);
		color: #7dd3fc;
	}
	.h-pill.idle .dot {
		background: #38bdf8;
	}

	.h-pill.off {
		color: var(--text-muted);
	}

	.health-actions {
		display: flex;
		align-items: center;
		gap: 0.4rem;
	}

	.btn-dlq-toggle {
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
		padding: 0.32rem 0.68rem;
		border-radius: 8px;
		border: 1px solid var(--border);
		background: var(--surface-1);
		color: var(--text-1);
		font-size: 0.75rem;
		font-weight: 700;
		cursor: pointer;
	}

	.btn-dlq-toggle.has-error {
		border-color: rgba(239, 68, 68, 0.55);
		background: rgba(239, 68, 68, 0.12);
	}

	.btn-dlq-toggle.has-review {
		border-color: rgba(245, 158, 11, 0.55);
		background: rgba(245, 158, 11, 0.12);
	}

	.dlq-badge {
		padding: 0.08rem 0.42rem;
		border-radius: 999px;
		background: rgba(245, 158, 11, 0.25);
		color: #fbbf24;
		font-size: 0.7rem;
	}
	.dlq-badge.red {
		background: rgba(239, 68, 68, 0.25);
		color: #f87171;
	}
	.dlq-badge.ok {
		background: rgba(16, 185, 129, 0.2);
		color: #34d399;
	}

	.btn-refresh-health {
		padding: 0.3rem 0.5rem;
		border-radius: 8px;
		border: 1px solid var(--border);
		background: var(--surface-1);
		cursor: pointer;
		font-size: 0.78rem;
	}

	.btn-refresh-health:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.health-alert {
		margin-top: 0.5rem;
		font-size: 0.76rem;
		padding: 0.4rem 0.65rem;
		border-radius: 8px;
	}
	.health-alert.err {
		background: rgba(239, 68, 68, 0.14);
		color: #fca5a5;
		border: 1px solid rgba(239, 68, 68, 0.35);
	}
	.health-alert.ok {
		background: rgba(16, 185, 129, 0.14);
		color: #6ee7b7;
		border: 1px solid rgba(16, 185, 129, 0.35);
	}

	.dlq-drawer {
		margin-top: 0.75rem;
		padding-top: 0.75rem;
		border-top: 1px solid var(--border);
	}

	.dlq-drawer-head {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 0.75rem;
		flex-wrap: wrap;
		margin-bottom: 0.65rem;
	}

	.dlq-sub {
		margin: 0.15rem 0 0;
		font-size: 0.74rem;
		color: var(--text-muted);
	}

	.dlq-filters {
		display: flex;
		gap: 0.35rem;
	}

	.f-btn {
		padding: 0.25rem 0.6rem;
		border-radius: 7px;
		border: 1px solid var(--border);
		background: var(--surface-1);
		color: var(--text-muted);
		font-size: 0.72rem;
		font-weight: 600;
		cursor: pointer;
	}
	.f-btn.active {
		border-color: #6366f1;
		background: rgba(99, 102, 241, 0.16);
		color: var(--text-1);
	}

	.env-warning-box {
		margin-bottom: 0.65rem;
		padding: 0.5rem 0.7rem;
		border-radius: 8px;
		background: rgba(245, 158, 11, 0.1);
		border: 1px solid rgba(245, 158, 11, 0.35);
		color: #fde68a;
		font-size: 0.75rem;
	}

	.dlq-empty {
		padding: 0.85rem;
		border-radius: 8px;
		background: var(--surface-1);
		color: var(--text-muted);
		font-size: 0.78rem;
		text-align: center;
	}

	.dlq-list {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		max-height: 360px;
		overflow-y: auto;
	}

	.dlq-item {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 0.75rem;
		flex-wrap: wrap;
		padding: 0.6rem 0.75rem;
		border-radius: 9px;
		background: var(--surface-1);
		border: 1px solid var(--border);
	}
	.dlq-item.status-failed {
		border-color: rgba(239, 68, 68, 0.45);
	}
	.dlq-item.status-needs_review {
		border-color: rgba(245, 158, 11, 0.45);
	}

	.dlq-item-main {
		flex: 1;
		min-width: 240px;
	}

	.dlq-item-top {
		display: flex;
		align-items: center;
		gap: 0.4rem;
		flex-wrap: wrap;
		margin-bottom: 0.25rem;
	}

	.job-status-chip {
		font-size: 0.68rem;
		font-weight: 800;
		text-transform: uppercase;
		padding: 0.12rem 0.42rem;
		border-radius: 999px;
		background: rgba(100, 116, 139, 0.2);
		color: #cbd5e1;
	}
	.job-status-chip.failed {
		background: rgba(239, 68, 68, 0.2);
		color: #f87171;
	}
	.job-status-chip.needs_review {
		background: rgba(245, 158, 11, 0.2);
		color: #fbbf24;
	}
	.job-status-chip.ok {
		background: rgba(16, 185, 129, 0.2);
		color: #34d399;
	}

	.job-source-chip {
		font-size: 0.66rem;
		padding: 0.1rem 0.36rem;
		border-radius: 6px;
		border: 1px solid var(--border);
		color: var(--text-muted);
		text-transform: uppercase;
	}

	.job-file {
		font-size: 0.8rem;
		color: var(--text-1);
	}

	.job-drive-link {
		font-size: 0.72rem;
		color: #38bdf8;
		text-decoration: underline;
	}

	.job-err-text {
		font-size: 0.75rem;
		color: #fca5a5;
		margin-bottom: 0.2rem;
	}

	.job-ia-text {
		font-size: 0.75rem;
		color: #bae6fd;
		margin-bottom: 0.2rem;
	}

	.conf-tag {
		color: var(--text-muted);
		font-size: 0.7rem;
	}

	.job-meta {
		font-size: 0.7rem;
		color: var(--text-muted);
	}

	.dlq-item-actions {
		display: flex;
		align-items: center;
		gap: 0.35rem;
		flex-wrap: wrap;
	}

	.assign-group {
		display: flex;
		align-items: center;
		gap: 0.25rem;
	}

	.assign-select {
		padding: 0.25rem 0.4rem;
		border-radius: 6px;
		border: 1px solid var(--border);
		background: var(--surface-card);
		color: var(--text-1);
		font-size: 0.72rem;
		max-width: 150px;
	}

	.j-btn {
		padding: 0.26rem 0.55rem;
		border-radius: 6px;
		border: 1px solid var(--border);
		background: var(--surface-card);
		color: var(--text-1);
		font-size: 0.72rem;
		font-weight: 600;
		cursor: pointer;
	}
	.j-btn.retry {
		border-color: rgba(56, 189, 248, 0.5);
		color: #38bdf8;
	}
	.j-btn.assign {
		border-color: rgba(16, 185, 129, 0.5);
		color: #34d399;
	}
	.j-btn.dismiss {
		border-color: rgba(239, 68, 68, 0.45);
		color: #f87171;
	}
	.j-btn:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}
</style>
