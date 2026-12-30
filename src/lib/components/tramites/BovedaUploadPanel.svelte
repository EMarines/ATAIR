<script lang="ts">
	import { createEventDispatcher } from 'svelte';
	import { getFirebaseAuthHeaders } from '$lib/firebase/authHeaders';
	import {
		buildImmutableTramiteFilename,
		prepareFileForTramiteUpload
	} from '$lib/tramites/pdfImageConverter';
	import type { RequisitoEvaluado, TramiteExpediente } from '$lib/tramites/tramiteTypes';

	export let expediente: TramiteExpediente;
	export let requisitosDocs: RequisitoEvaluado[] = [];
	export let preselectedReqId = '';

	const dispatch = createEventDispatcher<{
		uploaded: {
			matchedRequisitoId: string | null;
			driveWebViewLink: string;
			driveFileName: string;
			iaResumen: string;
		};
	}>();

	let selectedFile: File | null = null;
	let requisitoId = '';
	let ineMode200 = false;
	let dragOver = false;
	let uploading = false;
	let stepLabel = '';
	let statusKind: '' | 'ok' | 'warn' | 'err' = '';
	let statusMessage = '';
	let driveNotConfigured = false;
	let localPdfFallback: { bytes: Uint8Array; fileName: string } | null = null;
	let lastPreselected = '';
	let fileInputEl: HTMLInputElement | null = null;

	$: if (preselectedReqId !== lastPreselected) {
		lastPreselected = preselectedReqId;
		requisitoId = preselectedReqId;
	}

	$: isImageSelected = Boolean(
		selectedFile &&
			((selectedFile.type || '').startsWith('image/') ||
				/\.(jpe?g|png|webp)$/i.test(selectedFile.name || ''))
	);

	function setFile(file: File | null) {
		selectedFile = file;
		statusKind = '';
		statusMessage = '';
		driveNotConfigured = false;
		localPdfFallback = null;
	}

	function onFileChange(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		setFile(input.files?.[0] || null);
	}

	function onDrop(e: DragEvent) {
		e.preventDefault();
		dragOver = false;
		const f = e.dataTransfer?.files?.[0] || null;
		setFile(f);
	}

	function triggerDownloadBytes(bytes: Uint8Array, fileName: string) {
		const copy = new Uint8Array(bytes.byteLength);
		copy.set(bytes);
		const blob = new Blob([copy], { type: 'application/pdf' });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = fileName;
		document.body.appendChild(a);
		a.click();
		document.body.removeChild(a);
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}

	async function handleLocalConvertOnly() {
		if (!selectedFile) return;
		uploading = true;
		statusKind = '';
		statusMessage = '';
		stepLabel = 'Convirtiendo a PDF tamaño Carta...';
		try {
			const prepared = await prepareFileForTramiteUpload(selectedFile, { ineMode200 });
			const safeFileName = buildImmutableTramiteFilename(
				requisitoId || undefined,
				selectedFile.name
			);
			localPdfFallback = { bytes: prepared.bytes, fileName: safeFileName };
			triggerDownloadBytes(prepared.bytes, safeFileName);
			statusKind = 'ok';
			statusMessage = `PDF Carta generado y descargado: ${safeFileName}${ineMode200 ? ' (Modo INE 200% color)' : ''}.`;
		} catch (err) {
			statusKind = 'err';
			statusMessage = err instanceof Error ? err.message : String(err);
		} finally {
			uploading = false;
			stepLabel = '';
		}
	}

	async function handleUploadAndAnalyze() {
		if (!selectedFile || !expediente?.id) return;
		uploading = true;
		statusKind = '';
		statusMessage = '';
		driveNotConfigured = false;
		localPdfFallback = null;

		try {
			stepLabel = isImageSelected
				? '1/4 Convirtiendo imagen a PDF Carta...'
				: '1/4 Preparando archivo PDF...';
			const prepared = await prepareFileForTramiteUpload(selectedFile, { ineMode200 });
			const safeFileName = buildImmutableTramiteFilename(
				requisitoId || undefined,
				selectedFile.name
			);

			stepLabel = '2/4 Solicitando sesión segura en Google Drive...';
			const authHeaders = await getFirebaseAuthHeaders();
			const initRes = await fetch('/api/tramites/ingest/init', {
				method: 'POST',
				headers: {
					...authHeaders,
					'Content-Type': 'application/json'
				},
				body: JSON.stringify({
					tramiteId: expediente.id,
					fileName: selectedFile.name,
					mimeType: 'application/pdf',
					sizeBytes: prepared.bytes.byteLength,
					requisitoId: requisitoId || undefined
				})
			});

			const initData = await initRes.json().catch(() => ({}));
			if (initRes.status === 503 && initData.code === 'drive_not_configured') {
				driveNotConfigured = true;
				localPdfFallback = { bytes: prepared.bytes, fileName: safeFileName };
				statusKind = 'warn';
				statusMessage =
					'Google Drive OAuth2 aún no está conectado (TASK-005 programada para mañana). Tu PDF Carta ya quedó listo localmente para descargarlo y probarlo.';
				return;
			}
			if (!initRes.ok || !initData.ok) {
				throw new Error(initData.error || `Error iniciando subida (${initRes.status})`);
			}

			stepLabel = '3/4 Subiendo directo a Google Drive...';
			const putBody = new Uint8Array(prepared.bytes.byteLength);
			putBody.set(prepared.bytes);
			const putRes = await fetch(initData.uploadUrl, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/pdf' },
				body: putBody
			});
			if (!putRes.ok) {
				throw new Error(`Google Drive rechazó la subida (HTTP ${putRes.status}).`);
			}
			const driveFile = (await putRes.json()) as { id?: string; webViewLink?: string };
			if (!driveFile?.id) {
				throw new Error('Google Drive no devolvió ID del archivo subido.');
			}

			stepLabel = '4/4 Leyendo con Gemini 2.5 Flash e indexando en Firestore...';
			const compRes = await fetch('/api/tramites/ingest/complete', {
				method: 'POST',
				headers: {
					...authHeaders,
					'Content-Type': 'application/json'
				},
				body: JSON.stringify({
					jobId: initData.jobId,
					tramiteId: expediente.id,
					driveFileId: driveFile.id,
					driveWebViewLink: driveFile.webViewLink,
					fileName: initData.safeFileName,
					requisitoId: requisitoId || undefined
				})
			});

			const compData = await compRes.json().catch(() => ({}));
			if (!compRes.ok || !compData.ok) {
				throw new Error(compData.error || `Error analizando con IA (${compRes.status})`);
			}

			statusKind = compData.jobStatus === 'needs_review' ? 'warn' : 'ok';
			statusMessage = `Archivado en Drive (${compData.driveFileName}). ${compData.iaResumen || ''}${
				compData.proposedDatosCount > 0
					? ` · ${compData.proposedDatosCount} dato(s) listo(s) para confirmar con 1 clic en Checklist.`
					: ''
			}`;

			dispatch('uploaded', {
				matchedRequisitoId: compData.matchedRequisitoId || null,
				driveWebViewLink: compData.driveWebViewLink,
				driveFileName: compData.driveFileName,
				iaResumen: compData.iaResumen || ''
			});

			selectedFile = null;
			if (fileInputEl) fileInputEl.value = '';
		} catch (err) {
			statusKind = 'err';
			statusMessage = err instanceof Error ? err.message : String(err);
		} finally {
			uploading = false;
			stepLabel = '';
		}
	}
</script>

<div class="boveda-upload-card">
	<div class="boveda-upload-head">
		<div>
			<h4>📤 Subida Directa a Google Drive + Lectura IA (Gemini 2.5 Flash)</h4>
			<p>
				PDFs se archivan directo en Drive; imágenes (JPG/PNG/WEBP) se convierten en tu navegador a <strong>PDF tamaño Carta</strong> antes de subir.
			</p>
		</div>
		{#if expediente.driveFolderUrl}
			<a
				href={expediente.driveFolderUrl}
				target="_blank"
				rel="noopener noreferrer"
				class="btn-open-drive-folder"
			>
				📂 Abrir Carpeta Drive
			</a>
		{/if}
	</div>

	<div
		class="dropzone"
		class:drag-over={dragOver}
		role="region"
		aria-label="Zona de carga de documentos"
		on:dragover|preventDefault={() => (dragOver = true)}
		on:dragleave={() => (dragOver = false)}
		on:drop={onDrop}
	>
		<input
			bind:this={fileInputEl}
			type="file"
			id="tramite-boveda-file"
			accept=".pdf,image/jpeg,image/png,image/webp"
			on:change={onFileChange}
			style="display:none;"
		/>
		<label for="tramite-boveda-file" class="dropzone-label">
			{#if selectedFile}
				<span class="dz-icon">{isImageSelected ? '🖼️' : '📕'}</span>
				<strong>{selectedFile.name}</strong>
				<span class="dz-sub">
					{(selectedFile.size / 1024).toFixed(0)} KB • {isImageSelected ? 'Se convertirá a PDF Carta' : 'PDF listo para archivar'} (clic para cambiar)
				</span>
			{:else}
				<span class="dz-icon">☁️</span>
				<strong>Arrastra aquí un PDF o foto, o haz clic para seleccionar</strong>
				<span class="dz-sub">Formatos aceptados: .pdf, .jpg, .png, .webp (máx. 50 MB · lectura IA hasta 25 MB)</span>
			{/if}
		</label>
	</div>

	<div class="upload-options-row">
		<div class="opt-field">
			<label for="boveda-req-select">Requisito destino</label>
			<select id="boveda-req-select" bind:value={requisitoId}>
				<option value="">🤖 Detección automática con IA</option>
				{#each requisitosDocs as r (r.id)}
					<option value={r.id}>[{r.parte}] {r.concepto}</option>
				{/each}
			</select>
		</div>

		<label class="ine-check">
			<input type="checkbox" bind:checked={ineMode200} />
			<span>🪪 Modo INE 200% a color (Carta — Notaría / Infonavit)</span>
		</label>
	</div>

	<div class="upload-actions-row">
		<button
			type="button"
			class="btn-upload-primary"
			disabled={!selectedFile || uploading}
			on:click={handleUploadAndAnalyze}
		>
			{#if uploading}
				⏳ {stepLabel || 'Procesando...'}
			{:else}
				📤 Convertir, Archivar en Drive y Analizar con IA
			{/if}
		</button>

		{#if isImageSelected}
			<button
				type="button"
				class="btn-upload-secondary"
				disabled={!selectedFile || uploading}
				on:click={handleLocalConvertOnly}
			>
				📄 Solo convertir a PDF Carta (descarga local)
			</button>
		{/if}
	</div>

	{#if statusMessage}
		<div class="upload-status {statusKind}">
			<span>{statusKind === 'ok' ? '✅' : statusKind === 'warn' ? '⚠️' : '❌'} {statusMessage}</span>
			{#if driveNotConfigured && localPdfFallback}
				<button
					type="button"
					class="btn-download-local"
					on:click={() => localPdfFallback && triggerDownloadBytes(localPdfFallback.bytes, localPdfFallback.fileName)}
				>
					⬇️ Descargar PDF Carta generado localmente
				</button>
			{/if}
		</div>
	{/if}
</div>

<style>
	.boveda-upload-card {
		background: var(--surface-1);
		border: 1px solid var(--border);
		border-radius: 12px;
		padding: 1rem;
		margin-bottom: 1rem;
	}

	.boveda-upload-head {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 0.75rem;
		flex-wrap: wrap;
		margin-bottom: 0.8rem;
	}

	.boveda-upload-head h4 {
		margin: 0 0 0.2rem;
		font-size: 0.92rem;
		color: var(--text-1);
	}

	.boveda-upload-head p {
		margin: 0;
		font-size: 0.76rem;
		color: var(--text-muted);
	}

	.btn-open-drive-folder {
		padding: 0.35rem 0.7rem;
		border-radius: 8px;
		border: 1px solid rgba(56, 189, 248, 0.45);
		background: rgba(56, 189, 248, 0.12);
		color: #38bdf8;
		font-size: 0.76rem;
		font-weight: 700;
		text-decoration: none;
		white-space: nowrap;
	}

	.dropzone {
		border: 1.5px dashed var(--border);
		border-radius: 10px;
		background: var(--surface-card);
		transition: border-color 0.2s ease, background 0.2s ease;
	}
	.dropzone.drag-over {
		border-color: #6366f1;
		background: rgba(99, 102, 241, 0.08);
	}

	.dropzone-label {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.25rem;
		padding: 1.25rem 1rem;
		cursor: pointer;
		text-align: center;
		color: var(--text-1);
		font-size: 0.84rem;
	}

	.dz-icon {
		font-size: 1.6rem;
	}

	.dz-sub {
		font-size: 0.74rem;
		color: var(--text-muted);
	}

	.upload-options-row {
		display: flex;
		align-items: flex-end;
		gap: 0.9rem;
		flex-wrap: wrap;
		margin-top: 0.8rem;
	}

	.opt-field {
		display: flex;
		flex-direction: column;
		gap: 0.2rem;
		flex: 1;
		min-width: 240px;
	}

	.opt-field label {
		font-size: 0.72rem;
		font-weight: 600;
		color: var(--text-muted);
	}

	.opt-field select {
		padding: 0.42rem 0.55rem;
		border-radius: 8px;
		border: 1px solid var(--border);
		background: var(--surface-card);
		color: var(--text-1);
		font-size: 0.8rem;
	}

	.ine-check {
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
		font-size: 0.78rem;
		color: var(--text-1);
		cursor: pointer;
		padding: 0.42rem 0.65rem;
		border-radius: 8px;
		border: 1px solid var(--border);
		background: var(--surface-card);
	}

	.upload-actions-row {
		display: flex;
		align-items: center;
		gap: 0.55rem;
		flex-wrap: wrap;
		margin-top: 0.85rem;
	}

	.btn-upload-primary {
		padding: 0.5rem 0.95rem;
		border-radius: 8px;
		border: none;
		background: linear-gradient(135deg, #6366f1, #2563eb);
		color: #fff;
		font-size: 0.8rem;
		font-weight: 700;
		cursor: pointer;
	}
	.btn-upload-primary:disabled {
		opacity: 0.55;
		cursor: not-allowed;
	}

	.btn-upload-secondary {
		padding: 0.48rem 0.8rem;
		border-radius: 8px;
		border: 1px solid var(--border);
		background: var(--surface-card);
		color: var(--text-1);
		font-size: 0.78rem;
		font-weight: 600;
		cursor: pointer;
	}
	.btn-upload-secondary:disabled {
		opacity: 0.55;
		cursor: not-allowed;
	}

	.upload-status {
		margin-top: 0.75rem;
		padding: 0.6rem 0.75rem;
		border-radius: 8px;
		font-size: 0.78rem;
		display: flex;
		flex-direction: column;
		gap: 0.45rem;
	}
	.upload-status.ok {
		background: rgba(16, 185, 129, 0.14);
		border: 1px solid rgba(16, 185, 129, 0.4);
		color: #6ee7b7;
	}
	.upload-status.warn {
		background: rgba(245, 158, 11, 0.14);
		border: 1px solid rgba(245, 158, 11, 0.4);
		color: #fde68a;
	}
	.upload-status.err {
		background: rgba(239, 68, 68, 0.14);
		border: 1px solid rgba(239, 68, 68, 0.4);
		color: #fca5a5;
	}

	.btn-download-local {
		align-self: flex-start;
		padding: 0.35rem 0.7rem;
		border-radius: 7px;
		border: 1px solid rgba(245, 158, 11, 0.6);
		background: rgba(245, 158, 11, 0.2);
		color: #fef3c7;
		font-size: 0.76rem;
		font-weight: 700;
		cursor: pointer;
	}
</style>
