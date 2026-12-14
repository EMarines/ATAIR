<script lang="ts">
  import { contactsStore, propertiesStore, systStatus, contact } from '$lib/stores/dataStore';
  import { Search, CardContact, Button, AddContact } from '$components';
  import type { Contact } from '$lib/types';
  import { goto } from '$app/navigation';
  import { onMount } from 'svelte';
  // import { get } from 'svelte/store';
  // import { firebase } from '$lib/stores/firebaseStores';

  let searchTerm = "";
  let roleFilter: 'all' | 'leads' | 'owners' | 'agents' | 'investors' | 'other' = 'all';
  let typeFilter: string = 'all';
  $systStatus = "";
  let selectedContact: Contact | null = null;
  let isLoading = false;

  import { typeContacts } from '$lib/parameters';
  import { getContactBadgeInfo, isInvestorContactType, isOtherContactType } from '$lib/functions';

  function matchesContactTypeFilter(c: Contact, selectedType: string): boolean {
    if (!selectedType || selectedType === 'all') return true;
    const badge = getContactBadgeInfo(c);
    const t = String(c.typeContact || c.contactType || '').trim().toLowerCase();

    if (selectedType === 'Inversionista') {
      return Boolean(badge.isInvestor || isInvestorContactType(t));
    }
    if (selectedType === 'Otro') {
      return Boolean(badge.isOther || isOtherContactType(t) || badge.text === 'NA');
    }
    if (selectedType === 'Constructor') {
      return t.includes('constructor');
    }
    if (selectedType === 'Agente Inmobiliario') {
      return badge.isAgent && !t.includes('constructor');
    }
    if (selectedType === 'Vendedor') {
      return !badge.isAgent && (t.includes('vendedor') || t.includes('propietario'));
    }
    if (selectedType === 'Arrendador') {
      return !badge.isAgent && t.includes('arrendador');
    }
    if (selectedType === 'Arrendatario') {
      return !badge.isAgent && !badge.isOwner && !badge.isOther && !badge.isInvestor &&
        (t.includes('arrendatario') || t.includes('inquilino') || t === 'renta');
    }
    if (selectedType === 'Comprador') {
      return !badge.isAgent && !badge.isOwner && !badge.isOther && !badge.isInvestor &&
        (t === 'comprador' || t === 'cliente' || t === 'venta');
    }
    return t === selectedType.toLowerCase();
  }


  // Función para generar un UUID
  function generateUUID() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
      const r = Math.random() * 16 | 0;
      const v = c === 'x' ? r : (r & 0x3 | 0x8);
      return v.toString(16);
    });
  }

  // Ordenar contactos por fecha y alfabéticamente
  $: sortedContacts = $contactsStore ? [...$contactsStore]
    .filter(c => c && c.id && c.id.trim() !== '') // Filtrar contactos sin ID válido
    .sort((a, b) => {
      // Primero intentamos ordenar por fecha
      const dateA = a.createdAt ? new Date(a.createdAt) : new Date(0);
      const dateB = b.createdAt ? new Date(b.createdAt) : new Date(0);
      
      // Si las fechas son diferentes, ordenar por fecha (más reciente primero)
      if (dateA.getTime() !== dateB.getTime()) {
        return dateB.getTime() - dateA.getTime();
      }
      
      // Si las fechas son iguales, ordenar alfabéticamente
      const nameA = `${a.name || ''} ${a.lastname || ''}`.toLowerCase();
      const nameB = `${b.name || ''} ${b.lastname || ''}`.toLowerCase();
      return nameA.localeCompare(nameB);
    }) : [];

  // Reactive statement para filtrar por categoría, tipo y término de búsqueda
  $: contacts = sortedContacts.filter((c: Contact) => {
    if (!c) return false;
    const badge = getContactBadgeInfo(c);

    if (typeFilter !== 'all') {
      if (!matchesContactTypeFilter(c, typeFilter)) return false;
    } else {
      if (roleFilter === 'agents' && !badge.isAgent) return false;
      if (roleFilter === 'owners' && !badge.isOwner) return false;
      if (roleFilter === 'investors' && !badge.isInvestor && !isInvestorContactType(c.typeContact || c.contactType)) return false;
      if (roleFilter === 'other' && !badge.isOther && badge.text !== 'NA') return false;
      if (roleFilter === 'leads' && (badge.isAgent || badge.isOwner || badge.isOther || badge.isInvestor || badge.text === 'NA' || badge.text === 'INV')) return false;
    }

    if (!searchTerm.trim()) return true;

    const searchableText = [
      c.name || '',
      c.lastname || '',
      c.operationalRole || '',
      c.company || '',
      c.inmobiliaria || '',
      c.typeContact || '',
      c.telephon || ''
    ].join(' ')
     .normalize("NFD")
     .replace(/[\u0300-\u036f]/g, "")
     .toLowerCase();

    const normTerm = searchTerm
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .trim();

    return searchableText.includes(normTerm);
  });

  $: otherCount = sortedContacts.filter((c) => {
    const b = getContactBadgeInfo(c);
    return Boolean(b.isOther || b.text === 'NA');
  }).length;

  $: investorCount = sortedContacts.filter((c) => {
    const b = getContactBadgeInfo(c);
    return Boolean(b.isInvestor || isInvestorContactType(c.typeContact || c.contactType));
  }).length;

  function selectRoleFilter(next: typeof roleFilter) {
    roleFilter = next;
    typeFilter = 'all';
  }

  function handleTypeFilterChange(e: Event) {
    typeFilter = (e.currentTarget as HTMLSelectElement).value;
    if (typeFilter !== 'all') {
      roleFilter = 'all';
    }
  }

    //  Seleccionar y navegar al contacto
    function seleContact(cont: Contact) {
      // Verificación exhaustiva del contacto
      if (!cont) {
        console.error('Error: Contacto inválido');
        return;
      }

      // Verificar que el contacto tenga un ID válido
    if (!cont.id || typeof cont.id !== 'string' || cont.id.trim() === '') {
      console.error('Error: ID de contacto faltante o inválido', cont);
      
      // Si el contacto tiene un nombre, podemos intentar encontrarlo por nombre en el store
      if (cont.name) {
        console.log('Intentando recuperar el contacto por nombre:', cont.name);
        
        // Buscar el contacto en el store por nombre y otros datos
        const matchingContact = $contactsStore.find(c => 
          c.id && c.id.trim() !== '' && 
          c.name === cont.name && 
          c.telephon === cont.telephon
        );
        
        if (matchingContact && matchingContact.id) {
          console.log('Contacto recuperado con ID:', matchingContact.id);
          goto(`/contact/${matchingContact.id}`);
          return;
        }
      }
        
        // Si no se pudo recuperar, mostrar mensaje y no navegar
        alert('No se puede acceder a este contacto porque tiene un ID inválido. Por favor, cree un nuevo contacto.');
        return;
      }

      // Si llegamos aquí, el ID es válido
      const contactId = cont.id.trim();
      goto(`/contact/${contactId}`);
    }

    // Búsqueda de contactos
    function searCont() {
      if (!$contactsStore) return [];
      
      // Verificación específica para el contacto problemático
      if (searchTerm.toLowerCase().includes('aabbcx') || searchTerm.toLowerCase().includes('zzzzz')) {
        const specificContacts = sortedContacts.filter((contact: Contact) => 
          contact.name?.toLowerCase() === 'aabbcx' || 
          contact.lastname?.toLowerCase() === 'zzzzz'
        );
        
        if (specificContacts.length > 0) {
          console.log('Encontrados contactos específicos en búsqueda:', specificContacts);
          return specificContacts;
        }
      }
      
      return contacts = sortedContacts.filter((contact: Contact) => {
        if (!contact) return false;
        
        const searchableText = [
          contact.name || '',
          contact.lastname || ''
        ].join(' ')
         .normalize("NFD")
         .replace(/[\u0300-\u036f]/g, "")
         .toLowerCase();
        
        return searchableText.includes(searchTerm.toLowerCase());
      });  
    }

    // Añadir contacto - maneja el estado del formulario
    function addContact() {
      selectedContact = null;
      contact.reset();
      $systStatus = "addContact";
    }

    // Cuando se monta el componente, no hacer nada
    onMount(() => {
    });

</script>

<div class="container">

  <!-- <div class="navbar"> -->
    <div class="mainContainer">
      {#if $systStatus === ""}
        <div class="title__container">
          <h1 class="title">Contactos</h1>

        </div>
        
        <div class="headContainer">
          <Button 
            element="button"
            variant="solid"
            on:click={addContact}
          >
            Alta de Contacto
          </Button>
          <Search bind:searchTerm on:input={searCont} on:keydown={()=>{}}/>
        </div>

        <div class="role-filter-bar">
          <button type="button" class="role-chip" class:active={roleFilter === 'all' && typeFilter === 'all'} on:click={() => selectRoleFilter('all')}>
            Todos ({sortedContacts.length})
          </button>
          <button type="button" class="role-chip" class:active={roleFilter === 'leads' && typeFilter === 'all'} on:click={() => selectRoleFilter('leads')}>
            Leads / Clientes
          </button>
          <button type="button" class="role-chip" class:active={roleFilter === 'owners' && typeFilter === 'all'} on:click={() => selectRoleFilter('owners')}>
            Propietarios
          </button>
          <button type="button" class="role-chip" class:active={roleFilter === 'agents' && typeFilter === 'all'} on:click={() => selectRoleFilter('agents')}>
            Agentes / Sinergia
          </button>
          <button type="button" class="role-chip role-chip--investor" class:active={roleFilter === 'investors' && typeFilter === 'all'} on:click={() => selectRoleFilter('investors')}>
            💼 Inversionistas ({investorCount})
          </button>
          <button type="button" class="role-chip role-chip--other" class:active={roleFilter === 'other' && typeFilter === 'all'} on:click={() => selectRoleFilter('other')}>
            🗂️ Otros ({otherCount})
          </button>
          <select
            class="type-filter-select"
            aria-label="Filtrar por tipo de contacto"
            value={typeFilter}
            on:change={handleTypeFilterChange}
          >
            <option value="all">Tipo: Todos</option>
            {#each typeContacts as t}
              <option value={t}>Tipo: {t}</option>
            {/each}
          </select>
        </div>
      
        <div class="cards__container">
          {#each contacts as cont}
            {@const badge = getContactBadgeInfo(cont)}
            <div 
              class="card__container" 
              role="button"
              tabindex="0"
              on:click={() => seleContact(cont)}
              on:keydown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  seleContact(cont);
                }
              }}
            >
              <!-- Distintivo en la esquina superior derecha: CUADRADO para Agentes (S1/S2/S3/MH) y Propietarios (OW), CÍRCULO para Clientes (E1-E5 / A1-A2) -->
              <div
                class="stage-indicator"
                title={badge.tooltip}
                style="
                  position: absolute;
                  top: 5px;
                  right: 5px;
                  width: 32px;
                  height: 32px;
                  border-radius: {badge.shape === 'square' ? '6px' : '50%'};
                  background-color: {badge.color};
                  display: flex;
                  align-items: center;
                  justify-content: center;
                  color: white;
                  font-weight: 700;
                  font-family: 'Segoe UI', Arial, sans-serif;
                  font-size: {badge.text.length >= 3 ? '0.66rem' : '0.82rem'};
                  letter-spacing: {badge.text.length >= 3 ? '0px' : '0.5px'};
                  z-index: 9999;
                  box-shadow: 0 3px 6px rgba(0,0,0,0.35);
                  border: 2px solid white;
                "
              >
                {badge.text}
              </div>


              <CardContact {cont} />
            </div>
          {/each}
        </div>
      {:else if $systStatus === "addContact" || $systStatus === "editContact"}
        <AddContact 
          existingContact={selectedContact}
          on:cancel={() => {
            $systStatus = "";
            selectedContact = null;
          }} 
          on:success={() => {
            $systStatus = "";
            selectedContact = null;
          }}
        />
      {/if}
    </div>
  <!-- </div> -->
  <footer class="footer">
  </footer>
</div> 

<style>
  .container {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-start;
    padding: 20px;
    box-sizing: border-box;
  }

  .mainContainer {
    width: 100%;
    max-width: 1200px;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  .title__container {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
  }

  /* .sync-container {
    max-width: 400px;
  } */

  .title {
    font-size: 2rem;
    font-weight: 600;
    margin: 0;
  }

  .headContainer {
    display: flex;
    flex-direction: row;
    width: 100%;
    height: 10%;
    justify-content: space-between;
    align-items: center;
    padding: 1rem 5rem;
    margin: 0;
    gap: 10px;
  }

  .cards__container {
    display: flex;
    flex-direction: row;
    flex-wrap: wrap;
    width: 100%;
    height: 80%;
    justify-content: flex-start;
    align-items: flex-start;
    padding: 1rem;
    margin: 0;
    gap: 1rem;
    overflow-y: auto;
  }

  .card__container {
    display: flex;
    flex-direction: column;
    width: calc(33.33% - 1rem);
    min-width: 300px;
    height: 200px;
    padding: 0;
    margin: 0;
    cursor: pointer;
    transition: transform 0.2s ease;
    position: relative; /* Añadido para posicionar el indicador de etapa */
  }

  .card__container:hover {
    transform: translateY(-5px);
  }

  .footer {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 10%;
    justify-content: center;
    align-items: center;
    padding: 0;
    margin: 0;
  }

  @media (max-width: 1200px) {
    .card__container {
      width: calc(50% - 1rem);
    }
  }

  @media (max-width: 768px) {
    .card__container {
      width: 100%;
    }

    .headContainer {
      flex-direction: column;
      height: auto;
      gap: 1rem;
    }
  }

  .role-filter-bar {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0.45rem;
    margin: 0.25rem 0 0.75rem;
    padding: 0 1rem;
  }

  .role-chip {
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(148, 163, 184, 0.25);
    color: #cbd5e1;
    border-radius: 999px;
    padding: 0.32rem 0.8rem;
    font-size: 0.8rem;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .role-chip:hover {
    background: rgba(255, 255, 255, 0.14);
    color: #ffffff;
  }

  .role-chip.active {
    background: #6b21a8;
    border-color: #9333ea;
    color: #ffffff;
    font-weight: 600;
  }

  .role-chip--other.active {
    background: #475569;
    border-color: #94a3b8;
  }

  .role-chip--investor.active {
    background: #6d28d9;
    border-color: #a78bfa;
  }

  .type-filter-select {
    background: rgba(15, 23, 42, 0.75);
    border: 1px solid rgba(148, 163, 184, 0.35);
    color: #e2e8f0;
    border-radius: 999px;
    padding: 0.32rem 0.85rem;
    font-size: 0.8rem;
    font-weight: 500;
    cursor: pointer;
    outline: none;
  }

  .type-filter-select:focus {
    border-color: #a78bfa;
  }
</style>