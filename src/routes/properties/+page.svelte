<script lang="ts">
  import { contactsStore, propertiesStore } from '$lib/stores/dataStore';
  import { CardProperty, Search } from '$components';
  import { isPausedProperty } from '$lib/functions/propertyMatching';
  import type { Property } from '$lib/types';
  import { goto } from '$app/navigation';

  let searchTerm = "";
  let selectedSource: 'all' | 'easybroker' | 'direct' | 'synergy' | 'external' | 'paused' = 'all';

  // Filtrado reactivo por origen, cuarentena y término de búsqueda
  $: filteredProperties = [...$propertiesStore]
    .sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0))
    .filter((prop) => {
      const propPaused = isPausedProperty(prop);

      // 1. Filtro por origen / pausa
      if (selectedSource === 'paused') {
        if (!propPaused) return false;
      } else {
        // Excluir propiedades en pausa de pestañas activas salvo búsqueda directa por texto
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

      // 2. Filtro por término de búsqueda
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

  // Contadores reactivos (activas vs en pausa)
  $: activeProps = $propertiesStore.filter((p) => !isPausedProperty(p));
  $: pausedCount = $propertiesStore.filter((p) => isPausedProperty(p)).length;
  $: totalCount = activeProps.length;
  $: ebCount = activeProps.filter(p => p.source === 'easybroker' || p.public_id?.startsWith('EB-')).length;
  $: directCount = activeProps.filter(p => p.source === 'direct').length;
  $: synergyCount = activeProps.filter(p => p.source === 'synergy').length;
  $: externalCount = activeProps.filter(p => p.source === 'external').length;

  function seleProperty(prop: Property) {
    const idToUse = prop.public_id || prop.id || prop.clavePropiedad || prop.claveEB || prop.claveMH;
    if (idToUse) {
      goto("/property/" + encodeURIComponent(idToUse));
    }
  }
</script>
 
  <!-- Renderización -->
  <div class="mainContainer">
      
    <div class="title__head">
      <div class="title-action-row">
        <h1 class="title">Propiedades</h1>
        <div class="header-actions-group">
          <a href="/subir-propiedad" class="btn-subir-propiedad">
            <span class="plus-icon">+</span> Subir Propiedad
          </a>
        </div>
      </div>
      
      <!-- Selector de Origen / Fuente -->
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
        <button
          class="source-tab paused-tab"
          class:active={selectedSource === 'paused'}
          on:click={() => (selectedSource = 'paused')}
        >
          ⏸ En pausa <span class="tab-badge">{pausedCount}</span>
        </button>
      </div>

      <div class="title__inter">
        <Search bind:searchTerm on:input={() => {}} on:keydown={() => {}}/>
      </div>
    </div>

    <div class="card__container">
      {#each filteredProperties as prop}
        <div class="card__prop"
          on:click={() => seleProperty(prop)} 
          on:keydown={() => seleProperty(prop)}
          role="button"
          tabindex="0"
        >
          <CardProperty property={prop} />
        </div>
      {:else}
        <div class="empty-state">
          <p>No se encontraron propiedades con los criterios seleccionados.</p>
        </div>
      {/each}  
    </div>
    
  </div>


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