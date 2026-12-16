<script lang="ts">
	import { toComaSep } from '$lib/functions/format';
	import {
		formatPaymentRestrictionBadge,
		isPausedProperty,
		resolvePropertyStatusKey
	} from '$lib/functions/propertyMatching';
	import { needsEBReconfirmation } from '$lib/functions/propertiesEB';
	import type { Property } from '$types';
	import { onMount } from 'svelte';

	export let property: Property;
	export let selectable = false;
	export let onSelect = () => {};
	export let isSelected = false;
	export let showEbBadges = false;
	export let reconfirmDays = 30;

	let imgError = false;
	$: rawImg = property?.title_image_thumb || property?.title_image_full || property?.imagenPrincipal || property?.imagenMiniatura || (Array.isArray(property?.images) && property?.images[0]) || (Array.isArray(property?.property_images) && (typeof property?.property_images[0] === 'string' ? property?.property_images[0] : property?.property_images[0]?.url)) || '';
	$: imgSrc = rawImg && typeof rawImg === 'string' && rawImg.trim() !== '' ? rawImg : '/placeholder-property.png';
	$: if (rawImg) {
		imgError = false;
	}
	$: propertyCode = property?.clavePropiedad || property?.public_id || property?.id || '';
	$: statusKey = resolvePropertyStatusKey(property);
	$: isNotPublished = statusKey === 'not_published';
	$: paused = isPausedProperty(property);
	$: ebInL1 = showEbBadges && Boolean(property?.inL1);
	$: ebRequested = showEbBadges && !ebInL1 && Boolean(property?.waRequestedAtMs);
	$: ebNeedsReconfirm = showEbBadges && needsEBReconfirmation(property, reconfirmDays);
	$: paymentBadge = formatPaymentRestrictionBadge(property);
	$: pauseTooltip = paused
		? `En pausa${property?.pauseReason ? `: ${property.pauseReason}` : ''}${property?.pauseNote ? ` — ${property.pauseNote}` : ''}`
		: '';

	// Función para manejar errores de carga de imagen
	function handleImageError() {
		imgError = true;
		imgSrc = '/placeholder-property.png';
	}

	// Función para formatear la ubicación y limitar su longitud
	const formatLocation = (locInput?: any) => {
		let locationStr = '';
		if (typeof locInput === 'string' && locInput.trim() !== '') {
			locationStr = locInput;
		} else if (locInput && typeof locInput === 'object') {
			locationStr = locInput.name || locInput.colonia || locInput.ubicacion || locInput.direccion || '';
		}

		if (!locationStr) {
			locationStr = property?.colonia || property?.ubicacion || property?.direccion || '';
		}

		if (!locationStr || typeof locationStr !== 'string') return 'Sin dirección';

		let formattedLocation = locationStr
			.replace(/,?\s*Chihuahua,?\s*Chihuahua/gi, '')
			.replace(/,?\s*Chihuahua/gi, '')
			.replaceAll(',', ', ')
			.replace(/\s+/g, ' ')
			.trim();

		// Limitar la longitud absoluta para evitar desbordamiento en la tarjeta
		return formattedLocation.length > 28
			? formattedLocation.substring(0, 25) + '...'
			: formattedLocation || 'Sin dirección';
	};

	// Formatear características con longitud controlada
	const formatFeature = (value: number, unit: string) => {
		return `${toComaSep(value)} ${unit}`;
	};
</script>

<!-- Estructura simplificada - Eliminado div redundante "card-property" -->
<div class="card__container">
	{#if selectable}
		<input type="radio" class="property-selector" checked={isSelected} on:change={onSelect} />
	{/if}
	<div class="card__prop" class:is-paused={paused}>
		<div class="img__cont">
			<img src={imgSrc} alt="Imagen de propiedad" on:error={handleImageError} loading="lazy" />
			{#if imgError}
				<div class="img-error-overlay">Sin imagen</div>
			{/if}
			{#if ebInL1}
				<span class="card-badge-eb-l1" title="Ya copiada a L1 (No publicada)">✅ En L1</span>
			{:else if ebNeedsReconfirm}
				<span class="card-badge-eb-warn" title="Más de {reconfirmDays} días: reconfirmar disponibilidad">⚠️ +{reconfirmDays}d</span>
			{:else if ebRequested}
				<span class="card-badge-eb-req" title="Solicitud enviada por WhatsApp">📩 Solicitada</span>
			{:else if isNotPublished}
				<span class="card-badge-notpub" title={pauseTooltip || 'Solo visible por enlace 1 a 1'}>🔒 No publicada</span>
			{:else if paused}
				<span class="card-badge-paused" title={pauseTooltip}>⏸ En pausa</span>
			{/if}
			{#if paymentBadge}
				<span class="card-badge-pay" title="Restricción de forma de pago">{paymentBadge}</span>
			{/if}
			{#if propertyCode}
				<span class="card-badge-clave">{propertyCode}</span>
			{/if}
		</div>

		<div class="info__cont">
			<div class="card__info">
				<div class="location-container">
					<span class="capitalize" title={typeof property?.location === 'string' ? property.location : property?.location?.name || property?.colonia || property?.ubicacion || ''}>
						{formatLocation(property?.location || property?.colonia || property?.ubicacion)}
					</span>
				</div>
				<span class="price">$ {toComaSep(Number(property.price || 0))}</span>
			</div>

			<div class="card__features">
				{#if property?.property_type?.toLowerCase() === 'casa' || property?.property_type?.toLowerCase() === 'departamento'}
					<span class="feature-span">Recámaras {property?.bedrooms || 0}</span>
					<span class="feature-span">Baños {Number(property?.bathrooms || 0)}</span>
				{:else if property?.property_type?.toLowerCase() === 'terreno' || property?.property_type?.toLowerCase() === 'local comercial'}
					<span class="feature-span">{toComaSep(Number(property?.construction_size || 0))} m²</span>
				{:else if property?.property_type?.toLowerCase() === 'edificio' || property?.property_type
						?.toLowerCase()
						.startsWith('bodega')}
					<span class="feature-span">{toComaSep(Number(property?.construction_size || 0))} m²</span>
					<span class="feature-span">{toComaSep(Number(property?.lot_size || 0))} m²</span>
				{/if}
			</div>
		</div>
	</div>
</div>

<style>
	/* Reducir la altura total del contenedor */
	.card__container {
		position: relative;
		width: 100%;
		height: 220px; /* Reducida de 250px */
		margin: 0;
		padding: 0;
		z-index: 10;
		box-sizing: border-box;
		overflow: hidden;
	}

	/* Otros estilos del componente... */

	/* Ajustar contenedores internos para evitar espaciado extra */
	.card__container :global(*) {
		margin: 0;
		padding: 0;
		box-sizing: border-box;
	}

	/* Ajustar cualquier padding/margin interno específico según sea necesario */

	.property-selector {
		position: absolute;
		top: 15px;
		left: 15px;
		z-index: 1001;
		margin: 0;
		cursor: pointer;
		width: 20px;
		height: 20px;
		accent-color: #6b21a8;
	}

	.card__prop {
		position: relative;
		display: flex;
		flex-direction: column;
		width: 100%;
		height: 100%;
		background: var(--surface-card, rgb(56, 56, 56));
		color: var(--color, #ffffff);
		border: 1px solid var(--border, rgba(255, 255, 255, 0.1));
		border-radius: 8px;
		overflow: hidden;
		transition: all 0.3s ease;
		z-index: 10;
		justify-content: space-between;
		padding: 6px 6px 3px 6px;
		cursor: pointer;
		box-sizing: border-box;
		box-shadow: var(--card-shadow, 0 4px 12px rgba(0, 0, 0, 0.1));
	}

	.card__prop:hover {
		box-shadow: var(--card-shadow-hover, 0 8px 20px rgba(0, 0, 0, 0.35));
		background: var(--surface-card-hover, rgb(76, 76, 76));
		border-color: var(--border-hover, rgba(255, 255, 255, 0.25));
		transform: translateY(-4px);
		z-index: 1000;
	}

	.img__cont {
		position: relative;
		width: 100%;
		height: 120px; /* Reducida de 140px */
		overflow: hidden;
		border-radius: 8px;
		margin-bottom: 2px; /* Reducido de 4px a 2px */
		flex-shrink: 0;
	}

	img {
		width: 100%;
		height: 100%;
		object-fit: cover;
		border-radius: 8px;
		margin: 0;
		display: block;
	}

	.card-badge-clave {
		position: absolute;
		bottom: 6px;
		left: 7px;
		font-family: inherit;
		font-size: 0.74rem;
		font-weight: 800;
		color: #ffffff;
		padding: 0;
		background: transparent;
		border: none;
		letter-spacing: 0.04em;
		text-shadow:
			0 1px 2px rgba(0, 0, 0, 1),
			0 0 4px rgba(0, 0, 0, 0.95),
			0 0 8px rgba(0, 0, 0, 0.85);
		z-index: 5;
		pointer-events: none;
		display: inline-flex;
		align-items: center;
	}

	.card__prop.is-paused {
		border-color: rgba(245, 158, 11, 0.55);
	}

	.card__prop.is-paused .img__cont img {
		opacity: 0.82;
	}

	.card-badge-paused {
		position: absolute;
		top: 6px;
		right: 6px;
		background: rgba(217, 119, 6, 0.94);
		color: #fffbeb;
		border: 1px solid rgba(253, 230, 138, 0.65);
		padding: 2px 7px;
		border-radius: 999px;
		font-size: 0.7rem;
		font-weight: 700;
		z-index: 6;
		box-shadow: 0 2px 6px rgba(0, 0, 0, 0.45);
		pointer-events: auto;
	}

	.card-badge-notpub,
	.card-badge-eb-l1,
	.card-badge-eb-req,
	.card-badge-eb-warn {
		position: absolute;
		top: 6px;
		right: 6px;
		padding: 2px 7px;
		border-radius: 999px;
		font-size: 0.68rem;
		font-weight: 700;
		z-index: 6;
		box-shadow: 0 2px 6px rgba(0, 0, 0, 0.45);
		pointer-events: auto;
	}

	.card-badge-notpub {
		background: rgba(71, 85, 105, 0.94);
		color: #f8fafc;
		border: 1px solid rgba(148, 163, 184, 0.65);
	}

	.card-badge-eb-l1 {
		background: rgba(22, 163, 74, 0.95);
		color: #f0fdf4;
		border: 1px solid rgba(134, 239, 172, 0.75);
	}

	.card-badge-eb-req {
		background: rgba(37, 99, 235, 0.94);
		color: #eff6ff;
		border: 1px solid rgba(147, 197, 253, 0.75);
	}

	.card-badge-eb-warn {
		background: rgba(234, 88, 12, 0.95);
		color: #fff7ed;
		border: 1px solid rgba(253, 186, 116, 0.8);
	}

	.card-badge-pay {
		position: absolute;
		top: 6px;
		left: 6px;
		padding: 2px 7px;
		border-radius: 999px;
		font-size: 0.66rem;
		font-weight: 700;
		z-index: 6;
		background: rgba(180, 83, 9, 0.94);
		color: #fffbeb;
		border: 1px solid rgba(253, 224, 71, 0.65);
		box-shadow: 0 2px 6px rgba(0, 0, 0, 0.45);
		pointer-events: auto;
	}

	.img-error-overlay {
		position: absolute;
		top: 0;
		left: 0;
		width: 100%;
		height: 100%;
		display: flex;
		align-items: center;
		justify-content: center;
		background-color: rgba(0, 0, 0, 0.7);
		color: white;
		font-size: 1rem;
		border-radius: 8px;
	}

	.info__cont {
		width: 100%;
		display: flex;
		flex-direction: column;
		flex-grow: 0; /* Evitar crecimiento excesivo */
		justify-content: flex-start; /* Alinear al inicio */
		min-height: 0;
		max-width: 100%;
		overflow: hidden;
		gap: 0px; /* Eliminado el espacio entre elementos */
	}

	.card__info {
		display: flex;
		flex-direction: column;
		font-size: 0.9rem;
		font-weight: 300;
		align-items: center;
		justify-content: center;
		text-align: center;
		/* padding: 4px 0; */
		width: 100%;
		max-width: 100%;
		overflow: hidden;
		margin-bottom: 0px; /* Eliminado el margen inferior */
	}

	/* Contenedor específico para la ubicación */
	.location-container {
		width: 100%;
		max-width: 100%;
		overflow: hidden;
		height: 1.1em; /* Reducida de 1.2em */
		line-height: 1.1em; /* Reducida de 1.2em */
		margin-bottom: 0px; /* Eliminado el margen inferior */
	}

	/* Estilo específico para el texto de la ubicación */
	.capitalize {
		display: inline-block;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		max-width: 100%;
		width: 100%;
		font-size: 0.85rem; /* Reducido ligeramente */
	}

	.price {
		font-weight: 500;
		font-size: 0.9rem; /* Reducido de 0.95rem */
		display: block;
		white-space: nowrap;
		height: 1.1em; /* Reducida de 1.2em */
		line-height: 1.1em; /* Reducida de 1.2em */
		margin-bottom: 0px; /* Asegurar que no haya margen */
	}

	.card__features {
		display: flex;
		flex-direction: row;
		padding: 0px; /* Eliminado el padding */
		gap: 6px; /* Reducido de 8px */
		justify-content: center;
		flex-wrap: wrap;
		width: 100%;
		max-width: 100%;
		overflow: hidden;
		height: 1.2em; /* Reducida de 1.5em */
		margin-top: 0px; /* Eliminado el margen superior */
	}

	/* Clase específica para los spans de características */
	.feature-span {
		display: inline-block;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		max-width: 45%;
		font-size: 0.75em; /* Reducido ligeramente */
		height: 1em; /* Reducida de 1.2em */
		line-height: 1em; /* Reducida de 1.2em */
	}

	/* Sistema responsive - dimensiones consistentes */
	@media (max-width: 768px) {
		.card__container {
			height: 220px; /* Mantener altura consistente */
		}

		.img__cont {
			height: 120px; /* Reducida para mantener proporción */
		}
	}

	@media (max-width: 500px) {
		.card__container {
			width: 100%;
			height: 220px; /* Mantener altura consistente */
		}

		.feature-span {
			font-size: 0.7rem;
		}
	}

	@media (max-width: 400px) {
		.card__container {
			height: 220px; /* Mantener altura consistente */
			margin: 0;
		}

		.card__prop {
			padding: 4px; /* Reducido aún más */
		}

		.img__cont {
			height: 115px; /* Ajustada ligeramente */
		}

		.card__info {
			font-size: 0.8rem;
			padding: 2px 0;
		}

		.capitalize {
			font-size: 0.8rem;
		}

		.price {
			font-size: 0.85rem;
		}

		.card__features {
			padding: 2px;
			gap: 5px;
			height: 1.6em;
		}
	}

	/* Para dispositivos muy pequeños */
	@media (max-width: 350px) {
		.card__container {
			height: 220px; /* Mantener altura consistente */
			min-height: 0;
		}

		.img__cont {
			height: 100px;
		}
	}
</style>
