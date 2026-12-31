<script lang="ts">
	import { createEventDispatcher } from 'svelte';
	import { fade } from 'svelte/transition';
	import { contactsStore, propertiesStore } from '$lib/stores/dataStore';
	import {
		CONFIG_DEFAULT_VENTA,
		evaluarRequisitosTramite
	} from '$lib/tramites/motorRequisitos';
	import {
		buildAutoFolderName,
		extractPropertyAutofill,
		filterCrmContacts,
		filterCrmProperties,
		getPropertyDisplayLocation,
		MIN_CRM_SEARCH_CHARS
	} from '$lib/tramites/nuevoTramiteUtils';
	import type {
		ConfiguracionMaestraTramites,
		ConfiguracionTramite
	} from '$lib/tramites/tramiteTypes';
	import type { Contact, Property } from '$lib/types';
	import type { CrearTramitePayload } from '$lib/tramites/tramiteService';
	import ConfiguradorParametrico from './ConfiguradorParametrico.svelte';

	export let open = false;
	export let saving = false;
	export let configMaestra: ConfiguracionMaestraTramites | undefined = undefined;

	const dispatch = createEventDispatcher<{
		close: void;
		submit: CrearTramitePayload;
	}>();

	let wasOpen = false;
	let config: ConfiguracionTramite = {
		...CONFIG_DEFAULT_VENTA,
		comprador: { ...CONFIG_DEFAULT_VENTA.comprador },
		vendedor: { ...CONFIG_DEFAULT_VENTA.vendedor }
	};

	let buyerSearch = '';
	let selectedBuyerId = '';
	let compradorNombre = '';
	let compradorTelefono = '';
	let compradorEmail = '';

	let sellerSearch = '';
	let selectedSellerId = '';
	let vendedorNombre = '';
	let vendedorTelefono = '';
	let vendedorEmail = '';

	let propSearch = '';
	let selectedPropertyId = '';
	let selectedPropertyTitle = '';
	let calle = '';
	let numeroOficial = '';
	let colonia = '';
	let codigoPostal = '';
	let ciudad = 'Chihuahua';
	let precioORenta = 0;
	let superficieTerrenoM2 = 0;
	let superficieConstruccionM2 = 0;

	function resetForm() {
		config = {
			...CONFIG_DEFAULT_VENTA,
			comprador: { ...CONFIG_DEFAULT_VENTA.comprador },
			vendedor: { ...CONFIG_DEFAULT_VENTA.vendedor }
		};
		buyerSearch = '';
		selectedBuyerId = '';
		compradorNombre = '';
		compradorTelefono = '';
		compradorEmail = '';

		sellerSearch = '';
		selectedSellerId = '';
		vendedorNombre = '';
		vendedorTelefono = '';
		vendedorEmail = '';

		propSearch = '';
		selectedPropertyId = '';
		selectedPropertyTitle = '';
		calle = '';
		numeroOficial = '';
		colonia = '';
		codigoPostal = '';
		ciudad = 'Chihuahua';
		precioORenta = 0;
		superficieTerrenoM2 = 0;
		superficieConstruccionM2 = 0;
	}

	$: if (open && !wasOpen) {
		wasOpen = true;
		resetForm();
	} else if (!open && wasOpen) {
		wasOpen = false;
	}

	$: selectedBuyer = selectedBuyerId
		? (($contactsStore || []).find((x) => x.id === selectedBuyerId) as Contact | undefined) || null
		: null;
	$: selectedSeller = selectedSellerId
		? (($contactsStore || []).find((x) => x.id === selectedSellerId) as Contact | undefined) || null
		: null;
	$: selectedProperty = selectedPropertyId
		? (($propertiesStore || []).find(
				(x) => (x.docId || x.id || x.public_id) === selectedPropertyId
			) as Property | undefined) || null
		: null;

	// Carpeta 100% automática: Apellido Comprador - Apellido Vendedor
	$: folderName = buildAutoFolderName(selectedBuyer, selectedSeller);

	$: buyerSearchState = filterCrmContacts($contactsStore || [], buyerSearch, 10);
	$: sellerSearchState = filterCrmContacts($contactsStore || [], sellerSearch, 10);
	$: propSearchState = filterCrmProperties($propertiesStore || [], propSearch, 10);

	$: missingItems = [
		!selectedBuyer ? (config.tipoOperacion === 'arrendamiento' ? 'Arrendatario' : 'Comprador') : null,
		!selectedSeller ? (config.tipoOperacion === 'arrendamiento' ? 'Arrendador' : 'Vendedor') : null,
		!selectedProperty ? 'Inmueble' : null
	].filter((x): x is string => Boolean(x));

	$: canSubmit = Boolean(selectedBuyer && selectedSeller && selectedProperty && folderName && !saving);

	function onSelectBuyerContact(c: Contact) {
		if (!c.id) return;
		selectedBuyerId = c.id;
		buyerSearch = '';
		compradorNombre = `${c.name || ''} ${c.lastname || ''}`.trim();
		compradorTelefono = String(c.telephon || '').trim();
		compradorEmail = String(c.email || '').trim();
	}

	function clearBuyer() {
		selectedBuyerId = '';
		buyerSearch = '';
		compradorNombre = '';
		compradorTelefono = '';
		compradorEmail = '';
	}

	function onSelectSellerContact(c: Contact) {
		if (!c.id) return;
		selectedSellerId = c.id;
		sellerSearch = '';
		vendedorNombre = `${c.name || ''} ${c.lastname || ''}`.trim();
		vendedorTelefono = String(c.telephon || '').trim();
		vendedorEmail = String(c.email || '').trim();
	}

	function clearSeller() {
		selectedSellerId = '';
		sellerSearch = '';
		vendedorNombre = '';
		vendedorTelefono = '';
		vendedorEmail = '';
	}

	function onSelectProperty(p: Property) {
		const data = extractPropertyAutofill(p);
		selectedPropertyId = data.propertyId;
		selectedPropertyTitle = data.clave ? `${data.clave} · ${data.title || data.colonia}` : data.title || data.colonia;
		propSearch = '';
		calle = data.calle;
		numeroOficial = data.numeroOficial;
		colonia = data.colonia;
		codigoPostal = data.codigoPostal;
		ciudad = data.ciudad;
		precioORenta = data.precioORenta;
		superficieTerrenoM2 = data.superficieTerrenoM2;
		superficieConstruccionM2 = data.superficieConstruccionM2;
	}

	function clearProperty() {
		selectedPropertyId = '';
		selectedPropertyTitle = '';
		propSearch = '';
		calle = '';
		numeroOficial = '';
		colonia = '';
		codigoPostal = '';
		ciudad = 'Chihuahua';
		precioORenta = 0;
		superficieTerrenoM2 = 0;
		superficieConstruccionM2 = 0;
	}

	function handleKeydown(e: KeyboardEvent) {
		if (open && e.key === 'Escape') {
			dispatch('close');
		}
	}

	function handleSubmit() {
		if (!selectedBuyer || !selectedSeller || !selectedProperty || !folderName) {
			return;
		}
		dispatch('submit', {
			folderName,
			configuracion: config,
			compradorNombre,
			compradorTelefono,
			compradorEmail,
			compradorContactId: selectedBuyerId,
			vendedorNombre,
			vendedorTelefono,
			vendedorEmail,
			vendedorContactId: selectedSellerId,
			propertyId: selectedPropertyId,
			calle,
			numeroOficial,
			colonia,
			codigoPostal,
			ciudad,
			superficieTerrenoM2: Number(superficieTerrenoM2) || 0,
			superficieConstruccionM2: Number(superficieConstruccionM2) || 0,
			precioORenta: Number(precioORenta) || 0
		});
	}

	$: previewEval = evaluarRequisitosTramite(config, null, configMaestra);
</script>

<svelte:window on:keydown={handleKeydown} />

{#if open}
	<div
		class="modal-backdrop"
		role="dialog"
		aria-modal="true"
		aria-labelledby="nuevo-tramite-title"
		transition:fade={{ duration: 150 }}
	>
		<div class="modal-card">
			<div class="modal-header">
				<div>
					<span class="modal-tag">Expediente Paramétrico Firestore</span>
					<h2 id="nuevo-tramite-title">➕ Nuevo Trámite / Contrato Inmobiliario</h2>
				</div>
				<button type="button" class="btn-close" aria-label="Cerrar modal" on:click={() => dispatch('close')}>
					✕
				</button>
			</div>

			<div class="modal-body">
				<!-- VISTA PREVIA EN VIVO DEL MOTOR -->
				<div class="live-motor-bar">
					<span>⚡ Motor de Reglas Activo:</span>
					<strong>{previewEval.resumen.totalDocs} documentos</strong>
					<span>•</span>
					<strong>{previewEval.resumen.totalDatos} datos obligatorios</strong>
					{#if previewEval.alertas.length > 0}
						<span>•</span>
						<strong class="alert-text">{previewEval.alertas.length} alertas legales detectadas</strong>
					{/if}
				</div>

				<!-- CONFIGURADOR PARAMÉTRICO -->
				<ConfiguradorParametrico
					{config}
					alertas={previewEval.alertas}
					compact={true}
					on:change={(e) => (config = e.detail.config)}
				/>

				<!-- IDENTIFICACIÓN DE LAS PARTES E INMUEBLE (SSOT CRM) -->
				<div class="modal-section">
					<h3>Datos Base del Expediente (Obligatorio vincular desde CRM ATAIR)</h3>

					<!-- CARPETA AUTOMÁTICA SOLO LECTURA -->
					<div class="form-row">
						<div class="form-field full">
							<div class="label-row">
								<label for="nuevo-folder">Nombre de Carpeta / Expediente</label>
								<span class="auto-badge">🔒 Automático (Apellido Comprador - Apellido Vendedor)</span>
							</div>
							<input
								id="nuevo-folder"
								type="text"
								readonly
								class="readonly-input"
								value={folderName}
								placeholder="Se generará automáticamente al elegir Comprador y Vendedor del CRM"
							/>
						</div>
					</div>

					<div class="dual-parties">
						<!-- COMPRADOR / ARRENDATARIO -->
						<div class="party-box">
							<div class="party-box-title">
								🛒 {config.tipoOperacion === 'arrendamiento' ? 'Arrendatario (Inquilino)' : 'Comprador'}
								<span class="req-pill">CRM</span>
							</div>

							{#if !selectedBuyer}
								<div class="crm-picker">
									<input
										type="text"
										placeholder="Buscar en CRM (mín. {MIN_CRM_SEARCH_CHARS} letras, tel o correo)..."
										bind:value={buyerSearch}
									/>

									{#if !buyerSearchState.active}
										<div class="search-hint">
											Escribe al menos {MIN_CRM_SEARCH_CHARS} caracteres para buscar en el CRM.
											<a href="/contacts/new" target="_blank" rel="noopener noreferrer" class="inline-cta">
												➕ Alta de Contacto ↗
											</a>
										</div>
									{:else if buyerSearchState.results.length > 0}
										<div class="search-results">
											{#each buyerSearchState.results as c (c.id)}
												<button
													type="button"
													class="search-result-item"
													on:click={() => onSelectBuyerContact(c)}
												>
													<strong>{c.name} {c.lastname}</strong>
													<span class="result-meta">
														📞 {c.telephon || 'Sin tel'} · ✉️ {c.email || 'Sin correo'}
													</span>
												</button>
											{/each}
										</div>
										<div class="search-foot">
											<span>¿No es ninguno?</span>
											<a href="/contacts/new" target="_blank" rel="noopener noreferrer" class="inline-cta">
												➕ Ir a Alta de Contacto ↗
											</a>
										</div>
									{:else}
										<div class="empty-match">
											<p>No encontramos ningún contacto con “{buyerSearch.trim()}”.</p>
											<a href="/contacts/new" target="_blank" rel="noopener noreferrer" class="btn-alta">
												➕ Ir a Alta de Contacto ↗
											</a>
											<small>Se abre en nueva pestaña; al guardarlo aparecerá aquí automáticamente sin perder tu avance.</small>
										</div>
									{/if}
								</div>
							{:else}
								<div class="selected-chip">
									<div class="chip-info">
										<span class="chip-tag">✓ Vinculado al CRM</span>
										<strong>{compradorNombre}</strong>
									</div>
									<button type="button" class="btn-change" on:click={clearBuyer}>Cambiar</button>
								</div>

								{#if !selectedBuyer.telephon?.trim() || !selectedBuyer.email?.trim()}
									<div class="missing-contact-warn">
										<span>
											⚠️ Ficha incompleta ({!selectedBuyer.telephon?.trim() ? 'sin teléfono' : ''}{!selectedBuyer.telephon?.trim() && !selectedBuyer.email?.trim() ? ' y ' : ''}{!selectedBuyer.email?.trim() ? 'sin correo' : ''}).
										</span>
										<a
											href={`/contact/${selectedBuyer.id}`}
											target="_blank"
											rel="noopener noreferrer"
											class="inline-cta"
										>
											✏️ Completar ficha en CRM ↗
										</a>
									</div>
								{/if}

								<div class="form-field">
									<label for="comp-nom">Nombre completo</label>
									<input id="comp-nom" type="text" readonly class="readonly-input" value={compradorNombre} />
								</div>
								<div class="form-field">
									<label for="comp-tel">Teléfono / WhatsApp</label>
									<input
										id="comp-tel"
										type="text"
										bind:value={compradorTelefono}
										placeholder="Ej. 614 123 4567"
									/>
								</div>
								<div class="form-field">
									<label for="comp-mail">Correo electrónico</label>
									<input
										id="comp-mail"
										type="email"
										bind:value={compradorEmail}
										placeholder="correo@ejemplo.com"
									/>
								</div>
							{/if}
						</div>

						<!-- VENDEDOR / ARRENDADOR -->
						<div class="party-box">
							<div class="party-box-title">
								🏷️ {config.tipoOperacion === 'arrendamiento' ? 'Arrendador (Propietario)' : 'Vendedor (Propietario)'}
								<span class="req-pill">CRM</span>
							</div>

							{#if !selectedSeller}
								<div class="crm-picker">
									<input
										type="text"
										placeholder="Buscar en CRM (mín. {MIN_CRM_SEARCH_CHARS} letras, tel o correo)..."
										bind:value={sellerSearch}
									/>

									{#if !sellerSearchState.active}
										<div class="search-hint">
											Escribe al menos {MIN_CRM_SEARCH_CHARS} caracteres para buscar en el CRM.
											<a href="/contacts/new" target="_blank" rel="noopener noreferrer" class="inline-cta">
												➕ Alta de Contacto ↗
											</a>
										</div>
									{:else if sellerSearchState.results.length > 0}
										<div class="search-results">
											{#each sellerSearchState.results as c (c.id)}
												<button
													type="button"
													class="search-result-item"
													on:click={() => onSelectSellerContact(c)}
												>
													<strong>{c.name} {c.lastname}</strong>
													<span class="result-meta">
														📞 {c.telephon || 'Sin tel'} · ✉️ {c.email || 'Sin correo'}
													</span>
												</button>
											{/each}
										</div>
										<div class="search-foot">
											<span>¿No es ninguno?</span>
											<a href="/contacts/new" target="_blank" rel="noopener noreferrer" class="inline-cta">
												➕ Ir a Alta de Contacto ↗
											</a>
										</div>
									{:else}
										<div class="empty-match">
											<p>No encontramos ningún contacto con “{sellerSearch.trim()}”.</p>
											<a href="/contacts/new" target="_blank" rel="noopener noreferrer" class="btn-alta">
												➕ Ir a Alta de Contacto ↗
											</a>
											<small>Se abre en nueva pestaña; al guardarlo aparecerá aquí automáticamente sin perder tu avance.</small>
										</div>
									{/if}
								</div>
							{:else}
								<div class="selected-chip">
									<div class="chip-info">
										<span class="chip-tag">✓ Vinculado al CRM</span>
										<strong>{vendedorNombre}</strong>
									</div>
									<button type="button" class="btn-change" on:click={clearSeller}>Cambiar</button>
								</div>

								{#if !selectedSeller.telephon?.trim() || !selectedSeller.email?.trim()}
									<div class="missing-contact-warn">
										<span>
											⚠️ Ficha incompleta ({!selectedSeller.telephon?.trim() ? 'sin teléfono' : ''}{!selectedSeller.telephon?.trim() && !selectedSeller.email?.trim() ? ' y ' : ''}{!selectedSeller.email?.trim() ? 'sin correo' : ''}).
										</span>
										<a
											href={`/contact/${selectedSeller.id}`}
											target="_blank"
											rel="noopener noreferrer"
											class="inline-cta"
										>
											✏️ Completar ficha en CRM ↗
										</a>
									</div>
								{/if}

								<div class="form-field">
									<label for="vend-nom">Nombre completo</label>
									<input id="vend-nom" type="text" readonly class="readonly-input" value={vendedorNombre} />
								</div>
								<div class="form-field">
									<label for="vend-tel">Teléfono / WhatsApp</label>
									<input
										id="vend-tel"
										type="text"
										bind:value={vendedorTelefono}
										placeholder="Ej. 614 987 6543"
									/>
								</div>
								<div class="form-field">
									<label for="vend-mail">Correo electrónico</label>
									<input
										id="vend-mail"
										type="email"
										bind:value={vendedorEmail}
										placeholder="correo@ejemplo.com"
									/>
								</div>
							{/if}
						</div>
					</div>

					<!-- INMUEBLE Y MONTO (CRM OBLIGATORIO) -->
					<div class="property-box">
						<div class="party-box-title">
							🏠 Inmueble Objeto de la Operación
							<span class="req-pill">CRM</span>
						</div>

						{#if !selectedProperty}
							<div class="crm-picker">
								<input
									type="text"
									placeholder="Escribe al menos {MIN_CRM_SEARCH_CHARS} caracteres (título, clave, colonia o calle)..."
									bind:value={propSearch}
								/>

								{#if !propSearchState.active}
									<div class="search-hint">
										Escribe al menos {MIN_CRM_SEARCH_CHARS} caracteres para buscar en el catálogo.
										<a href="/subir-propiedad" target="_blank" rel="noopener noreferrer" class="inline-cta">
											➕ Ir a Alta de Inmueble ↗
										</a>
									</div>
								{:else if propSearchState.results.length > 0}
									<div class="search-results">
										{#each propSearchState.results as p (p.docId || p.id || p.public_id)}
											<button
												type="button"
												class="search-result-item"
												on:click={() => onSelectProperty(p)}
											>
												<strong>
													{p.claveMH || p.claveEB || p.public_id || 'INM'} · {p.title || getPropertyDisplayLocation(p)}
												</strong>
												<span class="result-meta">
													📍 {getPropertyDisplayLocation(p) || 'Sin colonia'} · $ {(Number(p.price || 0)).toLocaleString('es-MX')} MXN
												</span>
											</button>
										{/each}
									</div>
									<div class="search-foot">
										<span>¿No aparece la propiedad?</span>
										<a href="/subir-propiedad" target="_blank" rel="noopener noreferrer" class="inline-cta">
											➕ Ir a Alta de Inmueble ↗
										</a>
									</div>
								{:else}
									<div class="empty-match">
										<p>No encontramos ningún inmueble con “{propSearch.trim()}”.</p>
										<a href="/subir-propiedad" target="_blank" rel="noopener noreferrer" class="btn-alta">
											➕ Ir a Alta de Inmueble ↗
										</a>
										<small>Se abre en nueva pestaña; al publicarlo aparecerá aquí automáticamente sin perder tu avance.</small>
									</div>
								{/if}
							</div>
						{:else}
							<div class="selected-chip">
								<div class="chip-info">
									<span class="chip-tag">✓ Inmueble vinculado al CRM</span>
									<strong>{selectedPropertyTitle || selectedPropertyId}</strong>
								</div>
								<button type="button" class="btn-change" on:click={clearProperty}>Cambiar</button>
							</div>

							<div class="form-grid-4">
								<div class="form-field span-2">
									<label for="inm-calle">Calle / Dirección</label>
									<input id="inm-calle" type="text" bind:value={calle} placeholder="Ej. Calle Cedro" />
								</div>
								<div class="form-field">
									<label for="inm-num">No. Exterior</label>
									<input id="inm-num" type="text" bind:value={numeroOficial} placeholder="Ej. 1514-1" />
								</div>
								<div class="form-field">
									<label for="inm-col">Colonia</label>
									<input id="inm-col" type="text" bind:value={colonia} placeholder="Ej. Las Granjas" />
								</div>
								<div class="form-field">
									<label for="inm-cp">C.P.</label>
									<input id="inm-cp" type="text" bind:value={codigoPostal} placeholder="Ej. 31160" />
								</div>
								<div class="form-field">
									<label for="inm-terr">Terreno (m²)</label>
									<input id="inm-terr" type="number" min="0" bind:value={superficieTerrenoM2} />
								</div>
								<div class="form-field">
									<label for="inm-const">Construcción (m²)</label>
									<input id="inm-const" type="number" min="0" bind:value={superficieConstruccionM2} />
								</div>
								<div class="form-field">
									<label for="inm-ciu">Ciudad</label>
									<input id="inm-ciu" type="text" bind:value={ciudad} />
								</div>
								<div class="form-field span-2">
									<label for="inm-precio">
										{config.tipoOperacion === 'arrendamiento'
											? 'Renta Mensual Pactada ($ MXN)'
											: 'Precio Pactado ($ MXN)'}
									</label>
									<input
										id="inm-precio"
										type="number"
										min="0"
										bind:value={precioORenta}
										placeholder="Ej. 2150000"
									/>
								</div>
							</div>
						{/if}
					</div>
				</div>
			</div>

			<div class="modal-footer">
				{#if missingItems.length > 0}
					<span class="missing-pill">
						Falta seleccionar desde CRM: <strong>{missingItems.join(', ')}</strong>
					</span>
				{/if}
				<div class="footer-btns">
					<button type="button" class="btn-cancel" on:click={() => dispatch('close')} disabled={saving}>
						Cancelar
					</button>
					<button type="button" class="btn-save" on:click={handleSubmit} disabled={!canSubmit}>
						{saving ? 'Guardando en Firestore...' : '✓ Crear Expediente y Generar Checklist'}
					</button>
				</div>
			</div>
		</div>
	</div>
{/if}

<style>
	.modal-backdrop {
		position: fixed;
		inset: 0;
		background: rgba(0, 0, 0, 0.72);
		backdrop-filter: blur(4px);
		z-index: 9500;
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 1rem;
	}

	.modal-card {
		background: var(--surface-1);
		border: 1px solid var(--border);
		border-radius: 14px;
		width: 100%;
		max-width: 960px;
		max-height: 92vh;
		display: flex;
		flex-direction: column;
		overflow: hidden;
		box-shadow: 0 20px 50px rgba(0, 0, 0, 0.5);
	}

	.modal-header {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		padding: 1.15rem 1.4rem;
		border-bottom: 1px solid var(--border);
	}

	.modal-tag {
		font-size: 0.7rem;
		font-weight: 700;
		text-transform: uppercase;
		color: #818cf8;
	}

	.modal-header h2 {
		font-size: 1.25rem;
		font-weight: 700;
		color: var(--text-1);
		margin: 0.2rem 0 0;
	}

	.btn-close {
		background: var(--surface-card);
		border: 1px solid var(--border);
		color: var(--text-1);
		width: 32px;
		height: 32px;
		border-radius: 8px;
		cursor: pointer;
		font-weight: 700;
	}

	.modal-body {
		padding: 1.25rem 1.4rem;
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		gap: 1.15rem;
	}

	.live-motor-bar {
		display: flex;
		align-items: center;
		gap: 0.6rem;
		flex-wrap: wrap;
		padding: 0.65rem 0.9rem;
		border-radius: 8px;
		background: rgba(99, 102, 241, 0.1);
		border: 1px solid rgba(99, 102, 241, 0.35);
		font-size: 0.82rem;
		color: var(--text-1);
	}

	.alert-text {
		color: #f59e0b;
	}

	.modal-section {
		background: var(--surface-card);
		border: 1px solid var(--border);
		border-radius: 10px;
		padding: 1rem;
		display: flex;
		flex-direction: column;
		gap: 0.9rem;
	}

	.modal-section h3 {
		font-size: 0.92rem;
		font-weight: 700;
		color: var(--text-1);
		margin: 0;
	}

	.label-row {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.auto-badge {
		font-size: 0.7rem;
		font-weight: 700;
		color: #34d399;
		background: rgba(16, 185, 129, 0.14);
		border: 1px solid rgba(16, 185, 129, 0.35);
		padding: 0.15rem 0.5rem;
		border-radius: 999px;
	}

	.dual-parties {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
		gap: 0.9rem;
	}

	.party-box,
	.property-box {
		background: var(--surface-1);
		border: 1px solid var(--border);
		border-radius: 8px;
		padding: 0.85rem;
		display: flex;
		flex-direction: column;
		gap: 0.65rem;
	}

	.party-box-title {
		display: flex;
		align-items: center;
		justify-content: space-between;
		font-size: 0.84rem;
		font-weight: 700;
		color: var(--text-1);
	}

	.req-pill {
		font-size: 0.65rem;
		font-weight: 800;
		letter-spacing: 0.05em;
		color: #38bdf8;
		background: rgba(56, 189, 248, 0.14);
		border: 1px solid rgba(56, 189, 248, 0.3);
		padding: 0.12rem 0.45rem;
		border-radius: 999px;
	}

	.crm-picker {
		display: flex;
		flex-direction: column;
		gap: 0.45rem;
	}

	.crm-picker input,
	.form-field input {
		width: 100%;
		padding: 0.48rem 0.7rem;
		border-radius: 7px;
		border: 1px solid var(--input-border, var(--border));
		background: var(--input-bg, var(--surface-1));
		color: var(--input-text, var(--text-1));
		font-size: 0.82rem;
		outline: none;
		box-sizing: border-box;
	}

	.readonly-input {
		opacity: 0.82;
		cursor: not-allowed;
		font-weight: 600;
	}

	.search-hint {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		flex-wrap: wrap;
		font-size: 0.74rem;
		color: var(--text-muted);
	}

	.search-results {
		display: flex;
		flex-direction: column;
		gap: 0.3rem;
		max-height: 190px;
		overflow-y: auto;
	}

	.search-result-item {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.12rem;
		width: 100%;
		text-align: left;
		padding: 0.5rem 0.65rem;
		border-radius: 7px;
		border: 1px solid var(--border);
		background: var(--surface-card);
		color: var(--text-1);
		cursor: pointer;
		font-size: 0.8rem;
		transition: border-color 0.14s, background 0.14s;
	}

	.search-result-item:hover {
		border-color: #38bdf8;
		background: rgba(56, 189, 248, 0.08);
	}

	.result-meta {
		font-size: 0.72rem;
		color: var(--text-muted);
	}

	.search-foot {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		font-size: 0.73rem;
		color: var(--text-muted);
		padding-top: 0.25rem;
	}

	.empty-match {
		padding: 0.7rem;
		border-radius: 8px;
		border: 1px dashed rgba(245, 158, 11, 0.45);
		background: rgba(245, 158, 11, 0.08);
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		align-items: flex-start;
		font-size: 0.78rem;
		color: var(--text-1);
	}

	.empty-match p {
		margin: 0;
	}

	.empty-match small {
		font-size: 0.7rem;
		color: var(--text-muted);
	}

	.btn-alta {
		display: inline-flex;
		align-items: center;
		gap: 0.3rem;
		padding: 0.38rem 0.75rem;
		border-radius: 7px;
		background: #0284c7;
		color: #ffffff;
		font-weight: 700;
		font-size: 0.78rem;
		text-decoration: none;
	}

	.inline-cta {
		color: #38bdf8;
		font-weight: 700;
		text-decoration: none;
		white-space: nowrap;
	}

	.inline-cta:hover {
		text-decoration: underline;
	}

	.selected-chip {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.6rem;
		padding: 0.5rem 0.7rem;
		border-radius: 8px;
		background: rgba(16, 185, 129, 0.12);
		border: 1px solid rgba(16, 185, 129, 0.35);
	}

	.chip-info {
		display: flex;
		flex-direction: column;
		gap: 0.1rem;
		font-size: 0.82rem;
		color: var(--text-1);
	}

	.chip-tag {
		font-size: 0.68rem;
		font-weight: 700;
		color: #34d399;
	}

	.btn-change {
		padding: 0.3rem 0.6rem;
		border-radius: 6px;
		border: 1px solid var(--border);
		background: var(--surface-card);
		color: var(--text-1);
		font-size: 0.73rem;
		font-weight: 600;
		cursor: pointer;
	}

	.missing-contact-warn {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		padding: 0.45rem 0.65rem;
		border-radius: 7px;
		background: rgba(245, 158, 11, 0.12);
		border: 1px solid rgba(245, 158, 11, 0.38);
		font-size: 0.73rem;
		color: #fbbf24;
	}

	.form-field {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	.form-field label {
		font-size: 0.74rem;
		font-weight: 600;
		color: var(--text-muted);
	}

	.form-grid-4 {
		display: grid;
		grid-template-columns: repeat(4, 1fr);
		gap: 0.65rem;
	}

	.span-2 {
		grid-column: span 2;
	}

	@media (max-width: 680px) {
		.form-grid-4 {
			grid-template-columns: 1fr;
		}
		.span-2 {
			grid-column: span 1;
		}
		.modal-footer {
			flex-direction: column;
			align-items: stretch;
		}
	}

	.modal-footer {
		display: flex;
		justify-content: space-between;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.75rem;
		padding: 0.95rem 1.4rem;
		border-top: 1px solid var(--border);
		background: var(--surface-card);
	}

	.missing-pill {
		font-size: 0.77rem;
		color: #fbbf24;
		background: rgba(245, 158, 11, 0.12);
		border: 1px solid rgba(245, 158, 11, 0.3);
		padding: 0.32rem 0.68rem;
		border-radius: 999px;
	}

	.footer-btns {
		display: flex;
		gap: 0.65rem;
		margin-left: auto;
	}

	.btn-cancel {
		padding: 0.55rem 1rem;
		border-radius: 8px;
		border: 1px solid var(--border);
		background: var(--surface-1);
		color: var(--text-1);
		font-weight: 600;
		cursor: pointer;
	}

	.btn-save {
		padding: 0.55rem 1.2rem;
		border-radius: 8px;
		border: none;
		background: #10b981;
		color: #ffffff;
		font-weight: 700;
		cursor: pointer;
	}

	.btn-save:disabled {
		opacity: 0.45;
		cursor: not-allowed;
	}
</style>
