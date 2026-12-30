<script lang="ts">
	import { createEventDispatcher } from 'svelte';
	import { fade, slide } from 'svelte/transition';
	import { LABELS_FASE_PASO } from '$lib/tramites/catalogoBaseTramites';
	import { computeGanttLayout } from '$lib/tramites/rutaCriticaUtils';
	import type {
		EstadoPasoTramite,
		FasePasoTramite,
		PasoTramite,
		ResultadoEvaluacionMotor,
		TramiteExpediente
	} from '$lib/tramites/tramiteTypes';

	export let expediente: TramiteExpediente;
	export let evaluacion: ResultadoEvaluacionMotor;
	export let saving = false;

	const dispatch = createEventDispatcher<{
		savePasos: { pasos: PasoTramite[] };
		saveFechaBase: { fechaFirmaPromesa: string };
	}>();

	const ORDEN_FASES: FasePasoTramite[] = [
		'integracion',
		'regularizacion',
		'credito_avaluo',
		'notaria_cierre'
	];

	let fechaBaseInput = '';
	let lastExpId: string | null = null;
	let editingPasoId: string | null = null;
	let editDuracion = 1;
	let editResponsable = '';
	let editNotas = '';
	let editMotivoBloqueo = '';
	let editFechaRevision = '';

	// Formulario para paso personalizado
	let addOpen = false;
	let newTitulo = '';
	let newFase: FasePasoTramite = 'regularizacion';
	let newResponsable = 'Match Home';
	let newDuracion = 5;
	let newDependsOn = '';
	let newNotas = '';

	$: if (expediente?.id !== lastExpId) {
		lastExpId = expediente?.id || null;
		fechaBaseInput =
			expediente?.fechaFirmaPromesa ||
			expediente?.fechaApertura ||
			new Date().toISOString().slice(0, 10);
		editingPasoId = null;
	}

	$: todayIso = new Date().toISOString().slice(0, 10);
	$: pasos = evaluacion?.pasos || [];
	$: layout = computeGanttLayout(
		pasos,
		expediente?.fechaFirmaPromesa || expediente?.fechaApertura,
		todayIso
	);

	$: ordenById = new Map(pasos.map((p) => [p.id, p.orden]));
	$: barsById = new Map(layout.bars.map((b) => [b.paso.id, b]));

	$: fasesActivas = ORDEN_FASES.map((fase) => ({
		fase,
		label: LABELS_FASE_PASO[fase],
		items: pasos.filter((p) => (p.fase || 'integracion') === fase)
	})).filter((g) => g.items.length > 0);

	$: docsVigenciaAlerta = (evaluacion?.requisitos || []).filter(
		(r) =>
			r.tipo === 'documento' &&
			(r.estadoVigencia === 'vencido' || r.estadoVigencia === 'por_vencer')
	);

	$: midDateIso = (() => {
		const minMs = Date.parse(`${layout.minDateIso}T00:00:00Z`);
		const maxMs = Date.parse(`${layout.maxDateIso}T00:00:00Z`);
		if (Number.isNaN(minMs) || Number.isNaN(maxMs)) return '';
		return new Date(Math.round((minMs + maxMs) / 2)).toISOString().slice(0, 10);
	})();

	function emitirPasos(nextPasos: PasoTramite[]) {
		dispatch('savePasos', { pasos: nextPasos });
	}

	function handleEstadoChange(paso: PasoTramite, nuevoEstadoRaw: string) {
		const nuevoEstado = nuevoEstadoRaw as EstadoPasoTramite;
		const now = Date.now();
		const next = pasos.map((p) => {
			if (p.id !== paso.id) return p;
			return {
				...p,
				estado: nuevoEstado,
				estadoActualizadoEn: now,
				fechaCompletado: nuevoEstado === 'completado' ? todayIso : undefined
			};
		});
		emitirPasos(next);
		if (nuevoEstado === 'bloqueado') {
			openEditor(next.find((x) => x.id === paso.id)!);
		}
	}

	function openEditor(p: PasoTramite) {
		if (editingPasoId === p.id) {
			editingPasoId = null;
			return;
		}
		editingPasoId = p.id;
		editDuracion = Math.max(1, Number(p.duracionEstimadaDias || 1));
		editResponsable = p.responsable || '';
		editNotas = p.notas || '';
		editMotivoBloqueo = p.motivoBloqueo || '';
		editFechaRevision = p.fechaRevisionBloqueo || '';
	}

	function saveEditor(pasoId: string) {
		const next = pasos.map((p) => {
			if (p.id !== pasoId) return p;
			return {
				...p,
				duracionEstimadaDias: Math.max(1, Number(editDuracion || 1)),
				responsable: editResponsable.trim() || p.responsable,
				notas: editNotas.trim() || undefined,
				motivoBloqueo: p.estado === 'bloqueado' ? editMotivoBloqueo.trim() || undefined : undefined,
				fechaRevisionBloqueo:
					p.estado === 'bloqueado' ? editFechaRevision.trim() || undefined : undefined,
				estadoActualizadoEn: Date.now()
			};
		});
		emitirPasos(next);
		editingPasoId = null;
	}

	function removeCustomPaso(pasoId: string) {
		if (!window.confirm('¿Eliminar este paso personalizado de la ruta crítica?')) return;
		emitirPasos(pasos.filter((p) => p.id !== pasoId));
		editingPasoId = null;
	}

	function handleAddCustomPaso() {
		if (!newTitulo.trim()) return;
		const nuevo: PasoTramite = {
			id: `PASO_CUSTOM_${Date.now()}`,
			orden: pasos.length + 1,
			titulo: newTitulo.trim(),
			descripcion: newNotas.trim() || 'Paso agregado manualmente al expediente.',
			responsable: newResponsable.trim() || 'Match Home',
			duracionEstimadaDias: Math.max(1, Number(newDuracion || 1)),
			fase: newFase,
			dependsOn: newDependsOn ? [newDependsOn] : [],
			tipoDias: 'naturales',
			estado: 'pendiente',
			estadoActualizadoEn: Date.now(),
			notas: newNotas.trim() || undefined,
			esPersonalizado: true
		};
		emitirPasos([...pasos, nuevo]);
		newTitulo = '';
		newNotas = '';
		newDependsOn = '';
		newDuracion = 5;
		addOpen = false;
	}

	function applyFechaBase() {
		if (!fechaBaseInput) return;
		dispatch('saveFechaBase', { fechaFirmaPromesa: fechaBaseInput });
	}

	function shortDate(iso?: string): string {
		if (!iso || iso.length < 10) return '';
		const [, m, d] = iso.slice(0, 10).split('-');
		return `${d}/${m}`;
	}
</script>

<div class="rc-root" transition:fade={{ duration: 150 }}>
	<!-- KPIs + FECHA BASE -->
	<div class="rc-top-grid">
		<div class="rc-kpi-card">
			<span class="rc-kpi-lbl">Avance de Ruta</span>
			<strong class="rc-kpi-val green">{evaluacion.resumen.porcentajePasos}%</strong>
			<span class="rc-kpi-sub">
				{evaluacion.resumen.pasosCompletados}/{evaluacion.resumen.totalPasos} pasos listos
			</span>
		</div>
		<div class="rc-kpi-card">
			<span class="rc-kpi-lbl">Días Transcurridos</span>
			<strong class="rc-kpi-val">{evaluacion.tiempos.diasTranscurridos}d</strong>
			<span class="rc-kpi-sub">Desde {expediente.fechaApertura || 'apertura'}</span>
		</div>
		<div class="rc-kpi-card">
			<span class="rc-kpi-lbl">Estimado Restante</span>
			<strong class="rc-kpi-val cyan">{evaluacion.tiempos.diasEstimadosRestantes}d</strong>
			<span class="rc-kpi-sub">Horizonte total: {layout.totalDays}d</span>
		</div>
		<div class="rc-kpi-card" class:alert={evaluacion.resumen.pasosBloqueados > 0}>
			<span class="rc-kpi-lbl">Bloqueos Activos</span>
			<strong class="rc-kpi-val" class:red={evaluacion.resumen.pasosBloqueados > 0}>
				{evaluacion.resumen.pasosBloqueados}
			</strong>
			<span class="rc-kpi-sub">En curso: {evaluacion.resumen.pasosEnCurso}</span>
		</div>
	</div>

	<!-- CUELLO DE BOTELLA + SELECTOR FECHA PROMESA -->
	<div class="rc-control-strip">
		{#if layout.bottleneckPaso}
			<div class="bottleneck-box" class:is-blocked={layout.bottleneckPaso.estado === 'bloqueado'}>
				<div class="bn-tag">
					{#if layout.bottleneckPaso.estado === 'bloqueado'}
						🚨 CUELLO DE BOTELLA BLOQUEADO
					{:else if layout.bottleneckPaso.estado === 'en_curso'}
						🔵 PASO ACTUAL EN CURSO
					{:else}
						⏳ SIGUIENTE PASO PENDIENTE
					{/if}
				</div>
				<div class="bn-title">
					#{layout.bottleneckPaso.orden} · {layout.bottleneckPaso.titulo}
				</div>
				<div class="bn-meta">
					Responsable: <strong>{layout.bottleneckPaso.responsable}</strong>
					{#if layout.bottleneckPaso.motivoBloqueo}
						· Motivo: <strong>{layout.bottleneckPaso.motivoBloqueo}</strong>
					{/if}
					{#if layout.bottleneckPaso.fechaRevisionBloqueo}
						· Revisar el: <strong>{layout.bottleneckPaso.fechaRevisionBloqueo}</strong>
					{/if}
				</div>
			</div>
		{/if}

		<div class="fecha-base-box">
			<label for="rc-fecha-base">📅 Fecha firma promesa / arranque</label>
			<div class="fecha-base-row">
				<input id="rc-fecha-base" type="date" bind:value={fechaBaseInput} />
				<button type="button" class="btn-apply-date" disabled={saving} on:click={applyFechaBase}>
					Recalcular
				</button>
			</div>
		</div>
	</div>

	<!-- SEMÁFORO DE VIGENCIAS DOCUMENTALES -->
	{#if docsVigenciaAlerta.length > 0}
		<div class="vigencias-strip">
			<span class="vig-title">⚠️ Alertas de Vigencia Documental:</span>
			<div class="vig-chips">
				{#each docsVigenciaAlerta as doc (doc.id)}
					<span class="vig-chip {doc.estadoVigencia}">
						{doc.estadoVigencia === 'vencido' ? '⏰ Vencido' : '⏳ Por vencer'}: {doc.concepto}
						{#if doc.fechaEmisionDocumento}
							({doc.fechaEmisionDocumento})
						{/if}
					</span>
				{/each}
			</div>
		</div>
	{/if}

	<!-- GRÁFICA GANTT NATIVA -->
	<div class="gantt-card">
		<div class="gantt-head">
			<div>
				<h3>Gráfica de Ruta Crítica (Gantt)</h3>
				<p>Dependencias, días estimados, responsable y bloqueos activos por fase.</p>
			</div>
			<div class="gantt-head-actions">
				<div class="legend">
					<span><i class="dot completed"></i>Listo</span>
					<span><i class="dot in_progress"></i>En curso</span>
					<span><i class="dot blocked"></i>Bloqueado</span>
					<span><i class="dot pending"></i>Pendiente</span>
				</div>
				<button type="button" class="btn-add-custom" on:click={() => (addOpen = !addOpen)}>
					{addOpen ? '✕ Cerrar' : '➕ Paso personalizado'}
				</button>
			</div>
		</div>

		{#if addOpen}
			<div class="add-paso-form" transition:slide={{ duration: 150 }}>
				<input type="text" placeholder="Título del paso *" bind:value={newTitulo} />
				<select bind:value={newFase}>
					{#each ORDEN_FASES as f}
						<option value={f}>{LABELS_FASE_PASO[f]}</option>
					{/each}
				</select>
				<input type="text" placeholder="Responsable" bind:value={newResponsable} />
				<input type="number" min="1" placeholder="Días" bind:value={newDuracion} />
				<select bind:value={newDependsOn}>
					<option value="">Sin dependencia</option>
					{#each pasos as p}
						<option value={p.id}>Depende de #{p.orden}: {p.titulo.slice(0, 38)}</option>
					{/each}
				</select>
				<input type="text" placeholder="Notas (opcional)" bind:value={newNotas} />
				<button
					type="button"
					class="btn-save-custom"
					disabled={!newTitulo.trim() || saving}
					on:click={handleAddCustomPaso}
				>
					Guardar paso
				</button>
			</div>
		{/if}

		<!-- EJE TEMPORAL -->
		<div class="gantt-axis-row">
			<div class="col-info axis-label">Fase / Paso / Dependencias</div>
			<div class="col-track axis-dates">
				<span>{shortDate(layout.minDateIso)}</span>
				<span>{shortDate(midDateIso)}</span>
				<span>{shortDate(layout.maxDateIso)}</span>
			</div>
			<div class="col-actions axis-label right">Estado</div>
		</div>

		<!-- FILAS AGRUPADAS POR FASE -->
		{#each fasesActivas as grupo (grupo.fase)}
			<div class="fase-header">{grupo.label}</div>

			{#each grupo.items as paso (paso.id)}
				{@const bar = barsById.get(paso.id)}
				<div
					class="gantt-row"
					class:is-blocked={paso.estado === 'bloqueado'}
					class:is-bottleneck={bar?.isCriticalBottleneck}
				>
					<div class="col-info">
						<div class="step-title-line">
							<span class="step-num">#{paso.orden}</span>
							<span class="step-title">{paso.titulo}</span>
							{#if paso.esPersonalizado}
								<span class="mini-badge custom">Custom</span>
							{/if}
						</div>
						<div class="step-meta">
							<span>{paso.responsable}</span>
							{#if paso.dependsOn && paso.dependsOn.length > 0}
								<span class="dep-tags">
									· Dep: {paso.dependsOn.map((id) => `#${ordenById.get(id) ?? '?'}`).join(', ')}
								</span>
							{/if}
						</div>
						{#if paso.estado === 'bloqueado' && paso.motivoBloqueo}
							<div class="block-reason">
								🚨 {paso.motivoBloqueo}
								{#if paso.fechaRevisionBloqueo}
									(Revisar: {paso.fechaRevisionBloqueo})
								{/if}
							</div>
						{/if}
					</div>

					<div class="col-track">
						<div class="track-bg">
							{#if layout.todayOffsetPct !== null}
								<div class="today-line" style="left: {layout.todayOffsetPct}%">
									<span class="today-tag">Hoy</span>
								</div>
							{/if}
							{#if bar}
								<div
									class="gantt-bar {paso.estado}"
									style="left: {bar.leftPct}%; width: {bar.widthPct}%;"
									title="{paso.titulo}: {paso.fechaInicio} → {paso.fechaEstimada} ({bar.durationDays}d)"
								>
									<span class="bar-label">
										{bar.durationDays}d
										{#if bar.widthPct >= 18}
											· {shortDate(paso.fechaInicio)}–{shortDate(paso.fechaEstimada)}
										{/if}
									</span>
								</div>
							{/if}
						</div>
					</div>

					<div class="col-actions">
						<select
							class="estado-step-select {paso.estado}"
							value={paso.estado}
							disabled={saving}
							on:change={(e) => handleEstadoChange(paso, e.currentTarget.value)}
						>
							<option value="pendiente">⏳ Pend.</option>
							<option value="en_curso">🔵 Curso</option>
							<option value="completado">✅ Listo</option>
							<option value="bloqueado">🚨 Bloq.</option>
						</select>
						<button
							type="button"
							class="btn-edit-step"
							title="Editar duración, notas o motivo de bloqueo"
							on:click={() => openEditor(paso)}
						>
							✎
						</button>
					</div>
				</div>

				{#if editingPasoId === paso.id}
					<div class="step-editor" transition:slide={{ duration: 150 }}>
						<div class="ed-field">
							<label for="ed-dur-{paso.id}">Días estimados</label>
							<input id="ed-dur-{paso.id}" type="number" min="1" bind:value={editDuracion} />
						</div>
						<div class="ed-field">
							<label for="ed-resp-{paso.id}">Responsable</label>
							<input id="ed-resp-{paso.id}" type="text" bind:value={editResponsable} />
						</div>
						<div class="ed-field wide">
							<label for="ed-notas-{paso.id}">Notas del paso</label>
							<input id="ed-notas-{paso.id}" type="text" bind:value={editNotas} />
						</div>
						{#if paso.estado === 'bloqueado'}
							<div class="ed-field wide">
								<label for="ed-motivo-{paso.id}">🚨 Motivo del bloqueo</label>
								<input
									id="ed-motivo-{paso.id}"
									type="text"
									placeholder="Ej. Vacaciones judiciales hasta enero"
									bind:value={editMotivoBloqueo}
								/>
							</div>
							<div class="ed-field">
								<label for="ed-rev-{paso.id}">Fecha revisión</label>
								<input id="ed-rev-{paso.id}" type="date" bind:value={editFechaRevision} />
							</div>
						{/if}
						<div class="ed-actions">
							<button type="button" class="btn-save-custom" disabled={saving} on:click={() => saveEditor(paso.id)}>
								Guardar
							</button>
							{#if paso.esPersonalizado}
								<button type="button" class="btn-del-step" on:click={() => removeCustomPaso(paso.id)}>
									Eliminar
								</button>
							{/if}
						</div>
					</div>
				{/if}
			{/each}
		{/each}
	</div>
</div>

<style>
	.rc-root { display: flex; flex-direction: column; gap: 1rem; }

	.rc-top-grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
		gap: 0.75rem;
	}
	.rc-kpi-card {
		background: var(--surface-card);
		border: 1px solid var(--border);
		border-radius: 12px;
		padding: 0.85rem 1rem;
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
	}
	.rc-kpi-card.alert { border-color: rgba(239, 68, 68, 0.5); background: rgba(239, 68, 68, 0.08); }
	.rc-kpi-lbl { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-muted); }
	.rc-kpi-val { font-size: 1.45rem; font-weight: 800; color: var(--text-1); }
	.rc-kpi-val.green { color: #10b981; }
	.rc-kpi-val.cyan { color: #38bdf8; }
	.rc-kpi-val.red { color: #ef4444; }
	.rc-kpi-sub { font-size: 0.74rem; color: var(--text-muted); }

	.rc-control-strip {
		display: grid;
		grid-template-columns: 1fr auto;
		gap: 0.75rem;
		align-items: stretch;
	}
	.bottleneck-box {
		background: rgba(56, 189, 248, 0.08);
		border: 1px solid rgba(56, 189, 248, 0.32);
		border-radius: 12px;
		padding: 0.8rem 1rem;
	}
	.bottleneck-box.is-blocked {
		background: rgba(239, 68, 68, 0.1);
		border-color: rgba(239, 68, 68, 0.48);
	}
	.bn-tag { font-size: 0.7rem; font-weight: 800; letter-spacing: 0.04em; color: #38bdf8; margin-bottom: 0.15rem; }
	.bottleneck-box.is-blocked .bn-tag { color: #f87171; }
	.bn-title { font-size: 0.92rem; font-weight: 700; color: var(--text-1); }
	.bn-meta { font-size: 0.78rem; color: var(--text-muted); margin-top: 0.15rem; }

	.fecha-base-box {
		background: var(--surface-card);
		border: 1px solid var(--border);
		border-radius: 12px;
		padding: 0.8rem 1rem;
		display: flex;
		flex-direction: column;
		justify-content: center;
		gap: 0.4rem;
		min-width: 260px;
	}
	.fecha-base-box label { font-size: 0.74rem; font-weight: 600; color: var(--text-muted); }
	.fecha-base-row { display: flex; gap: 0.45rem; }
	.fecha-base-row input {
		flex: 1;
		padding: 0.38rem 0.5rem;
		border-radius: 8px;
		border: 1px solid var(--border);
		background: var(--surface-1);
		color: var(--text-1);
		font-size: 0.82rem;
	}
	.btn-apply-date {
		padding: 0.38rem 0.7rem;
		border-radius: 8px;
		border: 1px solid rgba(56, 189, 248, 0.45);
		background: rgba(56, 189, 248, 0.16);
		color: #38bdf8;
		font-weight: 700;
		font-size: 0.78rem;
		cursor: pointer;
	}

	.vigencias-strip {
		background: rgba(245, 158, 11, 0.08);
		border: 1px solid rgba(245, 158, 11, 0.35);
		border-radius: 12px;
		padding: 0.7rem 0.95rem;
	}
	.vig-title { font-size: 0.78rem; font-weight: 700; color: #fbbf24; display: block; margin-bottom: 0.4rem; }
	.vig-chips { display: flex; flex-wrap: wrap; gap: 0.4rem; }
	.vig-chip { font-size: 0.74rem; padding: 0.22rem 0.55rem; border-radius: 999px; font-weight: 600; }
	.vig-chip.vencido { background: rgba(239, 68, 68, 0.2); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.4); }
	.vig-chip.por_vencer { background: rgba(245, 158, 11, 0.2); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.4); }

	.gantt-card {
		background: var(--surface-card);
		border: 1px solid var(--border);
		border-radius: 12px;
		padding: 1rem 1.15rem;
		overflow-x: auto;
	}
	.gantt-head {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 0.75rem;
		flex-wrap: wrap;
		margin-bottom: 0.85rem;
	}
	.gantt-head h3 { margin: 0 0 0.15rem; font-size: 1rem; color: var(--text-1); }
	.gantt-head p { margin: 0; font-size: 0.78rem; color: var(--text-muted); }
	.gantt-head-actions { display: flex; align-items: center; gap: 0.85rem; flex-wrap: wrap; }
	.legend { display: flex; gap: 0.65rem; font-size: 0.74rem; color: var(--text-muted); }
	.legend span { display: inline-flex; align-items: center; gap: 0.28rem; }
	.dot { width: 9px; height: 9px; border-radius: 999px; display: inline-block; }
	.dot.completed { background: #10b981; }
	.dot.in_progress { background: #38bdf8; }
	.dot.blocked { background: #ef4444; }
	.dot.pending { background: #64748b; }

	.btn-add-custom {
		padding: 0.4rem 0.75rem;
		border-radius: 8px;
		border: 1px solid rgba(16, 185, 129, 0.4);
		background: rgba(16, 185, 129, 0.14);
		color: #10b981;
		font-weight: 700;
		font-size: 0.78rem;
		cursor: pointer;
	}

	.add-paso-form {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
		gap: 0.5rem;
		padding: 0.8rem;
		border-radius: 10px;
		background: var(--surface-1);
		border: 1px solid var(--border);
		margin-bottom: 0.85rem;
	}
	.add-paso-form input, .add-paso-form select, .step-editor input {
		padding: 0.4rem 0.55rem;
		border-radius: 7px;
		border: 1px solid var(--border);
		background: var(--surface-card);
		color: var(--text-1);
		font-size: 0.8rem;
	}
	.btn-save-custom {
		padding: 0.4rem 0.8rem;
		border-radius: 7px;
		border: none;
		background: #10b981;
		color: #052e16;
		font-weight: 700;
		font-size: 0.78rem;
		cursor: pointer;
	}

	.gantt-axis-row, .gantt-row {
		display: grid;
		grid-template-columns: minmax(250px, 1.3fr) minmax(240px, 1.4fr) 136px;
		gap: 0.75rem;
		align-items: center;
		min-width: 700px;
	}
	.gantt-axis-row {
		padding: 0.4rem 0.5rem;
		border-bottom: 1px solid var(--border);
		font-size: 0.71rem;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--text-muted);
		font-weight: 700;
	}
	.axis-dates { display: flex; justify-content: space-between; }
	.axis-label.right { text-align: right; }

	.fase-header {
		margin-top: 0.65rem;
		padding: 0.32rem 0.6rem;
		border-radius: 7px;
		background: rgba(56, 189, 248, 0.1);
		color: #38bdf8;
		font-size: 0.74rem;
		font-weight: 800;
		letter-spacing: 0.03em;
		text-transform: uppercase;
		min-width: 700px;
	}

	.gantt-row {
		padding: 0.55rem 0.5rem;
		border-bottom: 1px solid rgba(148, 163, 184, 0.14);
	}
	.gantt-row.is-blocked { background: rgba(239, 68, 68, 0.06); }
	.gantt-row.is-bottleneck { box-shadow: inset 3px 0 0 #38bdf8; }
	.gantt-row.is-blocked.is-bottleneck { box-shadow: inset 3px 0 0 #ef4444; }

	.step-title-line { display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap; }
	.step-num {
		font-size: 0.7rem;
		font-weight: 800;
		color: #38bdf8;
		background: rgba(56, 189, 248, 0.12);
		padding: 0.08rem 0.35rem;
		border-radius: 5px;
	}
	.step-title { font-size: 0.82rem; font-weight: 600; color: var(--text-1); }
	.mini-badge.custom {
		font-size: 0.66rem;
		font-weight: 700;
		padding: 0.08rem 0.35rem;
		border-radius: 999px;
		background: rgba(167, 139, 250, 0.2);
		color: #c4b5fd;
	}
	.step-meta { font-size: 0.73rem; color: var(--text-muted); margin-top: 0.12rem; }
	.dep-tags { color: #94a3b8; }
	.block-reason { font-size: 0.72rem; color: #f87171; font-weight: 600; margin-top: 0.15rem; }

	.track-bg {
		position: relative;
		height: 24px;
		background: rgba(148, 163, 184, 0.12);
		border-radius: 999px;
		overflow: visible;
	}
	.today-line {
		position: absolute;
		top: -4px;
		bottom: -4px;
		width: 2px;
		background: #ef4444;
		z-index: 2;
		pointer-events: none;
	}
	.today-tag {
		position: absolute;
		top: -13px;
		left: -10px;
		font-size: 0.6rem;
		font-weight: 800;
		color: #f87171;
		text-transform: uppercase;
	}
	.gantt-bar {
		position: absolute;
		top: 2px;
		height: 20px;
		border-radius: 999px;
		display: flex;
		align-items: center;
		padding: 0 0.45rem;
		overflow: hidden;
		white-space: nowrap;
		font-size: 0.68rem;
		font-weight: 700;
		color: #f8fafc;
	}
	.gantt-bar.completado { background: linear-gradient(90deg, #059669, #10b981); }
	.gantt-bar.en_curso { background: linear-gradient(90deg, #0284c7, #38bdf8); }
	.gantt-bar.bloqueado { background: linear-gradient(90deg, #b91c1c, #ef4444); }
	.gantt-bar.pendiente { background: #475569; }
	.bar-label { overflow: hidden; text-overflow: ellipsis; }

	.col-actions { display: flex; gap: 0.3rem; justify-content: flex-end; align-items: center; }
	.estado-step-select {
		padding: 0.25rem 0.35rem;
		border-radius: 7px;
		border: 1px solid var(--border);
		background: var(--surface-1);
		color: var(--text-1);
		font-size: 0.72rem;
		font-weight: 600;
	}
	.estado-step-select.bloqueado { border-color: rgba(239, 68, 68, 0.55); color: #f87171; }
	.estado-step-select.completado { border-color: rgba(16, 185, 129, 0.55); color: #34d399; }
	.estado-step-select.en_curso { border-color: rgba(56, 189, 248, 0.55); color: #38bdf8; }

	.btn-edit-step {
		padding: 0.24rem 0.45rem;
		border-radius: 7px;
		border: 1px solid var(--border);
		background: var(--surface-1);
		color: var(--text-1);
		cursor: pointer;
		font-size: 0.75rem;
	}

	.step-editor {
		display: flex;
		flex-wrap: wrap;
		gap: 0.6rem;
		align-items: flex-end;
		padding: 0.7rem 0.85rem;
		background: var(--surface-1);
		border-bottom: 1px solid var(--border);
		min-width: 700px;
	}
	.ed-field { display: flex; flex-direction: column; gap: 0.2rem; min-width: 120px; }
	.ed-field.wide { flex: 1; min-width: 210px; }
	.ed-field label { font-size: 0.68rem; color: var(--text-muted); font-weight: 600; }
	.ed-actions { display: flex; gap: 0.4rem; }
	.btn-del-step {
		padding: 0.4rem 0.7rem;
		border-radius: 7px;
		border: 1px solid rgba(239, 68, 68, 0.4);
		background: rgba(239, 68, 68, 0.14);
		color: #f87171;
		font-weight: 700;
		font-size: 0.78rem;
		cursor: pointer;
	}

	@media (max-width: 820px) {
		.rc-control-strip { grid-template-columns: 1fr; }
		.fecha-base-box { min-width: 0; }
	}
</style>
