<script lang="ts">
	import { createEventDispatcher } from 'svelte';
	import { doc, updateDoc } from 'firebase/firestore';
	import { db } from '$lib/firebase_toggle';
	import { getFirebaseAuthHeaders } from '$lib/firebase/authHeaders';
	import { infoToBinnacle } from '$lib/functions/binnSaver';
	import {
		applyProposalToCopilotoMeta,
		type CardChatProposal
	} from '$lib/functions/copilotoCardChat';
	import type { CopilotoTodoMeta, Todo } from '$lib/types';

	export let todoItem: Todo;

	const dispatch = createEventDispatcher<{
		complete: Todo;
		close: void;
		updated: void;
	}>();

	interface ChatUiMessage {
		id: string;
		role: 'user' | 'assistant';
		text: string;
		proposal?: CardChatProposal;
		applied?: boolean;
	}

	$: meta = (todoItem.copilotoMeta || {}) as CopilotoTodoMeta;
	$: isStopOrPauseCard =
		(meta.inboundStopIntent === 'pause' || meta.inboundStopIntent === 'stop') &&
		!draftText.trim();
	$: isInactiveOnlyCard =
		(meta.coldStep === 'post_step2_inactive' ||
			meta.e4SaturationStep === 'post_checkin_inactive' ||
			isStopOrPauseCard) &&
		!draftText.trim();

	$: isWindowOpenClient =
		Number(meta.waWindowExpiresAtMs || 0) > Date.now() ||
		(Number(meta.lastInboundMs || 0) > 0 && Date.now() - Number(meta.lastInboundMs) < 86_400_000);

	$: clientTemplateName =
		meta.stage === 'PAU' || meta.isPausedCheckIn || meta.coldStep === 'step1_check'
			? 'reactivacion_permiso_matchhome'
			: meta.coldStep === 'step2_send_link' || (meta.stage === 'E3' && Boolean(meta.e3FormUrl))
				? 'actualizar_busqueda_matchhome'
				: !meta.isE4SaturationCheckIn &&
						Array.isArray(meta.propertyIds) &&
						meta.propertyIds.length > 0 &&
						(meta.stage === 'E4' ||
							meta.stage === 'E1' ||
							(meta.stage === 'E2' && meta.e2Step === 'send_options'))
					? 'nuevo_inventario_match'
					: 'seguimiento_busqueda_matchhome';

	let lastTodoId = todoItem?.id || '';
	let draftText = todoItem.copilotoMeta?.whatsappDraft || '';
	let isBusy = false;
	let feedbackMsg = '';

	let chatMessages: ChatUiMessage[] = [];
	let chatInput = '';
	let isChatLoading = false;
	let isApplyingProposalId = '';
	let chatError = '';

	$: if (todoItem?.id && todoItem.id !== lastTodoId) {
		lastTodoId = todoItem.id;
		draftText = todoItem.copilotoMeta?.whatsappDraft || '';
		chatMessages = [];
		chatInput = '';
		chatError = '';
		feedbackMsg = '';
	} else if (todoItem?.id && todoItem.copilotoMeta?.whatsappDraft !== undefined && !draftText) {
		draftText = todoItem.copilotoMeta.whatsappDraft;
	}

	function execLabel(execType?: string): string {
		if (execType === 'call') return 'Llamada';
		if (execType === 'e3_form') return 'Formulario /buscar';
		if (execType === 'whatsapp') return 'WhatsApp';
		return execType || '';
	}

	async function sendChatMessage() {
		const trimmed = chatInput.trim();
		if (!trimmed || !meta.contactId || isChatLoading) return;

		const userMsg: ChatUiMessage = {
			id: `u_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
			role: 'user',
			text: trimmed
		};

		const historyPayload = chatMessages.slice(-8).map((m) => ({
			role: m.role,
			text: m.text
		}));

		chatMessages = [...chatMessages, userMsg];
		chatInput = '';
		chatError = '';
		isChatLoading = true;

		try {
			const res = await fetch('/api/copiloto/card-chat', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					contactId: meta.contactId,
					userMessage: trimmed,
					currentCard: {
						...meta,
						whatsappDraft: draftText
					},
					history: historyPayload
				})
			});

			const data = await res.json().catch(() => null);
			if (!res.ok || !data?.success) {
				throw new Error(data?.error || `Error HTTP ${res.status}`);
			}

			const assistantMsg: ChatUiMessage = {
				id: `a_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
				role: 'assistant',
				text: String(data.reply || '').trim(),
				proposal: data.proposal,
				applied: false
			};
			chatMessages = [...chatMessages, assistantMsg];
		} catch (err: any) {
			chatError = '⚠️ No se pudo consultar a CIA: ' + (err?.message || err);
		} finally {
			isChatLoading = false;
		}
	}

	function handleChatKeydown(e: KeyboardEvent) {
		if (e.key === 'Enter' && !e.shiftKey) {
			e.preventDefault();
			sendChatMessage();
		}
	}

	async function applyChatProposal(msg: ChatUiMessage) {
		if (!msg.proposal?.hasCardUpdate || !todoItem?.id || isApplyingProposalId) return;
		isApplyingProposalId = msg.id;
		chatError = '';
		feedbackMsg = '';
		try {
			const updatedMeta = applyProposalToCopilotoMeta(meta, msg.proposal);
			const todoPatch: Record<string, any> = {
				copilotoMeta: updatedMeta
			};
			if (updatedMeta.objective) {
				todoPatch.notes = updatedMeta.objective;
			}

			await updateDoc(doc(db, 'todos', todoItem.id), todoPatch);

			todoItem = {
				...todoItem,
				copilotoMeta: updatedMeta,
				...(updatedMeta.objective ? { notes: updatedMeta.objective } : {})
			};
			draftText = updatedMeta.whatsappDraft || '';
			chatMessages = chatMessages.map((m) => (m.id === msg.id ? { ...m, applied: true } : m));
			feedbackMsg =
				'✅ Sugerencia de CIA aplicada y guardada en esta tarjeta. La ficha del contacto sigue intacta hasta que envíes o confirmes.';
			dispatch('updated');
		} catch (err: any) {
			chatError = '⚠️ No se pudo aplicar la sugerencia a esta tarjeta: ' + (err?.message || err);
		} finally {
			isApplyingProposalId = '';
		}
	}

	function cleanPhone(raw: string): string {
		return String(raw || '').replace(/\D/g, '');
	}

	async function executeWhatsAppSend() {
		if (!meta.telephon || !meta.contactId || isBusy) return;
		isBusy = true;
		feedbackMsg = '';
		try {
			const headers = await getFirebaseAuthHeaders();
			const res = await fetch('/api/copiloto/send-whatsapp', {
				method: 'POST',
				headers,
				body: JSON.stringify({
					contactId: meta.contactId,
					todoId: todoItem.id,
					draftText,
					meta
				})
			});
			const data = await res.json().catch(() => ({}));
			if (!res.ok || !data?.success) {
				feedbackMsg = '⚠️ ' + (data?.error || `Error enviando por Zernio (HTTP ${res.status})`);
				return;
			}

			const isPausedCard = meta.stage === 'PAU' || Boolean(meta.isPausedCheckIn);
			const deliveryLabel =
				data.deliveryType === 'free_text'
					? 'Texto libre 24h'
					: `Plantilla ${data.templateName || clientTemplateName}`;
			const capLabel = data.dailyCap
				? ` · Cupo hoy: ${data.dailyCap.sentCount}/${data.dailyCap.dailyLimit}`
				: '';

			feedbackMsg = isPausedCard
				? `✅ Chequeo enviado vía Zernio Oficial (${deliveryLabel}${capLabel}). El contacto sigue en PAUSA (próximo chequeo en 3 meses).`
				: `✅ Enviado vía Zernio Oficial (${deliveryLabel}${capLabel}).`;

			if (!todoItem.isCompleted) {
				dispatch('complete', todoItem);
			} else {
				dispatch('updated');
			}
		} catch (err: any) {
			feedbackMsg = '⚠️ Error de red enviando por Zernio: ' + (err?.message || err);
		} finally {
			isBusy = false;
		}
	}

	async function logCallOutcome(answered: boolean, alsoSendWhatsApp: boolean = false) {
		if (isBusy) return;
		isBusy = true;
		feedbackMsg = '';
		try {
			const nowMs = Date.now();
			const isE4Sat = Boolean(meta.isE4SaturationCheckIn);
			await infoToBinnacle({
				date: nowMs,
				to: meta.contactId,
				action: isE4Sat
					? answered
						? 'Llamada recalibración E4 concretada (Copiloto): '
						: 'Chequeo anti-saturación E4 - Llamada sin respuesta (Copiloto): '
					: answered
						? 'Llamada concretada (Copiloto): '
						: 'Llamada sin respuesta (Copiloto): ',
				comment: answered
					? `Contacto telefónico realizado. Objetivo: ${meta.objective}`
					: 'Se intentó llamada telefónica y no contestó.'
			});

			let waSentOk = false;
			let waErrorMsg = '';
			let waDeliveryLabel = '';
			let waCapLabel = '';

			if (!answered && alsoSendWhatsApp && meta.telephon && meta.contactId) {
				const headers = await getFirebaseAuthHeaders();
				const res = await fetch('/api/copiloto/send-whatsapp', {
					method: 'POST',
					headers,
					body: JSON.stringify({
						contactId: meta.contactId,
						todoId: todoItem.id,
						draftText,
						meta,
						afterMissedCall: true
					})
				});
				const data = await res.json().catch(() => ({}));
				if (!res.ok || !data?.success) {
					waErrorMsg = data?.error || `Error enviando por Zernio (HTTP ${res.status})`;
				} else {
					waSentOk = true;
					waDeliveryLabel =
						data.deliveryType === 'free_text'
							? 'Texto libre 24h'
							: `Plantilla ${data.templateName || 'seguimiento_busqueda_matchhome'}`;
					waCapLabel = data.dailyCap
						? ` · Cupo hoy: ${data.dailyCap.sentCount}/${data.dailyCap.dailyLimit}`
						: '';
				}
			}

			await updateDoc(doc(db, 'contacts', meta.contactId), {
				lastContact: Date.now(),
				...(answered ? { lastResponse: Date.now() } : {})
			}).catch(() => {});

			if (!answered && alsoSendWhatsApp && !waSentOk) {
				feedbackMsg = `📝 Llamada sin respuesta registrada, pero el WhatsApp NO se envió por Zernio: ${waErrorMsg}`;
				dispatch('updated');
				return;
			}

			feedbackMsg = answered
				? '✅ Llamada registrada. Puedes actualizar la ficha o marcar completada.'
				: waSentOk
					? `✅ Llamada sin respuesta registrada y WhatsApp enviado vía Zernio Oficial (${waDeliveryLabel}${waCapLabel}).`
					: '📝 Llamada sin respuesta registrada en bitácora.';

			if (!todoItem.isCompleted) {
				dispatch('complete', todoItem);
			} else {
				dispatch('updated');
			}
		} catch (err: any) {
			feedbackMsg = '⚠️ Error al guardar llamada: ' + (err?.message || err);
		} finally {
			isBusy = false;
		}
	}

	async function applySuggestedStageChange() {
		const target = meta.suggestedStageChange;
		if (!target || target === 'NONE' || isBusy) return;
		if (target === 'PAU') {
			await pauseContact3Months();
			return;
		}
		isBusy = true;
		feedbackMsg = '';
		try {
			const stageLabel =
				target === 'IN'
					? 'Etapa 8 · Inactivo'
					: target === 'E3'
						? 'Etapa 3 · Filtro / Reactivación'
						: target === 'E2'
							? 'Etapa 2 · Perfilamiento'
							: 'Etapa 4 · Búsqueda Activa';
			const patch: Record<string, any> = {
				contactStage: stageLabel,
				stage: target
			};
			if (target === 'IN') {
				patch.isActive = false;
				patch.inactiveReason = 'no_interesa';
				patch.reactivateAt = null;
			}
			await updateDoc(doc(db, 'contacts', meta.contactId), patch);

			await infoToBinnacle({
				date: Date.now(),
				to: meta.contactId,
				action: 'Cambio de etapa (Copiloto): ',
				comment: `Movido de ${meta.stage} a ${stageLabel} por criterio de seguimiento.`
			});

			feedbackMsg = `✅ Contacto movido a ${stageLabel}.`;
			if (!todoItem.isCompleted) {
				dispatch('complete', todoItem);
			} else {
				dispatch('updated');
			}
		} catch (err: any) {
			feedbackMsg = '⚠️ No se pudo cambiar etapa: ' + (err?.message || err);
		} finally {
			isBusy = false;
		}
	}

	function confirmProposedClose() {
		if (!todoItem.isCompleted) {
			dispatch('complete', todoItem);
		}
	}

	async function copyQuickStep2Reply() {
		if (!meta.e3FormUrl) return;
		const firstName = String(meta.fullName || '').trim().split(/\s+/)[0] || '';
		const greeting = firstName ? `Hola ${firstName}, ` : 'Hola, ';
		const replyMsg = `${greeting}te envío el link para que nos digas qué características tiene la casa de tus sueños y poder buscártela:\n\n${meta.e3FormUrl}`;
		try {
			await navigator.clipboard.writeText(replyMsg);
			feedbackMsg = '📋 Respuesta con link /buscar copiada: lista para pegar si contesta "sí".';
		} catch {
			feedbackMsg = `🔗 Link listo: ${meta.e3FormUrl}`;
		}
	}

	async function pauseContact3Months() {
		if (!meta.contactId || isBusy) return;
		isBusy = true;
		feedbackMsg = '';
		try {
			const nowMs = Date.now();
			const reactivateAt = nowMs + 90 * 86_400_000;
			const nextDate = new Date(reactivateAt).toLocaleDateString('es-MX', {
				day: '2-digit',
				month: '2-digit',
				year: 'numeric'
			});
			await updateDoc(doc(db, 'contacts', meta.contactId), {
				isActive: false,
				inactiveReason: 'pausado',
				pausedAt: nowMs,
				reactivateAt
			});
			await infoToBinnacle({
				date: nowMs,
				to: meta.contactId,
				action: 'Contacto pausado 3 meses (Copiloto): ',
				comment: `Pausado ("de momento no"). Chequeo programado para ${nextDate}; permanecerá en pausa hasta que confirme reinicio.`
			});
			feedbackMsg = `⏸️ Contacto pausado. Próximo chequeo en 3 meses (${nextDate}).`;
			if (!todoItem.isCompleted) {
				dispatch('complete', todoItem);
			} else {
				dispatch('updated');
			}
		} catch (err: any) {
			feedbackMsg = '⚠️ Error al pausar contacto: ' + (err?.message || err);
		} finally {
			isBusy = false;
		}
	}

	async function markContactInactiveDefinitive() {
		if (!meta.contactId || isBusy) return;
		isBusy = true;
		feedbackMsg = '';
		try {
			const nowMs = Date.now();
			await updateDoc(doc(db, 'contacts', meta.contactId), {
				isActive: false,
				inactiveReason: 'no_interesa',
				reactivateAt: null
			});
			await infoToBinnacle({
				date: nowMs,
				to: meta.contactId,
				action: 'Contacto inactivo definitivo (Copiloto): ',
				comment: 'Marcado como inactivo definitivo (ya compró / no le interesa). Sin futuros envíos.'
			});
			feedbackMsg = '🚫 Contacto marcado como inactivo definitivo.';
			if (!todoItem.isCompleted) {
				dispatch('complete', todoItem);
			} else {
				dispatch('updated');
			}
		} catch (err: any) {
			feedbackMsg = '⚠️ Error al inactivar contacto: ' + (err?.message || err);
		} finally {
			isBusy = false;
		}
	}

	async function reactivatePausedContact() {
		if (!meta.contactId || isBusy) return;
		isBusy = true;
		feedbackMsg = '';
		try {
			const nowMs = Date.now();
			await updateDoc(doc(db, 'contacts', meta.contactId), {
				isActive: true,
				inactiveReason: '',
				pausedAt: null,
				reactivateAt: null,
				lastResponse: nowMs
			});
			await infoToBinnacle({
				date: nowMs,
				to: meta.contactId,
				action: 'Contacto reactivado (Copiloto): ',
				comment: 'El cliente confirmó que reinició su búsqueda de inmueble. Reactivado en el embudo.'
			});
			feedbackMsg = '✅ Contacto reactivado: volvió al embudo activo.';
			if (!todoItem.isCompleted) {
				dispatch('complete', todoItem);
			} else {
				dispatch('updated');
			}
		} catch (err: any) {
			feedbackMsg = '⚠️ Error al reactivar contacto: ' + (err?.message || err);
		} finally {
			isBusy = false;
		}
	}
</script>

<div class="copiloto-drawer" on:click|stopPropagation on:keydown|stopPropagation role="region" aria-label="Detalle Copiloto IA">
	{#if meta.proposedClose && !todoItem.isCompleted}
		<div class="proposed-close-banner">
			<div class="proposed-close-info">
				<span>📱</span>
				<div>
					<strong>Respondiste desde tu teléfono por WhatsApp</strong>
					<p>{meta.proposedCloseReason || 'La IA detectó actividad saliente reciente con este lead.'}</p>
				</div>
			</div>
			<button type="button" class="btn-confirm-close" on:click={confirmProposedClose} disabled={isBusy}>
				<i class="fa-solid fa-check"></i> Confirmar Cierre (1 Clic)
			</button>
		</div>
	{/if}

	<div class="drawer-header">
		<div class="drawer-badges">
			<span class="stage-pill stage-{String(meta.stage || 'E1').toLowerCase()}">{meta.stage || 'IA'}</span>
			<span class="lead-name">{meta.fullName || 'Lead'}</span>
			{#if meta.telephon}
				<span class="lead-phone">📞 {meta.telephon}</span>
			{/if}
			{#if meta.inboundStopIntent === 'pause' || meta.inboundStopIntent === 'stop'}
				<span class="e4-sat-pill" title="Regla global para cualquier etapa ante respuesta de pausa o no búsqueda">
					{#if meta.inboundStopIntent === 'pause'}
						⏸ Respondió pausa → PAU
					{:else}
						🚫 Respondió no buscar → IN
					{/if}
				</span>
			{/if}
			{#if meta.isE4SaturationCheckIn}
				<span class="e4-sat-pill" title="Candado anti-saturación E4 (#624)">
					{#if meta.e4SaturationStep === 'post_checkin_inactive'}
						🚫 E4 · Sin reacción (+6d) → IN
					{:else}
						📞 E4 · Llamada recalibración
					{/if}
				</span>
			{/if}
			{#if meta.isColdOver180Days || meta.isColdOver2y || meta.coldStep}
				<span
					class="cold-pill"
					class:cold-pill-hot={meta.repliedToStep1}
					title={meta.isColdOver2y ? 'Regla contactos >2 años sin contacto (5 días)' : 'Estrategia unificada E3 en 2 pasos'}
				>
					{#if meta.repliedToStep1}
						🔥 Respondió Paso 1 · Enviar link
					{:else if meta.coldStep === 'post_step2_inactive'}
						🚫 Depurar a Inactivo (IN)
					{:else if meta.coldStep === 'step2_send_link'}
						🔗 {meta.isColdOver2y ? '>2 años · Paso 2/2 (5d · Despedida + link)' : `${meta.isColdOver180Days ? '>180d' : 'E3'} · Paso 2/2 (Con link)`}
					{:else if meta.isColdOver2y}
						🕰️ &gt;2 años · Paso 1/2 (Sin link)
					{:else if meta.isColdOver180Days}
						❄️ &gt;180d · Paso 1/2 (Sin link)
					{:else}
						🔄 E3 · Paso 1/2 (Sin link)
					{/if}
				</span>
			{/if}
			{#if (meta.callsWithoutReply || 0) > 0 || (meta.propertySendsWithoutReply || 0) > 0}
				<span class="silence-pill" title="Intentos acumulados sin respuesta">
					Sin respuesta: {meta.callsWithoutReply || 0} llam. / {meta.propertySendsWithoutReply || 0} env.
				</span>
			{/if}
		</div>

		<div class="drawer-header-links">
			{#if meta.contactId}
				<a class="link-ficha" href={`/contact/${meta.contactId}`} target="_blank" rel="noopener noreferrer">
					<i class="fa-solid fa-user-pen"></i> Abrir Ficha ↗
				</a>
			{/if}
			<button type="button" class="btn-collapse" on:click={() => dispatch('close')} title="Contraer tarjeta">
				<i class="fa-solid fa-chevron-up"></i>
			</button>
		</div>
	</div>

	<div class="info-cards-grid">
		<div class="info-card">
			<div class="info-label">🎯 Acción Sugerida</div>
			<p class="info-text strong">{meta.action}</p>
		</div>

		<div class="info-card">
			<div class="info-label">🧭 Qué se pretende (Objetivo)</div>
			<p class="info-text">{meta.objective}</p>
		</div>

		<div class="info-card">
			<div class="info-label">🧠 Porqué (Análisis de Bitácora)</div>
			<p class="info-text">{meta.why}</p>
		</div>
	</div>

	{#if !isInactiveOnlyCard && meta.suggestedStageChange && meta.suggestedStageChange !== 'NONE'}
		<div class="stage-suggest-box">
			{#if meta.suggestedStageChange === 'PAU'}
				<span>⚡ Sugerencia de embudo: pausar contacto 3 meses (<strong>PAU</strong>)</span>
				<button type="button" class="btn-stage-move" on:click={applySuggestedStageChange} disabled={isBusy}>
					Pausar 3 meses
				</button>
			{:else}
				<span>⚡ Sugerencia de embudo: mover a <strong>{meta.suggestedStageChange}</strong></span>
				<button type="button" class="btn-stage-move" on:click={applySuggestedStageChange} disabled={isBusy}>
					Mover a {meta.suggestedStageChange}
				</button>
			{/if}
		</div>
	{/if}

	<div class="action-section">
		{#if isInactiveOnlyCard}
			<div class="inactive-only-box">
				<div class="inactive-only-text">
					{#if meta.inboundStopIntent === 'pause'}
						⏸ El lead respondió que por ahora no busca ({meta.lastInboundText ? `"${meta.lastInboundText}"` : 'pausa'}). <strong>Regla global:</strong> no enviar links ni propiedades; confirma si deseas pausarlo 3 meses (<strong>PAU</strong>).
					{:else if meta.inboundStopIntent === 'stop'}
						🚫 El lead indicó que ya resolvió o no desea seguimiento ({meta.lastInboundText ? `"${meta.lastInboundText}"` : 'baja'}). <strong>Regla global:</strong> no enviar links ni propiedades; confirma si deseas pasarlo a <strong>Inactivo (IN)</strong>.
					{:else if meta.e4SaturationStep === 'post_checkin_inactive'}
						🚫 Sin reacción tras 3 rondas de propiedades, llamada/chequeo de recalibración y 6 días de espera. No es necesario enviar otro mensaje; confirma si deseas marcarlo como <strong>Inactivo (IN)</strong>.
					{:else}
						🚫 Ciclo de seguimiento agotado sin respuesta. No es necesario enviar otro mensaje; solo márcalo como <strong>Inactivo (IN)</strong>.
					{/if}
				</div>
				<div class="inactive-only-actions">
					{#if meta.inboundStopIntent === 'pause'}
						<button type="button" class="btn-exec btn-pause" on:click={pauseContact3Months} disabled={isBusy}>
							⏸️ Pausar 3 meses (PAU)
						</button>
						<button
							type="button"
							class="btn-exec btn-inactive-primary"
							on:click={markContactInactiveDefinitive}
							disabled={isBusy}
							title="O marcar como inactivo definitivo si ya no buscará"
						>
							🚫 Mover a Inactivo (IN)
						</button>
					{:else}
						<button type="button" class="btn-exec btn-inactive-primary" on:click={applySuggestedStageChange} disabled={isBusy}>
							🚫 Mover a Inactivo (IN)
						</button>
						<button
							type="button"
							class="btn-exec btn-pause"
							on:click={pauseContact3Months}
							disabled={isBusy}
							title="O pausarlo 3 meses si indicó que retoma después"
						>
							⏸️ Pausar 3m
						</button>
					{/if}
				</div>
			</div>
		{:else}
		<div class="zernio-channel-banner" class:window-open={isWindowOpenClient}>
			{#if isWindowOpenClient}
				🟢 Ventana 24h abierta · Zernio enviará tu texto libre (Gratis · 100% Anti-Ban)
			{:else}
				🟡 Fuera de 24h · Zernio enviará plantilla oficial: <strong>{clientTemplateName}</strong> (100% Anti-Ban)
			{/if}
		</div>
		<div class="info-label">💬 Mensaje WhatsApp Redactado (Editable)</div>
		<textarea
			class="draft-textarea"
			rows="4"
			bind:value={draftText}
			placeholder="Borrador del mensaje..."
		></textarea>

		<div class="execute-bar">
			{#if meta.recommendedExecution === 'call'}
				<a class="btn-exec btn-call" href={`tel:${cleanPhone(meta.telephon)}`}>
					<i class="fa-solid fa-phone"></i> Llamar
				</a>
				<button type="button" class="btn-exec btn-answered" on:click={() => logCallOutcome(true)} disabled={isBusy}>
					✓ Contestó
				</button>
				<button
					type="button"
					class="btn-exec btn-no-answer"
					on:click={() => logCallOutcome(false, true)}
					disabled={isBusy || !meta.telephon}
					title="Registra llamada sin respuesta y envía WhatsApp vía Zernio Oficial en 1 clic"
				>
					✗ No contestó + WA (Zernio)
				</button>
				<button type="button" class="btn-exec btn-wa-alt" on:click={() => logCallOutcome(false, false)} disabled={isBusy} title="Solo registrar llamada sin respuesta">
					✗ Solo no contestó
				</button>
				<button type="button" class="btn-exec btn-wa-alt" on:click={executeWhatsAppSend} disabled={isBusy || !meta.telephon}>
					<i class="fa-brands fa-whatsapp"></i> Solo WA
				</button>
			{:else}
				<button type="button" class="btn-exec btn-wa-primary" on:click={executeWhatsAppSend} disabled={isBusy || !meta.telephon}>
					<i class="fa-brands fa-whatsapp"></i>
					{#if meta.stage === 'PAU' || meta.isPausedCheckIn}
						Enviar chequeo 3m (Mantiene pausa)
					{:else if meta.isE4SaturationCheckIn}
						Enviar chequeo anti-saturación (Sin links)
					{:else if meta.coldStep === 'step1_check'}
						Enviar Paso 1 por WhatsApp (Sin link)
					{:else if meta.coldStep === 'step2_send_link'}
						Enviar Link /buscar · Paso 2 (1 Clic)
					{:else if meta.stage === 'E3'}
						Enviar Formulario E3 (1 Clic)
					{:else}
						Enviar WhatsApp (1 Clic)
					{/if}
				</button>
				{#if meta.coldStep === 'step1_check' && meta.e3FormUrl}
					<button
						type="button"
						class="btn-exec btn-copy-link"
						on:click={copyQuickStep2Reply}
						title="Copia el mensaje con el link personalizado por si el lead responde 'sí' de inmediato"
					>
						<i class="fa-solid fa-link"></i> Copiar respuesta con link
					</button>
				{/if}
				{#if meta.stage === 'PAU' || meta.isPausedCheckIn}
					<button
						type="button"
						class="btn-exec btn-reactivate"
						on:click={reactivatePausedContact}
						disabled={isBusy}
						title="Solo usar si el cliente confirmó que SÍ reinició su búsqueda"
					>
						✅ Reinició búsqueda
					</button>
					<button
						type="button"
						class="btn-exec btn-inactive"
						on:click={markContactInactiveDefinitive}
						disabled={isBusy}
						title="Marcar inactivo definitivo (sin futuros mensajes)"
					>
						🚫 Inactivo
					</button>
				{:else}
					<button
						type="button"
						class="btn-exec btn-pause"
						on:click={pauseContact3Months}
						disabled={isBusy}
						title="El cliente dijo 'de momento no': pausar y preguntar de nuevo en 3 meses"
					>
						⏸️ Pausar 3m
					</button>
					<a class="btn-exec btn-call-alt" href={`tel:${cleanPhone(meta.telephon)}`}>
						<i class="fa-solid fa-phone"></i> Llamar
					</a>
				{/if}
			{/if}
		</div>
		{/if}

		{#if feedbackMsg}
			<div class="feedback-line">{feedbackMsg}</div>
		{/if}
	</div>

	<div class="cia-chat-section">
		<div class="cia-chat-header">
			<span class="cia-chat-title">🤖 Platicar con CIA sobre este lead</span>
			<span class="cia-chat-badge">Solo sugiere · No modifica ficha</span>
		</div>

		{#if chatMessages.length > 0}
			<div class="cia-chat-thread">
				{#each chatMessages as msg (msg.id)}
					<div class="cia-chat-msg cia-chat-msg-{msg.role}">
						<div class="cia-chat-msg-role">{msg.role === 'user' ? 'Tú' : 'CIA'}</div>
						<div class="cia-chat-msg-text">{msg.text}</div>

						{#if msg.role === 'assistant' && msg.proposal?.hasCardUpdate}
							<div class="cia-proposal-box">
								<div class="cia-proposal-title">Propuesta para esta tarjeta</div>
								{#if msg.proposal.action}
									<div class="cia-proposal-row">
										<strong>Acción:</strong> {msg.proposal.action}
									</div>
								{/if}
								{#if msg.proposal.objective}
									<div class="cia-proposal-row">
										<strong>Objetivo:</strong> {msg.proposal.objective}
									</div>
								{/if}
								{#if msg.proposal.recommendedExecution}
									<div class="cia-proposal-row">
										<strong>Canal:</strong> {execLabel(msg.proposal.recommendedExecution)}
									</div>
								{/if}
								{#if msg.proposal.suggestedStageChange && msg.proposal.suggestedStageChange !== 'NONE'}
									<div class="cia-proposal-row">
										<strong>Etapa sugerida:</strong> {msg.proposal.suggestedStageChange}
									</div>
								{/if}
								{#if msg.proposal.whatsappDraft}
									<div class="cia-proposal-draft">
										<strong>WhatsApp:</strong>
										<pre>{msg.proposal.whatsappDraft}</pre>
									</div>
								{/if}
								<div class="cia-proposal-actions">
									<button
										type="button"
										class="btn-apply-proposal"
										class:applied={msg.applied}
										on:click={() => applyChatProposal(msg)}
										disabled={isApplyingProposalId === msg.id || msg.applied}
									>
										{#if isApplyingProposalId === msg.id}
											Aplicando...
										{:else if msg.applied}
											✓ Aplicada
										{:else}
											✓ Aplicar a esta tarjeta
										{/if}
									</button>
								</div>
							</div>
						{/if}
					</div>
				{/each}
			</div>
		{/if}

		{#if chatError}
			<div class="cia-chat-error">{chatError}</div>
		{/if}

		<div class="cia-chat-input-row">
			<textarea
				class="cia-chat-input"
				rows="2"
				bind:value={chatInput}
				on:keydown={handleChatKeydown}
				placeholder="Escribe a CIA qué pasó con este lead o qué mensaje necesitas... (Enter para enviar)"
				disabled={isChatLoading || !meta.contactId}
			></textarea>
			<button
				type="button"
				class="btn-cia-send"
				on:click={sendChatMessage}
				disabled={isChatLoading || !chatInput.trim() || !meta.contactId}
			>
				{#if isChatLoading}
					Pensando...
				{:else}
					Enviar
				{/if}
			</button>
		</div>
	</div>
</div>

<style>
	.copiloto-drawer {
		box-sizing: border-box;
		width: 100%;
		max-width: 100%;
		background: rgba(99, 102, 241, 0.05);
		border: 1px solid rgba(99, 102, 241, 0.25);
		border-radius: 12px;
		padding: 1rem 1.15rem;
		margin: 0.25rem 0 0.5rem;
	}

	:global([data-theme="dark"]) .copiloto-drawer {
		background: rgba(15, 23, 42, 0.95);
		border-color: rgba(212, 175, 55, 0.35);
	}

	.proposed-close-banner {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		flex-wrap: wrap;
		background: rgba(16, 185, 129, 0.12);
		border: 1px solid rgba(16, 185, 129, 0.4);
		border-radius: 10px;
		padding: 0.65rem 0.9rem;
		margin-bottom: 0.85rem;
	}

	.proposed-close-info {
		display: flex;
		align-items: center;
		gap: 0.6rem;
		font-size: 0.83rem;
	}

	.proposed-close-info p {
		margin: 2px 0 0;
		font-size: 0.76rem;
		opacity: 0.85;
	}

	.btn-confirm-close {
		background: #10b981;
		color: #06281e;
		border: none;
		border-radius: 8px;
		padding: 0.45rem 0.9rem;
		font-weight: 700;
		font-size: 0.8rem;
		cursor: pointer;
	}

	.drawer-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 0.6rem;
		margin-bottom: 0.85rem;
		padding-bottom: 0.6rem;
		border-bottom: 1px solid rgba(148, 163, 184, 0.2);
		width: 100%;
		box-sizing: border-box;
	}

	.drawer-badges {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.5rem;
		min-width: 0;
	}

	.stage-pill {
		font-size: 0.72rem;
		font-weight: 800;
		padding: 2px 8px;
		border-radius: 999px;
		color: #fff;
	}

	.stage-e1 { background: #ef4444; }
	.stage-e2 { background: #f97316; }
	.stage-e3 { background: #eab308; color: #111827; }
	.stage-e4 { background: #10b981; }
	.stage-pau { background: #64748b; }

	.lead-name {
		font-weight: 700;
		font-size: 0.95rem;
	}

	.lead-phone {
		font-size: 0.8rem;
		color: var(--text-muted, #64748b);
	}

	.silence-pill {
		font-size: 0.72rem;
		padding: 2px 8px;
		border-radius: 6px;
		background: rgba(245, 158, 11, 0.14);
		color: #d97706;
		font-weight: 600;
	}

	.cold-pill {
		font-size: 0.72rem;
		padding: 2px 8px;
		border-radius: 6px;
		background: rgba(56, 189, 248, 0.16);
		color: #0284c7;
		font-weight: 700;
	}

	:global([data-theme="dark"]) .cold-pill {
		color: #7dd3fc;
	}

	.cold-pill-hot {
		background: rgba(239, 68, 68, 0.16);
		color: #dc2626;
	}

	:global([data-theme="dark"]) .cold-pill-hot {
		color: #fca5a5;
	}

	.e4-sat-pill {
		font-size: 0.72rem;
		padding: 2px 8px;
		border-radius: 6px;
		background: rgba(239, 68, 68, 0.14);
		color: #dc2626;
		font-weight: 700;
	}

	:global([data-theme="dark"]) .e4-sat-pill {
		color: #fca5a5;
	}

	.inactive-only-box {
		display: flex;
		flex-direction: column;
		gap: 0.65rem;
		padding: 0.8rem 0.95rem;
		border-radius: 9px;
		background: rgba(239, 68, 68, 0.09);
		border: 1px solid rgba(239, 68, 68, 0.35);
	}

	.inactive-only-text {
		font-size: 0.84rem;
		line-height: 1.45;
	}

	.inactive-only-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.55rem;
		align-items: center;
	}

	.btn-inactive-primary {
		background: #dc2626;
		color: #ffffff;
		flex: 1 1 auto;
		min-width: 190px;
	}

	.btn-inactive-primary:hover:not(:disabled) {
		background: #b91c1c;
	}

	.btn-copy-link {
		background: rgba(99, 102, 241, 0.16);
		color: #4f46e5;
		border: 1px solid rgba(99, 102, 241, 0.35);
	}

	:global([data-theme="dark"]) .btn-copy-link {
		color: #c7d2fe;
	}

	.btn-pause {
		background: rgba(100, 116, 139, 0.18);
		color: #475569;
		border: 1px solid rgba(100, 116, 139, 0.35);
	}

	:global([data-theme="dark"]) .btn-pause {
		color: #cbd5e1;
	}

	.btn-reactivate {
		background: #10b981;
		color: #ffffff;
	}

	.btn-inactive {
		background: rgba(239, 68, 68, 0.15);
		color: #dc2626;
		border: 1px solid rgba(239, 68, 68, 0.35);
	}

	:global([data-theme="dark"]) .btn-inactive {
		color: #fca5a5;
	}

	:global([data-theme="dark"]) .silence-pill {
		color: #fbbf24;
	}

	.drawer-header-links {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-shrink: 0;
	}

	.link-ficha {
		font-size: 0.78rem;
		font-weight: 600;
		color: #6366f1;
		text-decoration: none;
		padding: 0.35rem 0.7rem;
		border-radius: 7px;
		border: 1px solid rgba(99, 102, 241, 0.35);
		white-space: nowrap;
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
	}

	:global([data-theme="dark"]) .link-ficha {
		color: #a5b4fc;
	}

	.btn-collapse {
		background: transparent;
		border: 1px solid rgba(148, 163, 184, 0.3);
		color: inherit;
		border-radius: 7px;
		padding: 0.3rem 0.55rem;
		cursor: pointer;
	}

	.info-cards-grid {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 0.75rem;
		margin-bottom: 0.85rem;
		width: 100%;
		box-sizing: border-box;
	}

	@media (max-width: 860px) {
		.info-cards-grid {
			grid-template-columns: 1fr;
		}
	}

	.info-card {
		background: rgba(255, 255, 255, 0.6);
		border: 1px solid rgba(148, 163, 184, 0.22);
		border-radius: 9px;
		padding: 0.65rem 0.85rem;
		box-sizing: border-box;
		min-width: 0;
	}

	:global([data-theme="dark"]) .info-card {
		background: rgba(30, 41, 59, 0.65);
		border-color: rgba(255, 255, 255, 0.08);
	}

	.info-label {
		font-size: 0.7rem;
		font-weight: 800;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: #6366f1;
		margin-bottom: 4px;
	}

	:global([data-theme="dark"]) .info-label {
		color: #fbbf24;
	}

	.info-text {
		margin: 0;
		font-size: 0.83rem;
		line-height: 1.4;
	}

	.info-text.strong {
		font-weight: 600;
	}

	.stage-suggest-box {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		background: rgba(245, 158, 11, 0.14);
		border: 1px solid rgba(245, 158, 11, 0.4);
		border-radius: 9px;
		padding: 0.5rem 0.75rem;
		font-size: 0.8rem;
		margin-bottom: 0.85rem;
		box-sizing: border-box;
	}

	.btn-stage-move {
		background: #f59e0b;
		color: #111827;
		border: none;
		border-radius: 6px;
		padding: 0.35rem 0.7rem;
		font-weight: 700;
		font-size: 0.76rem;
		cursor: pointer;
	}

	.action-section {
		display: flex;
		flex-direction: column;
		gap: 0.55rem;
		width: 100%;
		box-sizing: border-box;
	}

	.draft-textarea {
		box-sizing: border-box;
		width: 100%;
		max-width: 100%;
		min-width: 0;
		border-radius: 9px;
		border: 1px solid rgba(148, 163, 184, 0.35);
		padding: 0.75rem 0.9rem;
		font-family: inherit;
		font-size: 0.86rem;
		line-height: 1.5;
		overflow-wrap: break-word;
		word-break: break-word;
		resize: vertical;
		background: rgba(255, 255, 255, 0.85);
		color: #0f172a;
	}

	:global([data-theme="dark"]) .draft-textarea {
		background: rgba(15, 23, 42, 0.9);
		border-color: rgba(255, 255, 255, 0.16);
		color: #f1f5f9;
	}

	.execute-bar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.55rem;
		margin-top: 0.25rem;
		width: 100%;
		box-sizing: border-box;
	}

	.btn-exec {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 0.45rem;
		padding: 0.55rem 1rem;
		border-radius: 8px;
		font-size: 0.82rem;
		font-weight: 700;
		border: none;
		cursor: pointer;
		text-decoration: none;
		box-sizing: border-box;
	}

	.btn-wa-primary {
		background: #22c55e;
		color: #ffffff;
		flex: 1 1 auto;
		min-width: 200px;
	}

	.btn-wa-primary:hover {
		background: #16a34a;
	}

	.btn-call {
		background: #4f46e5;
		color: #ffffff;
	}

	.btn-call:hover {
		background: #4338ca;
	}

	.btn-answered {
		background: #10b981;
		color: #ffffff;
	}

	.btn-no-answer {
		background: #f59e0b;
		color: #111827;
	}

	.btn-wa-alt, .btn-call-alt {
		background: rgba(148, 163, 184, 0.2);
		color: inherit;
		border: 1px solid rgba(148, 163, 184, 0.35);
	}

	.zernio-channel-banner {
		margin-bottom: 0.6rem;
		padding: 0.5rem 0.8rem;
		border-radius: 8px;
		font-size: 0.78rem;
		font-weight: 600;
		background: rgba(245, 158, 11, 0.12);
		border: 1px solid rgba(245, 158, 11, 0.35);
		color: #b45309;
	}

	.zernio-channel-banner.window-open {
		background: rgba(16, 185, 129, 0.12);
		border-color: rgba(16, 185, 129, 0.35);
		color: #047857;
	}

	:global([data-theme="dark"]) .zernio-channel-banner {
		color: #fcd34d;
	}

	:global([data-theme="dark"]) .zernio-channel-banner.window-open {
		color: #6ee7b7;
	}

	.feedback-line {
		font-size: 0.78rem;
		font-weight: 600;
		color: #10b981;
		margin-top: 0.2rem;
	}

	.cia-chat-section {
		margin-top: 0.9rem;
		padding-top: 0.85rem;
		border-top: 1px dashed rgba(99, 102, 241, 0.35);
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
		width: 100%;
		box-sizing: border-box;
	}

	.cia-chat-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 0.45rem;
	}

	.cia-chat-title {
		font-size: 0.78rem;
		font-weight: 800;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: #4f46e5;
	}

	:global([data-theme="dark"]) .cia-chat-title {
		color: #a5b4fc;
	}

	.cia-chat-badge {
		font-size: 0.7rem;
		font-weight: 600;
		padding: 2px 8px;
		border-radius: 999px;
		background: rgba(99, 102, 241, 0.12);
		color: #4f46e5;
		border: 1px solid rgba(99, 102, 241, 0.28);
	}

	:global([data-theme="dark"]) .cia-chat-badge {
		background: rgba(99, 102, 241, 0.2);
		color: #c7d2fe;
	}

	.cia-chat-thread {
		display: flex;
		flex-direction: column;
		gap: 0.55rem;
		max-height: 360px;
		overflow-y: auto;
		padding-right: 2px;
	}

	.cia-chat-msg {
		border-radius: 9px;
		padding: 0.6rem 0.75rem;
		font-size: 0.82rem;
		line-height: 1.45;
		box-sizing: border-box;
	}

	.cia-chat-msg-user {
		align-self: flex-end;
		max-width: 88%;
		background: rgba(79, 70, 229, 0.12);
		border: 1px solid rgba(79, 70, 229, 0.28);
	}

	:global([data-theme="dark"]) .cia-chat-msg-user {
		background: rgba(79, 70, 229, 0.24);
		border-color: rgba(129, 140, 248, 0.35);
	}

	.cia-chat-msg-assistant {
		align-self: stretch;
		background: rgba(255, 255, 255, 0.72);
		border: 1px solid rgba(148, 163, 184, 0.28);
	}

	:global([data-theme="dark"]) .cia-chat-msg-assistant {
		background: rgba(30, 41, 59, 0.75);
		border-color: rgba(255, 255, 255, 0.1);
	}

	.cia-chat-msg-role {
		font-size: 0.68rem;
		font-weight: 800;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		opacity: 0.7;
		margin-bottom: 2px;
	}

	.cia-chat-msg-text {
		white-space: pre-wrap;
		overflow-wrap: break-word;
	}

	.cia-proposal-box {
		margin-top: 0.55rem;
		padding: 0.6rem 0.75rem;
		border-radius: 8px;
		background: rgba(16, 185, 129, 0.09);
		border: 1px solid rgba(16, 185, 129, 0.32);
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
		font-size: 0.79rem;
	}

	.cia-proposal-title {
		font-size: 0.72rem;
		font-weight: 800;
		text-transform: uppercase;
		letter-spacing: 0.03em;
		color: #059669;
	}

	:global([data-theme="dark"]) .cia-proposal-title {
		color: #34d399;
	}

	.cia-proposal-row {
		line-height: 1.35;
	}

	.cia-proposal-draft pre {
		margin: 0.25rem 0 0;
		padding: 0.45rem 0.6rem;
		border-radius: 6px;
		background: rgba(255, 255, 255, 0.75);
		border: 1px solid rgba(148, 163, 184, 0.25);
		font-family: inherit;
		font-size: 0.8rem;
		white-space: pre-wrap;
		overflow-wrap: break-word;
		color: #0f172a;
	}

	:global([data-theme="dark"]) .cia-proposal-draft pre {
		background: rgba(15, 23, 42, 0.85);
		border-color: rgba(255, 255, 255, 0.12);
		color: #f1f5f9;
	}

	.cia-proposal-actions {
		display: flex;
		justify-content: flex-end;
		margin-top: 0.25rem;
	}

	.btn-apply-proposal {
		background: #10b981;
		color: #ffffff;
		border: none;
		border-radius: 7px;
		padding: 0.42rem 0.85rem;
		font-size: 0.78rem;
		font-weight: 700;
		cursor: pointer;
	}

	.btn-apply-proposal:hover:not(:disabled) {
		background: #059669;
	}

	.btn-apply-proposal.applied {
		background: rgba(16, 185, 129, 0.2);
		color: #047857;
		border: 1px solid rgba(16, 185, 129, 0.45);
		cursor: default;
	}

	:global([data-theme="dark"]) .btn-apply-proposal.applied {
		color: #6ee7b7;
	}

	.cia-chat-error {
		font-size: 0.78rem;
		font-weight: 600;
		color: #dc2626;
	}

	:global([data-theme="dark"]) .cia-chat-error {
		color: #fca5a5;
	}

	.cia-chat-input-row {
		display: flex;
		align-items: stretch;
		gap: 0.55rem;
		width: 100%;
		box-sizing: border-box;
	}

	.cia-chat-input {
		flex: 1 1 auto;
		min-width: 0;
		box-sizing: border-box;
		border-radius: 9px;
		border: 1px solid rgba(148, 163, 184, 0.38);
		padding: 0.55rem 0.75rem;
		font-family: inherit;
		font-size: 0.83rem;
		line-height: 1.4;
		resize: vertical;
		background: rgba(255, 255, 255, 0.9);
		color: #0f172a;
	}

	:global([data-theme="dark"]) .cia-chat-input {
		background: rgba(15, 23, 42, 0.92);
		border-color: rgba(255, 255, 255, 0.16);
		color: #f1f5f9;
	}

	.btn-cia-send {
		flex-shrink: 0;
		background: #4f46e5;
		color: #ffffff;
		border: none;
		border-radius: 9px;
		padding: 0 1rem;
		font-size: 0.82rem;
		font-weight: 700;
		cursor: pointer;
	}

	.btn-cia-send:hover:not(:disabled) {
		background: #4338ca;
	}

	.btn-cia-send:disabled {
		opacity: 0.55;
		cursor: not-allowed;
	}
</style>
