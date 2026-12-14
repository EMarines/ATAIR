<script lang="ts">
  import {
    propertiesStore,
    propertiesEBStore,
    propertiesWAStore,
    waGroupSettingsStore,
    ebColleaguesStore
  } from '$lib/stores/dataStore';
  import { CardProperty, Search } from '$components';
  import EbColleaguePhoneModal from '$lib/components/EbColleaguePhoneModal.svelte';
  import WaGroupsConfigModal from '$lib/components/WaGroupsConfigModal.svelte';
  import {
    isPausedProperty,
    resolvePropertyStatusKey
  } from '$lib/functions/propertyMatching';
  import {
    getPropertyEBAgeDays,
    moveEBToL1,
    needsEBReconfirmation,
    resolveColleaguePhone,
    returnL1ToEB,
    sendColleagueWhatsApp
  } from '$lib/functions/propertiesEB';
  import {
    dismissWAProperty,
    getPropertyWAAgeDays,
    moveWAToL1,
    needsWAReconfirmation,
    restoreWAProperty,
    returnL1ToWA,
    sendWaColleagueWhatsApp
  } from '$lib/functions/propertiesWA';
  import { notifications } from '$lib/stores/notificationStore';
  import type { Property } from '$lib/types';
  import { goto } from '$app/navigation';

  let activeList: 'L1' | 'L2' | 'L2_WA' = 'L1';
  let searchTerm = "";
  let selectedSource: 'all' | 'easybroker' | 'direct' | 'synergy' | 'external' | 'not_published' | 'paused' = 'all';

  // Filtros exclusivos de L2 (propertiesEB)
  let ebStatusFilter: 'all' | 'new' | 'requested' | 'in_l1' | 'reconfirm' = 'all';
  let ebDatePreset: 'all' | '2d' | '7d' | 'over30' | 'custom' = 'all';
  let ebDateFrom = '';
  let ebDateTo = '';
  let reconfirmDays = 30;
  let busyPropId = '';

  // Filtros exclusivos de L2 (propertiesWA - Grupos WhatsApp)
  let waStatusFilter: 'all' | 'new' | 'requested' | 'in_l1' | 'reconfirm' | 'dismissed' = 'all';
  let waDatePreset: 'all' | '2d' | '7d' | 'over30' | 'custom' = 'all';
  let waDateFrom = '';
  let waDateTo = '';
  let waSelectedGroup = 'all';
  let waConfigModalOpen = false;
  let isSyncingWA = false;

  // Modal de teléfono de colega
  let phoneModalOpen = false;
  let phoneModalProp: Property | null = null;
  let phoneModalMode: 'wa1' | 'wa2' = 'wa1';

  function parsePropDateMs(raw: any): number {
    if (!raw) return 0;
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw) || raw <= 0) return 0;
      return raw < 1e11 ? raw * 1000 : raw;
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return 0;
      if (/^\d+(\.\d+)?$/.test(trimmed)) {
        const n = Number(trimmed);
        return Number.isFinite(n) && n > 0 ? (n < 1e11 ? n * 1000 : n) : 0;
      }
      const parsed = Date.parse(trimmed);
      return Number.isNaN(parsed) ? 0 : parsed;
    }
    if (typeof raw === 'object') {
      if (typeof raw.toMillis === 'function') return raw.toMillis() || 0;
      if (typeof raw._seconds === 'number') return raw._seconds * 1000;
      if (typeof raw.seconds === 'number') return raw.seconds * 1000;
    }
    return 0;
  }

  function getPropertyDateMs(prop: Property): number {
    const raw = prop as any;
    const candidates = [raw?.updated_at, raw?.created_at, raw?.updatedAt, raw?.createdAt];
    for (const c of candidates) {
      const ms = parsePropDateMs(c);
      if (ms > 0) return ms;
    }
    return 0;
  }

  // Filtrado reactivo L1 (properties)
  $: filteredProperties = [...$propertiesStore]
    .sort((a, b) => getPropertyDateMs(b) - getPropertyDateMs(a))
    .filter((prop) => {
      const statusKey = resolvePropertyStatusKey(prop);
      const propNotPub = statusKey === 'not_published';
      const propPaused = isPausedProperty(prop);

      if (selectedSource === 'not_published') {
        if (!propNotPub) return false;
      } else if (selectedSource === 'paused') {
        if (!propPaused || propNotPub) return false;
      } else {
        if (!searchTerm.trim() && propPaused) {
          return false;
        }
        if (selectedSource === 'easybroker' && prop.source !== 'easybroker' && !prop.public_id?.startsWith('EB-')) {
          return false;
        }
        if (selectedSource === 'direct' && prop.source !== 'direct') {
          return false;
        }
        if (selectedSource === 'synergy' && prop.source !== 'synergy') {
          return false;
        }
        if (selectedSource === 'external' && prop.source !== 'external') {
          return false;
        }
      }

      if (!searchTerm.trim()) return true;

      const title = prop.title || '';
      const description = prop.description || '';
      const publicId = prop.public_id || '';
      const location = typeof prop.location === 'string' ? prop.location : (prop.location?.name || '');

      const contInfo = (title + " " + description + " " + publicId + " " + location)
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();

      return contInfo.includes(
        searchTerm
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase()
      );
    });

  // Filtrado reactivo L2 (propertiesEB)
  $: filteredEBProperties = [...$propertiesEBStore]
    .sort((a, b) => Number(b.ebPublishedAtMs || b.created_at || b.capturedAtMs || 0) - Number(a.ebPublishedAtMs || a.created_at || a.capturedAtMs || 0))
    .filter((prop) => {
      const ageDays = getPropertyEBAgeDays(prop);
      const needsReconf = needsEBReconfirmation(prop, reconfirmDays);

      if (ebStatusFilter === 'new' && (prop.inL1 || prop.waRequestedAtMs)) return false;
      if (ebStatusFilter === 'requested' && (!prop.waRequestedAtMs || prop.inL1)) return false;
      if (ebStatusFilter === 'in_l1' && !prop.inL1) return false;
      if (ebStatusFilter === 'reconfirm' && !needsReconf) return false;

      if (ebDatePreset === '2d' && (ageDays === null || ageDays > 2)) return false;
      if (ebDatePreset === '7d' && (ageDays === null || ageDays > 7)) return false;
      if (ebDatePreset === 'over30' && (ageDays === null || ageDays < reconfirmDays)) return false;
      if (ebDatePreset === 'custom') {
        const ts = Number(prop.ebPublishedAtMs || prop.created_at || prop.capturedAtMs || 0);
        if (ebDateFrom) {
          const fromMs = new Date(`${ebDateFrom}T00:00:00`).getTime();
          if (!ts || ts < fromMs) return false;
        }
        if (ebDateTo) {
          const toMs = new Date(`${ebDateTo}T23:59:59.999`).getTime();
          if (!ts || ts > toMs) return false;
        }
      }

      if (!searchTerm.trim()) return true;
      const loc = typeof prop.location === 'string' ? prop.location : (prop.location?.name || '');
      const haystack = `${prop.title || ''} ${prop.description || ''} ${prop.public_id || ''} ${loc} ${prop.agencyName || ''} ${prop.agentName || ''}`
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();
      return haystack.includes(
        searchTerm.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
      );
    });

  // Contadores reactivos L1
  $: activeProps = $propertiesStore.filter((p) => !isPausedProperty(p));
  $: notPublishedCount = $propertiesStore.filter((p) => resolvePropertyStatusKey(p) === 'not_published').length;
  $: pausedCount = $propertiesStore.filter((p) => isPausedProperty(p) && resolvePropertyStatusKey(p) !== 'not_published').length;
  $: totalCount = activeProps.length;
  $: ebCount = activeProps.filter(p => p.source === 'easybroker' || p.public_id?.startsWith('EB-')).length;
  $: directCount = activeProps.filter(p => p.source === 'direct').length;
  $: synergyCount = activeProps.filter(p => p.source === 'synergy').length;
  $: externalCount = activeProps.filter(p => p.source === 'external').length;

  // Contadores reactivos L2
  $: ebTotalCount = $propertiesEBStore.length;
  $: ebNewCount = $propertiesEBStore.filter((p) => !p.inL1 && !p.waRequestedAtMs).length;
  $: ebRequestedCount = $propertiesEBStore.filter((p) => Boolean(p.waRequestedAtMs) && !p.inL1).length;
  $: ebInL1Count = $propertiesEBStore.filter((p) => Boolean(p.inL1)).length;
  $: ebReconfirmCount = $propertiesEBStore.filter((p) => needsEBReconfirmation(p, reconfirmDays)).length;

  // Filtrado y contadores reactivos L2 (propertiesWA - Grupos WhatsApp)
  $: waAvailableGroups = Array.from(
    new Map(
      $propertiesWAStore
        .filter((p) => p.waGroupJid && p.waGroupName)
        .map((p) => [String(p.waGroupJid), String(p.waGroupName)])
    ).entries()
  ).map(([jid, name]) => ({ jid, name }));

  $: filteredWAProperties = [...$propertiesWAStore]
    .sort((a, b) => Number(b.waPublishedAtMs || b.capturedAtMs || b.created_at || 0) - Number(a.waPublishedAtMs || a.capturedAtMs || a.created_at || 0))
    .filter((prop) => {
      const isDismissed = prop.wa_status === 'dismissed';
      if (waStatusFilter === 'dismissed') {
        if (!isDismissed) return false;
      } else {
        if (isDismissed) return false;
        const ageDays = getPropertyWAAgeDays(prop);
        const needsReconf = needsWAReconfirmation(prop, reconfirmDays);

        if (waStatusFilter === 'new' && (prop.inL1 || prop.waRequestedAtMs)) return false;
        if (waStatusFilter === 'requested' && (!prop.waRequestedAtMs || prop.inL1)) return false;
        if (waStatusFilter === 'in_l1' && !prop.inL1) return false;
        if (waStatusFilter === 'reconfirm' && !needsReconf) return false;

        if (waDatePreset === '2d' && (ageDays === null || ageDays > 2)) return false;
        if (waDatePreset === '7d' && (ageDays === null || ageDays > 7)) return false;
        if (waDatePreset === 'over30' && (ageDays === null || ageDays < reconfirmDays)) return false;
        if (waDatePreset === 'custom') {
          const ts = Number(prop.waPublishedAtMs || prop.capturedAtMs || prop.created_at || 0);
          if (waDateFrom) {
            const fromMs = new Date(`${waDateFrom}T00:00:00`).getTime();
            if (!ts || ts < fromMs) return false;
          }
          if (waDateTo) {
            const toMs = new Date(`${waDateTo}T23:59:59.999`).getTime();
            if (!ts || ts > toMs) return false;
          }
        }
      }

      if (waSelectedGroup !== 'all') {
        const seenInGroup =
          prop.waGroupJid === waSelectedGroup ||
          (Array.isArray(prop.waGroupsSeen) && prop.waGroupsSeen.some((g) => g.jid === waSelectedGroup));
        if (!seenInGroup) return false;
      }

      if (!searchTerm.trim()) return true;
      const loc = typeof prop.location === 'string' ? prop.location : (prop.location?.name || '');
      const haystack = `${prop.title || ''} ${prop.description || ''} ${prop.public_id || ''} ${loc} ${prop.waGroupName || ''} ${prop.agentName || ''} ${prop.agentPhone || ''}`
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();
      return haystack.includes(
        searchTerm.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
      );
    });

  $: waActiveStore = $propertiesWAStore.filter((p) => p.wa_status !== 'dismissed');
  $: waTotalCount = waActiveStore.length;
  $: waNewCount = waActiveStore.filter((p) => !p.inL1 && !p.waRequestedAtMs).length;
  $: waRequestedCount = waActiveStore.filter((p) => Boolean(p.waRequestedAtMs) && !p.inL1).length;
  $: waInL1Count = waActiveStore.filter((p) => Boolean(p.inL1)).length;
  $: waReconfirmCount = waActiveStore.filter((p) => needsWAReconfirmation(p, reconfirmDays)).length;
  $: waDismissedCount = $propertiesWAStore.filter((p) => p.wa_status === 'dismissed').length;
  $: waEnabledGroupsCount = ($waGroupSettingsStore?.enabledGroups || []).filter((g) => g.enabled).length;

  function seleProperty(prop: Property) {
    const idToUse = prop.public_id || prop.id || prop.clavePropiedad || prop.claveEB || prop.claveMH;
    if (idToUse) {
      goto("/property/" + encodeURIComponent(idToUse));
    }
  }

  async function handleColleagueWA(prop: Property, mode: 'wa1' | 'wa2') {
    const savedPhone = resolveColleaguePhone(prop, $ebColleaguesStore);
    if (!savedPhone) {
      phoneModalProp = prop;
      phoneModalMode = mode;
      phoneModalOpen = true;
      return;
    }
    try {
      await sendColleagueWhatsApp(prop, mode, savedPhone);
      notifications.success(
        mode === 'wa1'
          ? `📲 WhatsApp de autorización abierto (${prop.agencyName || 'colega'}).`
          : `📲 WhatsApp de reconfirmación (> ${reconfirmDays}d) abierto.`,
        4500
      );
    } catch (err: any) {
      notifications.error(err?.message || 'Error al abrir WhatsApp.', 5000);
    }
  }

  async function handleMoveToL1(prop: Property) {
    const id = String(prop.public_id || prop.id || '');
    if (!id || busyPropId) return;
    busyPropId = id;
    try {
      await moveEBToL1(prop);
      notifications.success(`✅ ${id} pasó a L1 como No Publicada (marca de agua "En L1" en L2).`, 5000);
    } catch (err: any) {
      notifications.error(err?.message || 'No se pudo mover a L1.', 5000);
    } finally {
      busyPropId = '';
    }
  }

  async function handleReturnToL2(prop: Property) {
    const id = String(prop.public_id || prop.id || '');
    if (!id || busyPropId) return;
    busyPropId = id;
    try {
      if (prop.fromPropertiesWA) {
        await returnL1ToWA(prop);
        notifications.info(`↩️ ${id} regresó a L2 Grupos WA y se quitó de L1.`, 4500);
      } else {
        await returnL1ToEB(prop);
        notifications.info(`↩️ ${id} regresó a L2 y se quitó de L1.`, 4500);
      }
    } catch (err: any) {
      notifications.error(err?.message || 'No se pudo regresar a L2.', 5000);
    } finally {
      busyPropId = '';
    }
  }

  async function handleWaGroupColleagueWA(prop: Property, mode: 'wa1' | 'wa2') {
    if (!prop.agentPhone) {
      notifications.error('Esta propiedad no trae número de teléfono del colega.', 4500);
      return;
    }
    try {
      await sendWaColleagueWhatsApp(prop, mode, prop.agentPhone);
      notifications.success(
        mode === 'wa1'
          ? `📲 WhatsApp abierto con ${prop.agentName || 'colega'} (${prop.waGroupName || 'Grupo WA'}).`
          : `📲 WhatsApp de reconfirmación (> ${reconfirmDays}d) abierto.`,
        4500
      );
    } catch (err: any) {
      notifications.error(err?.message || 'Error al abrir WhatsApp.', 5000);
    }
  }

  async function handleMoveWAToL1(prop: Property) {
    const id = String(prop.public_id || prop.id || '');
    if (!id || busyPropId) return;
    busyPropId = id;
    try {
      await moveWAToL1(prop);
      notifications.success(`✅ ${id} pasó a L1 como No Publicada (marca de agua "En L1" en L2 WA).`, 5000);
    } catch (err: any) {
      notifications.error(err?.message || 'No se pudo mover a L1.', 5000);
    } finally {
      busyPropId = '';
    }
  }

  async function handleDismissWA(prop: Property) {
    const id = String(prop.public_id || prop.id || '');
    if (!id || busyPropId) return;
    busyPropId = id;
    try {
      await dismissWAProperty(prop);
      notifications.info(`🗑️ ${id} movida a Descartadas.`, 3500);
    } catch (err: any) {
      notifications.error(err?.message || 'No se pudo descartar.', 4500);
    } finally {
      busyPropId = '';
    }
  }

  async function handleRestoreWA(prop: Property) {
    const id = String(prop.public_id || prop.id || '');
    if (!id || busyPropId) return;
    busyPropId = id;
    try {
      await restoreWAProperty(prop);
      notifications.success(`♻️ ${id} restaurada a L2 Grupos WA.`, 3500);
    } catch (err: any) {
      notifications.error(err?.message || 'No se pudo restaurar.', 4500);
    } finally {
      busyPropId = '';
    }
  }

  async function handleSyncWaGroups() {
    if (isSyncingWA) return;
    isSyncingWA = true;
    try {
      const res = await fetch('/api/wa-groups/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || data?.message || `Error HTTP ${res.status}`);
      }
      if (data.scannedGroups === 0) {
        notifications.info(data.message || 'Configura primero tus grupos de WhatsApp habilitados.', 5000);
        waConfigModalOpen = true;
      } else {
        notifications.success(
          `✅ Sincronización WA lista: ${data.created || 0} nuevas, ${data.merged || 0} duplicadas, ${data.skipped || 0} descartadas (${data.scannedGroups} grupo(s)).`,
          6000
        );
      }
    } catch (err: any) {
      notifications.error(err?.message || 'No se pudo sincronizar grupos de WhatsApp.', 5000);
    } finally {
      isSyncingWA = false;
    }
  }

  function formatShortDate(ms: unknown): string {
    const n = Number(ms || 0);
    if (!n) return '';
    return new Date(n).toLocaleDateString('es-MX', { day: '2-digit', month: 'short' });
  }
</script>
 
  <!-- Renderización -->
  <div class="mainContainer">
      
    <div class="title__head">
      <div class="title-action-row">
        <h1 class="title">Propiedades</h1>
        <div class="list-switch" role="tablist" aria-label="Switch exclusivo L1 o L2">
          <button
            type="button"
            role="tab"
            aria-selected={activeList === 'L1'}
            class="list-switch-btn"
            class:active={activeList === 'L1'}
            on:click={() => (activeList = 'L1')}
          >
            L1 · Mi Inventario <span class="tab-badge">{$propertiesStore.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeList === 'L2'}
            class="list-switch-btn list-switch-btn--eb"
            class:active={activeList === 'L2'}
            on:click={() => (activeList = 'L2')}
          >
            L2 · Bolsa EB <span class="tab-badge">{ebTotalCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeList === 'L2_WA'}
            class="list-switch-btn list-switch-btn--wa"
            class:active={activeList === 'L2_WA'}
            on:click={() => (activeList = 'L2_WA')}
          >
            L2 · Grupos WA <span class="tab-badge">{waTotalCount}</span>
          </button>
        </div>
        <div class="header-actions-group">
          <a href="/subir-propiedad" class="btn-subir-propiedad">
            <span class="plus-icon">+</span> Subir Propiedad
          </a>
        </div>
      </div>

      {#if activeList === 'L1'}
      <!-- Selector de Origen / Fuente (L1) -->
      <div class="source-tabs">
        <button 
          class="source-tab" 
          class:active={selectedSource === 'all'} 
          on:click={() => selectedSource = 'all'}
        >
          Todas <span class="tab-badge">{totalCount}</span>
        </button>
        <button 
          class="source-tab" 
          class:active={selectedSource === 'easybroker'} 
          on:click={() => selectedSource = 'easybroker'}
        >
          MatchHome <span class="tab-badge">{ebCount}</span>
        </button>
        {#if directCount > 0}
          <button 
            class="source-tab" 
            class:active={selectedSource === 'direct'} 
            on:click={() => selectedSource = 'direct'}
          >
            Directas <span class="tab-badge">{directCount}</span>
          </button>
        {/if}
        {#if synergyCount > 0}
          <button 
            class="source-tab" 
            class:active={selectedSource === 'synergy'} 
            on:click={() => selectedSource = 'synergy'}
          >
            Sinergias <span class="tab-badge">{synergyCount}</span>
          </button>
        {/if}
        {#if externalCount > 0}
          <button 
            class="source-tab" 
            class:active={selectedSource === 'external'} 
            on:click={() => selectedSource = 'external'}
          >
            Externas <span class="tab-badge">{externalCount}</span>
          </button>
        {/if}
        {#if notPublishedCount > 0}
          <button
            class="source-tab notpub-tab"
            class:active={selectedSource === 'not_published'}
            on:click={() => (selectedSource = 'not_published')}
          >
            🔒 No publicadas <span class="tab-badge">{notPublishedCount}</span>
          </button>
        {/if}
        <button
          class="source-tab paused-tab"
          class:active={selectedSource === 'paused'}
          on:click={() => (selectedSource = 'paused')}
        >
          ⏸ En pausa <span class="tab-badge">{pausedCount}</span>
        </button>
      </div>
      {:else if activeList === 'L2'}
      <!-- Controles exclusivos de L2 (propertiesEB) -->
      <div class="source-tabs">
        <button class="source-tab" class:active={ebStatusFilter === 'all'} on:click={() => (ebStatusFilter = 'all')}>
          Todas L2 <span class="tab-badge">{ebTotalCount}</span>
        </button>
        <button class="source-tab" class:active={ebStatusFilter === 'new'} on:click={() => (ebStatusFilter = 'new')}>
          Nuevas <span class="tab-badge">{ebNewCount}</span>
        </button>
        <button class="source-tab" class:active={ebStatusFilter === 'requested'} on:click={() => (ebStatusFilter = 'requested')}>
          📩 Solicitadas <span class="tab-badge">{ebRequestedCount}</span>
        </button>
        <button class="source-tab" class:active={ebStatusFilter === 'in_l1'} on:click={() => (ebStatusFilter = 'in_l1')}>
          ✅ En L1 <span class="tab-badge">{ebInL1Count}</span>
        </button>
        <button class="source-tab paused-tab" class:active={ebStatusFilter === 'reconfirm'} on:click={() => (ebStatusFilter = 'reconfirm')}>
          ⚠️ +{reconfirmDays}d Reconfirmar <span class="tab-badge">{ebReconfirmCount}</span>
        </button>
      </div>

      <div class="eb-date-bar">
        <div class="eb-date-presets">
          <button type="button" class="eb-mini-chip" class:active={ebDatePreset === 'all'} on:click={() => (ebDatePreset = 'all')}>Cualquier fecha</button>
          <button type="button" class="eb-mini-chip" class:active={ebDatePreset === '2d'} on:click={() => (ebDatePreset = '2d')}>Últimos 2 días</button>
          <button type="button" class="eb-mini-chip" class:active={ebDatePreset === '7d'} on:click={() => (ebDatePreset = '7d')}>Últimos 7 días</button>
          <button type="button" class="eb-mini-chip" class:active={ebDatePreset === 'over30'} on:click={() => (ebDatePreset = 'over30')}>+{reconfirmDays} días</button>
          <button type="button" class="eb-mini-chip" class:active={ebDatePreset === 'custom'} on:click={() => (ebDatePreset = 'custom')}>Rango</button>
        </div>
        {#if ebDatePreset === 'custom'}
          <div class="eb-date-inputs">
            <input type="date" bind:value={ebDateFrom} aria-label="Desde" />
            <span>a</span>
            <input type="date" bind:value={ebDateTo} aria-label="Hasta" />
          </div>
        {/if}
        <label class="eb-threshold-label">
          Alerta >
          <input type="number" min="1" max="365" bind:value={reconfirmDays} class="eb-threshold-input" />
          días
        </label>
      </div>
      {:else}
      <!-- Controles exclusivos de L2 (propertiesWA - Grupos WhatsApp) -->
      <div class="source-tabs">
        <button class="source-tab" class:active={waStatusFilter === 'all'} on:click={() => (waStatusFilter = 'all')}>
          Todas WA <span class="tab-badge">{waTotalCount}</span>
        </button>
        <button class="source-tab" class:active={waStatusFilter === 'new'} on:click={() => (waStatusFilter = 'new')}>
          Nuevas <span class="tab-badge">{waNewCount}</span>
        </button>
        <button class="source-tab" class:active={waStatusFilter === 'requested'} on:click={() => (waStatusFilter = 'requested')}>
          📩 Solicitadas <span class="tab-badge">{waRequestedCount}</span>
        </button>
        <button class="source-tab" class:active={waStatusFilter === 'in_l1'} on:click={() => (waStatusFilter = 'in_l1')}>
          ✅ En L1 <span class="tab-badge">{waInL1Count}</span>
        </button>
        <button class="source-tab paused-tab" class:active={waStatusFilter === 'reconfirm'} on:click={() => (waStatusFilter = 'reconfirm')}>
          ⚠️ +{reconfirmDays}d Reconfirmar <span class="tab-badge">{waReconfirmCount}</span>
        </button>
        {#if waDismissedCount > 0}
          <button class="source-tab notpub-tab" class:active={waStatusFilter === 'dismissed'} on:click={() => (waStatusFilter = 'dismissed')}>
            🗑️ Descartadas <span class="tab-badge">{waDismissedCount}</span>
          </button>
        {/if}
      </div>

      <div class="eb-date-bar">
        <div class="eb-date-presets">
          <button type="button" class="eb-mini-chip wa-chip" class:active={waDatePreset === 'all'} on:click={() => (waDatePreset = 'all')}>Cualquier fecha</button>
          <button type="button" class="eb-mini-chip wa-chip" class:active={waDatePreset === '2d'} on:click={() => (waDatePreset = '2d')}>Últimos 2 días</button>
          <button type="button" class="eb-mini-chip wa-chip" class:active={waDatePreset === '7d'} on:click={() => (waDatePreset = '7d')}>Últimos 7 días</button>
          <button type="button" class="eb-mini-chip wa-chip" class:active={waDatePreset === 'over30'} on:click={() => (waDatePreset = 'over30')}>+{reconfirmDays} días</button>
          <button type="button" class="eb-mini-chip wa-chip" class:active={waDatePreset === 'custom'} on:click={() => (waDatePreset = 'custom')}>Rango</button>
        </div>
        {#if waDatePreset === 'custom'}
          <div class="eb-date-inputs">
            <input type="date" bind:value={waDateFrom} aria-label="Desde" />
            <span>a</span>
            <input type="date" bind:value={waDateTo} aria-label="Hasta" />
          </div>
        {/if}
        {#if waAvailableGroups.length > 0}
          <select bind:value={waSelectedGroup} class="wa-group-filter" aria-label="Filtrar por grupo WA">
            <option value="all">Todos los grupos ({waAvailableGroups.length})</option>
            {#each waAvailableGroups as grp}
              <option value={grp.jid}>{grp.name}</option>
            {/each}
          </select>
        {/if}
        <button type="button" class="wa-toolbar-btn" on:click={() => (waConfigModalOpen = true)}>
          ⚙️ Configurar Grupos ({waEnabledGroupsCount})
        </button>
        <button type="button" class="wa-toolbar-btn wa-toolbar-btn--sync" disabled={isSyncingWA} on:click={handleSyncWaGroups}>
          {isSyncingWA ? '⏳ Sincronizando...' : '🔄 Sincronizar ahora'}
        </button>
      </div>
      {/if}

      <div class="title__inter">
        <Search bind:searchTerm on:input={() => {}} on:keydown={() => {}}/>
      </div>
    </div>

    {#if activeList === 'L1'}
      <div class="card__container">
        {#each filteredProperties as prop}
          <div class="l2-card-wrapper">
            <div class="card__prop"
              on:click={() => seleProperty(prop)} 
              on:keydown={(e) => e.key === 'Enter' && seleProperty(prop)}
              role="button"
              tabindex="0"
            >
              <CardProperty property={prop} />
            </div>
            {#if prop.fromPropertiesEB || prop.fromPropertiesWA}
              <div class="eb-card-footer">
                <span class="eb-card-meta">
                  {#if prop.fromPropertiesWA}
                    💬 {prop.waGroupName || 'Grupo WA'}
                  {:else}
                    🏢 {prop.agencyName || 'Bolsa EB'}
                  {/if}
                </span>
                <button
                  type="button"
                  class="eb-act-btn eb-act-return"
                  disabled={busyPropId === (prop.public_id || prop.id)}
                  on:click|stopPropagation={() => handleReturnToL2(prop)}
                >
                  ↩️ Regresar a L2
                </button>
              </div>
            {/if}
          </div>
        {:else}
          <div class="empty-state">
            <p>No se encontraron propiedades en L1 con los criterios seleccionados.</p>
          </div>
        {/each}  
      </div>
    {:else if activeList === 'L2'}
      <div class="card__container">
        {#each filteredEBProperties as prop (prop.public_id || prop.id)}
          {@const needsReconf = needsEBReconfirmation(prop, reconfirmDays)}
          <div class="l2-card-wrapper">
            <div class="card__prop"
              on:click={() => seleProperty(prop)}
              on:keydown={(e) => e.key === 'Enter' && seleProperty(prop)}
              role="button"
              tabindex="0"
            >
              <CardProperty property={prop} showEbBadges={true} {reconfirmDays} />
            </div>
            <div class="eb-card-footer">
              <div class="eb-card-meta-row">
                <span class="eb-card-meta" title="{prop.agencyName || ''} · {prop.agentName || ''}">
                  🏢 {prop.agencyName || 'Inmobiliaria EB'}{prop.agentName ? ` · ${prop.agentName}` : ''}
                </span>
                {#if prop.ebPublishedText || prop.ebPublishedAtMs}
                  <span class="eb-card-date">{prop.ebPublishedText || formatShortDate(prop.ebPublishedAtMs)}</span>
                {/if}
              </div>
              <div class="eb-card-actions">
                <button
                  type="button"
                  class="eb-act-btn eb-act-wa"
                  on:click|stopPropagation={() => handleColleagueWA(prop, 'wa1')}
                  title="Enviar WA de disponibilidad y autorización"
                >
                  <i class="fa-brands fa-whatsapp"></i>
                  {prop.waRequestedAtMs ? `WA1 (${formatShortDate(prop.waRequestedAtMs)})` : 'WA 1'}
                </button>
                {#if needsReconf || prop.waRequestedAtMs}
                  <button
                    type="button"
                    class="eb-act-btn"
                    class:eb-act-warn={needsReconf}
                    on:click|stopPropagation={() => handleColleagueWA(prop, 'wa2')}
                    title="Enviar WA de reconfirmación (> {reconfirmDays} días)"
                  >
                    WA 2
                  </button>
                {/if}
                {#if prop.inL1}
                  <button
                    type="button"
                    class="eb-act-btn eb-act-return"
                    disabled={busyPropId === (prop.public_id || prop.id)}
                    on:click|stopPropagation={() => handleReturnToL2(prop)}
                    title="Quitar de L1 y limpiar marca de agua en L2"
                  >
                    ↩️ Regresar L2
                  </button>
                {:else}
                  <button
                    type="button"
                    class="eb-act-btn eb-act-l1"
                    disabled={busyPropId === (prop.public_id || prop.id)}
                    on:click|stopPropagation={() => handleMoveToL1(prop)}
                    title="Copiar a L1 como No publicada (deja marca de agua en L2)"
                  >
                    ➡️ Pasar L1
                  </button>
                {/if}
              </div>
            </div>
          </div>
        {:else}
          <div class="empty-state">
            <p>No hay propiedades en L2 (Bolsa EB) con los criterios seleccionados.</p>
          </div>
        {/each}
      </div>
    {:else}
      <div class="card__container">
        {#each filteredWAProperties as prop (prop.public_id || prop.id)}
          {@const needsReconf = needsWAReconfirmation(prop, reconfirmDays)}
          {@const extraGroupsCount = Array.isArray(prop.waGroupsSeen) && prop.waGroupsSeen.length > 1 ? prop.waGroupsSeen.length - 1 : 0}
          <div class="l2-card-wrapper">
            <div class="card__prop"
              on:click={() => seleProperty(prop)}
              on:keydown={(e) => e.key === 'Enter' && seleProperty(prop)}
              role="button"
              tabindex="0"
            >
              <CardProperty property={prop} showEbBadges={true} {reconfirmDays} />
            </div>
            <div class="eb-card-footer wa-card-footer">
              <div class="eb-card-meta-row">
                <span class="eb-card-meta" title="{prop.waGroupName || ''} · {prop.agentName || ''} · {prop.agentPhone || ''}">
                  💬 {prop.waGroupName || 'Grupo WA'}{#if extraGroupsCount > 0} (+{extraGroupsCount}){/if}
                </span>
                {#if prop.waPublishedAtMs || prop.capturedAtMs}
                  <span class="eb-card-date">{formatShortDate(prop.waPublishedAtMs || prop.capturedAtMs)}</span>
                {/if}
              </div>
              <div class="eb-card-meta-row">
                <span class="eb-card-meta" title="{prop.agentName || ''} · {prop.agentPhone || ''}">
                  👤 {prop.agentName || 'Colega'}{prop.agentPhone ? ` · ${prop.agentPhone}` : ''}
                </span>
                <div class="wa-chips-inline">
                  {#if prop.waContentType === 'flyer'}
                    <span class="wa-mini-badge">🖼️ Flyer</span>
                  {/if}
                  {#if prop.ebMatchId}
                    <span class="wa-mini-badge wa-mini-badge--eb">🔗 {prop.ebMatchId}</span>
                  {/if}
                </div>
              </div>
              <div class="eb-card-actions">
                <button
                  type="button"
                  class="eb-act-btn eb-act-wa"
                  on:click|stopPropagation={() => handleWaGroupColleagueWA(prop, 'wa1')}
                  title="Enviar WA de disponibilidad y autorización al colega"
                >
                  <i class="fa-brands fa-whatsapp"></i>
                  {prop.waRequestedAtMs ? `WA1 (${formatShortDate(prop.waRequestedAtMs)})` : 'WA 1'}
                </button>
                {#if needsReconf || prop.waRequestedAtMs}
                  <button
                    type="button"
                    class="eb-act-btn"
                    class:eb-act-warn={needsReconf}
                    on:click|stopPropagation={() => handleWaGroupColleagueWA(prop, 'wa2')}
                    title="Enviar WA de reconfirmación (> {reconfirmDays} días)"
                  >
                    WA 2
                  </button>
                {/if}
                {#if prop.wa_status === 'dismissed'}
                  <button
                    type="button"
                    class="eb-act-btn eb-act-l1"
                    disabled={busyPropId === (prop.public_id || prop.id)}
                    on:click|stopPropagation={() => handleRestoreWA(prop)}
                  >
                    ♻️ Restaurar
                  </button>
                {:else}
                  {#if prop.inL1}
                    <button
                      type="button"
                      class="eb-act-btn eb-act-return"
                      disabled={busyPropId === (prop.public_id || prop.id)}
                      on:click|stopPropagation={() => handleReturnToL2(prop)}
                      title="Quitar de L1 y limpiar marca de agua en L2 WA"
                    >
                      ↩️ Regresar L2
                    </button>
                  {:else}
                    <button
                      type="button"
                      class="eb-act-btn eb-act-l1"
                      disabled={busyPropId === (prop.public_id || prop.id)}
                      on:click|stopPropagation={() => handleMoveWAToL1(prop)}
                      title="Copiar a L1 como No publicada (deja marca de agua en L2 WA)"
                    >
                      ➡️ Pasar L1
                    </button>
                  {/if}
                  <button
                    type="button"
                    class="eb-act-btn wa-act-dismiss"
                    disabled={busyPropId === (prop.public_id || prop.id)}
                    on:click|stopPropagation={() => handleDismissWA(prop)}
                    title="Descartar esta oferta de la vista L2 WA"
                  >
                    🗑️
                  </button>
                {/if}
              </div>
            </div>
          </div>
        {:else}
          <div class="empty-state">
            <p>
              No hay propiedades en L2 (Grupos WA) con los criterios seleccionados.
              {#if waEnabledGroupsCount === 0}
                Configura tus grupos inmobiliarios y ejecuta "Sincronizar ahora".
              {/if}
            </p>
          </div>
        {/each}
      </div>
    {/if}
    
  </div>

  <EbColleaguePhoneModal
    open={phoneModalOpen}
    property={phoneModalProp}
    mode={phoneModalMode}
    onClose={() => (phoneModalOpen = false)}
  />

  <WaGroupsConfigModal
    open={waConfigModalOpen}
    onClose={() => (waConfigModalOpen = false)}
  />


<style>

.mainContainer {
  display: flex;
  flex-direction: column;
  width: 100%;
  max-width: 1200px;
  margin: 0 auto;
  padding: 10px;
  align-items: center;
}

.title__head {
  display: flex;
  flex-direction: column;
  align-items: center;
  width: 100%;
  margin-bottom: 1rem;
}

.title-action-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  width: 100%;
  padding: 0 1rem;
  margin-bottom: 0.75rem;
  flex-wrap: wrap;
  gap: 0.75rem;
}

.header-actions-group {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  flex-wrap: wrap;
}

.btn-subir-propiedad {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  background: linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%);
  color: #ffffff;
  padding: 0.55rem 1.15rem;
  border-radius: 0.5rem;
  text-decoration: none;
  font-weight: 600;
  font-size: 0.88rem;
  box-shadow: 0 4px 14px rgba(99, 102, 241, 0.35);
  transition: all 0.2s ease;
}

.btn-subir-propiedad:hover {
  transform: translateY(-2px);
  box-shadow: 0 6px 20px rgba(99, 102, 241, 0.5);
  color: #ffffff;
}

.plus-icon {
  font-size: 1.1rem;
  font-weight: 700;
  line-height: 1;
}

.title__inter {
  display: flex;
  flex-direction: row;
  width: 100%;
  justify-content: space-around;
  align-items: center;
  padding: 0 1rem;
}

.card__container {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  width: 100%;
  gap: 1rem;
  box-sizing: border-box;
}

.card__prop {
  display: flex;
  background-color: transparent;
  /* border-radius: 5px; */
  transition: background-color 0.2s ease;
  cursor: pointer;
  width: 100%;
  box-sizing: border-box;
}

.card__prop :global(> *) {
  background-color: rgb(31, 31, 31);
  border-radius: 5px;
  width: 100%;
  height: 100%;
  transition: background-color 0.2s ease;
  box-sizing: border-box;
}

.card__prop:hover :global(> *) {
  background-color: rgb(63, 63, 63);
}

.source-tabs {
  display: flex;
  gap: 0.5rem;
  margin-bottom: 1rem;
  flex-wrap: wrap;
  justify-content: center;
}

.source-tab {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.45rem 0.9rem;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 20px;
  color: #ccc;
  font-size: 0.85rem;
  cursor: pointer;
  transition: all 0.2s ease;
}

.source-tab:hover {
  background: rgba(255, 255, 255, 0.12);
  color: #fff;
}

.source-tab.active {
  background: #6b21a8;
  border-color: #9333ea;
  color: #fff;
  font-weight: 500;
}

.source-tab.paused-tab {
  border-color: rgba(245, 158, 11, 0.35);
  color: #fcd34d;
}

.source-tab.paused-tab:hover {
  background: rgba(245, 158, 11, 0.16);
  color: #fef3c7;
}

.source-tab.paused-tab.active {
  background: #d97706;
  border-color: #f59e0b;
  color: #fffbeb;
  font-weight: 600;
}

.tab-badge {
  background: rgba(0, 0, 0, 0.35);
  padding: 0.1rem 0.45rem;
  border-radius: 10px;
  font-size: 0.75rem;
}

.empty-state {
  grid-column: 1 / -1;
  text-align: center;
  padding: 3rem 1rem;
  color: #888;
  font-size: 0.95rem;
}

.list-switch {
  display: inline-flex;
  background: rgba(15, 23, 42, 0.85);
  border: 1px solid rgba(148, 163, 184, 0.28);
  border-radius: 999px;
  padding: 3px;
  gap: 4px;
}

.list-switch-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  border: none;
  background: transparent;
  color: #cbd5e1;
  padding: 0.42rem 0.95rem;
  border-radius: 999px;
  font-size: 0.85rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s ease;
}

.list-switch-btn.active {
  background: #6b21a8;
  color: #ffffff;
}

.list-switch-btn--eb.active {
  background: #0284c7;
  color: #ffffff;
}

.list-switch-btn--wa.active {
  background: #059669;
  color: #ffffff;
}

.eb-mini-chip.wa-chip.active {
  background: #059669;
  border-color: #34d399;
}

.wa-group-filter {
  background: #0f172a;
  color: #f8fafc;
  border: 1px solid #334155;
  border-radius: 8px;
  padding: 0.28rem 0.55rem;
  font-size: 0.78rem;
  max-width: 210px;
}

.wa-toolbar-btn {
  background: rgba(15, 23, 42, 0.9);
  border: 1px solid rgba(148, 163, 184, 0.35);
  color: #e2e8f0;
  border-radius: 8px;
  padding: 0.3rem 0.7rem;
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
}

.wa-toolbar-btn--sync {
  background: rgba(5, 150, 105, 0.25);
  border-color: rgba(52, 211, 153, 0.5);
  color: #a7f3d0;
}

.wa-toolbar-btn--sync:disabled {
  opacity: 0.6;
  cursor: wait;
}

.wa-card-footer {
  border-color: rgba(16, 185, 129, 0.25);
}

.wa-chips-inline {
  display: inline-flex;
  gap: 0.25rem;
  flex-shrink: 0;
}

.wa-mini-badge {
  font-size: 0.66rem;
  padding: 0.08rem 0.35rem;
  border-radius: 6px;
  background: rgba(16, 185, 129, 0.18);
  color: #6ee7b7;
  border: 1px solid rgba(16, 185, 129, 0.35);
}

.wa-mini-badge--eb {
  background: rgba(2, 132, 199, 0.2);
  color: #7dd3fc;
  border-color: rgba(56, 189, 248, 0.35);
}

.wa-act-dismiss {
  flex: 0 0 auto;
  padding: 0.28rem 0.45rem;
  background: rgba(239, 68, 68, 0.14);
  border-color: rgba(239, 68, 68, 0.35);
  color: #fca5a5;
}

.source-tab.notpub-tab {
  border-color: rgba(148, 163, 184, 0.4);
  color: #cbd5e1;
}

.source-tab.notpub-tab.active {
  background: #475569;
  border-color: #94a3b8;
  color: #ffffff;
}

.eb-date-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 0.6rem;
  margin-bottom: 0.75rem;
}

.eb-date-presets {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}

.eb-mini-chip {
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.14);
  color: #cbd5e1;
  border-radius: 8px;
  padding: 0.28rem 0.65rem;
  font-size: 0.78rem;
  cursor: pointer;
}

.eb-mini-chip.active {
  background: #0284c7;
  border-color: #38bdf8;
  color: #ffffff;
  font-weight: 600;
}

.eb-date-inputs {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  font-size: 0.78rem;
  color: #cbd5e1;
}

.eb-date-inputs input {
  background: #0f172a;
  color: #f8fafc;
  border: 1px solid #334155;
  border-radius: 6px;
  padding: 0.2rem 0.4rem;
  font-size: 0.78rem;
}

.eb-threshold-label {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  font-size: 0.78rem;
  color: #cbd5e1;
}

.eb-threshold-input {
  width: 52px;
  background: #0f172a;
  color: #f8fafc;
  border: 1px solid #334155;
  border-radius: 6px;
  padding: 0.2rem 0.35rem;
  font-size: 0.78rem;
  text-align: center;
}

.l2-card-wrapper {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.eb-card-footer {
  background: rgba(15, 23, 42, 0.85);
  border: 1px solid rgba(148, 163, 184, 0.2);
  border-radius: 8px;
  padding: 0.45rem 0.5rem;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.eb-card-meta-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.35rem;
}

.eb-card-meta {
  font-size: 0.73rem;
  color: #cbd5e1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.eb-card-date {
  font-size: 0.68rem;
  color: #94a3b8;
  white-space: nowrap;
}

.eb-card-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

.eb-act-btn {
  flex: 1 1 auto;
  border: 1px solid rgba(148, 163, 184, 0.25);
  background: rgba(30, 41, 59, 0.9);
  color: #e2e8f0;
  border-radius: 6px;
  padding: 0.28rem 0.45rem;
  font-size: 0.72rem;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.25rem;
}

.eb-act-wa {
  background: rgba(22, 163, 74, 0.22);
  border-color: rgba(34, 197, 94, 0.45);
  color: #86efac;
}

.eb-act-warn {
  background: rgba(234, 88, 12, 0.25);
  border-color: rgba(251, 146, 60, 0.55);
  color: #fed7aa;
}

.eb-act-l1 {
  background: rgba(2, 132, 199, 0.25);
  border-color: rgba(56, 189, 248, 0.5);
  color: #bae6fd;
}

.eb-act-return {
  background: rgba(217, 119, 6, 0.22);
  border-color: rgba(251, 191, 36, 0.45);
  color: #fde68a;
}

@media (max-width: 768px) {
  .title__inter {
    flex-direction: column;
    gap: 1rem;
  }

  .card__container {
    grid-template-columns: 1fr;
    padding: 0.5rem;
  }
}

</style>