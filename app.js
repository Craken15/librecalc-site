(() => {
  'use strict';

  const USB = {
    vendorId: 0x0483,
    productId: 0xa291,
    magic: [0x4c, 0x43, 0x46, 0x54], // "LCFT"
    packetSize: 64,
    maxImage: 30 * 64 * 1024, // ~1,87 Mio linked image
    chunkSize: 32 * 1024,
    maxName: 48,
    connectTimeout: 5000,
    transferTimeout: 30000,
    replyTimeout: 30000,
  };

  const RESPONSES = {
    0: 'Fichier reçu par la calculatrice.',
    1: 'La calculatrice a refusé la demande.',
    2: 'Nom de fichier invalide.',
    3: 'Le stockage de la calculatrice est plein.',
    4: 'Fichier trop grand : environ 1,87 Mio maximum une fois lié.',
    5: 'Fichier .nwa invalide ou incompatible : il faut un objet ELF ARM/Thumb EADK (API level 0).',
    6: 'La calculatrice n’a plus de place pour une nouvelle appli.',
    7: 'Appli introuvable sur la calculatrice.',
    8: 'Ferme l’appli sur la calculatrice avant de la supprimer.',
  };

  const els = {
    status: document.getElementById('usb-status'),
    statusText: document.getElementById('usb-status-text'),
    connect: document.getElementById('usb-connect'),
    disconnect: document.getElementById('usb-disconnect'),
    drop: document.getElementById('nwa-drop'),
    input: document.getElementById('nwa-file'),
    fileLabel: document.getElementById('nwa-file-label'),
    fileHint: document.getElementById('nwa-file-hint'),
    queue: document.getElementById('nwa-queue'),
    queueList: document.getElementById('nwa-queue-list'),
    queueClear: document.getElementById('nwa-queue-clear'),
    send: document.getElementById('usb-send'),
    progress: document.getElementById('usb-progress'),
    progressBar: document.getElementById('usb-progress-bar'),
    message: document.getElementById('usb-message'),
    appsSummary: document.getElementById('apps-summary'),
    blockMap: document.getElementById('block-map'),
    appsList: document.getElementById('apps-list'),
    appsRefresh: document.getElementById('apps-refresh'),
  };

  if (!els.status || !els.connect) {
    return;
  }

  const supported = typeof navigator !== 'undefined' && 'usb' in navigator;

  const state = {
    device: null,
    interfaceNumber: null,
    outEndpoint: null,
    inEndpoint: null,
    connecting: false,
    busy: false,
    queue: [],
    nextId: 1,
    apps: [],
    totalBlocks: 0,
    blockSize: 64 * 1024,
    occupied: 0n,
    appsLoaded: false,
  };

  class ProtocolError extends Error {}
  class CalculatorError extends Error {}

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} o`;
    const kib = bytes / 1024;
    const rounded = kib >= 100 ? Math.round(kib).toString() : kib.toFixed(1).replace('.', ',');
    return `${rounded} Ko`;
  }

  function plural(count, singular, pluralWord = `${singular}s`) {
    return count > 1 ? pluralWord : singular;
  }

  function popcount(value) {
    let count = 0;
    let bits = value;
    while (bits) {
      bits &= bits - 1n;
      count += 1;
    }
    return count;
  }

  function setMessage(text, kind = 'info') {
    els.message.textContent = text;
    els.message.className = `usb-message${text ? ` is-${kind}` : ''}`;
  }

  function setProgress(fraction) {
    const percent = Math.max(0, Math.min(100, Math.round(fraction * 100)));
    els.progressBar.style.width = `${percent}%`;
    els.progress.setAttribute('aria-valuenow', String(percent));
  }

  function readyItems() {
    return state.queue.filter((item) => item.status === 'ready' && item.rawData && item.plan);
  }

  function refreshControls() {
    const connected = Boolean(state.device);
    const ready = readyItems().length;
    const analyzing = state.queue.some((item) => item.status === 'analyzing');
    els.input.disabled = state.busy;
    els.send.disabled = !connected || state.busy || analyzing || ready === 0;
    els.send.textContent =
      ready > 0 ? `Envoyer ${ready} ${plural(ready, 'appli', 'applis')}` : 'Envoyer vers la calculatrice';
    els.connect.disabled = !supported || state.connecting || state.busy;
    els.disconnect.disabled = state.busy;
    if (els.queueClear) els.queueClear.disabled = state.busy || state.queue.length === 0;
    if (els.appsRefresh) els.appsRefresh.disabled = !connected || state.busy;
  }

  function validateFile(file) {
    if (!file) return 'Choisis un fichier .nwa.';
    if (!file.name.toLowerCase().endsWith('.nwa')) {
      return 'Le fichier doit avoir l’extension .nwa.';
    }
    if (file.size === 0) {
      return 'Le fichier est vide.';
    }
    if (file.name.length > USB.maxName) {
      return `Nom trop long : ${USB.maxName} caractères maximum.`;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file.name)) {
      return 'Nom invalide : lettres, chiffres, points, tirets et _ uniquement.';
    }
    return null;
  }

  function appName(origin) {
    return origin.replace(/\.nwa$/i, '');
  }

  function removeQueueItem(id) {
    if (state.busy) return;
    state.queue = state.queue.filter((item) => item.id !== id);
    renderQueue();
    refreshControls();
  }

  function addFiles(fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;
    const linker = globalThis.KVNXLinker;
    for (const file of files) {
      // Adding the same file name again replaces its queued copy.
      state.queue = state.queue.filter((item) => item.name !== file.name);
      const item = {
        id: state.nextId++,
        file,
        name: file.name,
        status: 'analyzing',
        rawData: null,
        plan: null,
        error: null,
      };
      state.queue.push(item);
      const problem = validateFile(file);
      if (problem) {
        item.status = 'error';
        item.error = problem;
        continue;
      }
      if (!linker) {
        item.status = 'error';
        item.error = 'Le linker .nwa n’a pas pu être chargé. Recharge la page.';
        continue;
      }
      (async () => {
        try {
          const data = new Uint8Array(await file.arrayBuffer());
          if (!state.queue.includes(item)) return;
          const plan = linker.analyze(data, file.name);
          if (!state.queue.includes(item)) return;
          item.rawData = data;
          item.plan = plan;
          item.status = 'ready';
        } catch (error) {
          if (!state.queue.includes(item)) return;
          item.status = 'error';
          item.error =
            error && error.message ? error.message : 'Fichier .nwa illisible ou incompatible.';
        }
        renderQueue();
        refreshControls();
      })();
    }
    renderQueue();
    refreshControls();
  }

  function renderQueue() {
    if (!els.queue || !els.queueList) return;
    const count = state.queue.length;
    els.queue.hidden = count === 0;
    if (els.fileLabel) {
      els.fileLabel.textContent =
        count > 0
          ? `${count} ${plural(count, 'fichier')} dans la file`
          : 'Ajouter des fichiers .nwa';
    }
    if (els.fileHint) {
      els.fileHint.textContent =
        count > 0
          ? 'Tu peux en ajouter d’autres ou lancer l’envoi'
          : 'ou dépose-les ici · plusieurs fichiers acceptés · ~1,87 Mio max chacun';
    }
    if (els.queueList) {
      els.queueList.replaceChildren();
      for (const item of state.queue) {
        const li = document.createElement('li');
        li.className = 'queue-item';
        const info = document.createElement('div');
        info.className = 'queue-item-info';
        const title = document.createElement('span');
        title.className = 'queue-item-name';
        title.textContent = item.name;
        const detail = document.createElement('span');
        detail.className = 'queue-item-detail';
        if (item.status === 'analyzing') {
          detail.textContent = 'Analyse du fichier…';
        } else if (item.status === 'error') {
          detail.textContent = item.error || 'Fichier invalide.';
          detail.classList.add('is-error');
        } else if (item.status === 'sending') {
          detail.textContent = `Envoi en cours… ${formatBytes(item.file.size)} → ${formatBytes(item.plan.size)} liés`;
        } else {
          detail.textContent = `${formatBytes(item.file.size)} → ${formatBytes(item.plan.size)} liés · ${item.plan.blocks} ${plural(item.plan.blocks, 'bloc')}`;
        }
        info.append(title, detail);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'queue-remove';
        remove.textContent = 'Retirer';
        remove.disabled = state.busy;
        remove.setAttribute('aria-label', `Retirer ${item.name}`);
        remove.addEventListener('click', () => removeQueueItem(item.id));
        li.append(info, remove);
        els.queueList.append(li);
      }
    }
  }

  function renderApps() {
    if (!els.appsSummary || !els.appsList || !els.blockMap) return;
    if (!state.device) {
      els.appsSummary.textContent = 'Connecte la calculatrice pour voir les applis installées.';
      els.blockMap.hidden = true;
      els.blockMap.replaceChildren();
      els.appsList.replaceChildren();
      return;
    }
    if (!state.appsLoaded) {
      els.appsSummary.textContent = 'Liste des applis indisponible.';
      els.blockMap.hidden = true;
      els.blockMap.replaceChildren();
      els.appsList.replaceChildren();
      return;
    }
    const used = popcount(state.occupied);
    const free = Math.max(0, state.totalBlocks - used);
    const totalSize = state.totalBlocks * state.blockSize;
    const freeSize = free * state.blockSize;
    els.appsSummary.textContent =
      state.apps.length === 0
        ? `Aucune appli .nwa installée · ${free} sur ${state.totalBlocks} blocs libres (${formatBytes(freeSize)} sur ${formatBytes(totalSize)}).`
        : `${state.apps.length} ${plural(state.apps.length, 'appli', 'applis')} · ${used} sur ${state.totalBlocks} blocs utilisés · ${formatBytes(freeSize)} libres.`;

    els.blockMap.hidden = false;
    els.blockMap.replaceChildren();
    for (let index = 0; index < state.totalBlocks; index += 1) {
      const block = document.createElement('span');
      const isUsed = ((state.occupied >> BigInt(index)) & 1n) === 1n;
      block.className = `block${isUsed ? ' is-used' : ''}`;
      block.title = `Bloc ${index + 1} : ${isUsed ? 'occupé' : 'libre'}`;
      els.blockMap.append(block);
    }

    els.appsList.replaceChildren();
    if (state.apps.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'apps-empty';
      empty.textContent = 'Aucune appli .nwa installée sur la calculatrice.';
      els.appsList.append(empty);
      return;
    }
    for (const app of state.apps) {
      const li = document.createElement('li');
      li.className = 'app-item';
      const info = document.createElement('div');
      info.className = 'app-item-info';
      const title = document.createElement('span');
      title.className = 'app-item-name';
      title.textContent = appName(app.name);
      const detail = document.createElement('span');
      detail.className = 'app-item-detail';
      detail.textContent = `${app.name} · ${formatBytes(app.size)} liés · ${app.blocks} ${plural(app.blocks, 'bloc')}`;
      info.append(title, detail);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn btn-small btn-danger';
      remove.textContent = 'Supprimer';
      remove.disabled = state.busy;
      remove.addEventListener('click', () => deleteApp(app));
      li.append(info, remove);
      els.appsList.append(li);
    }
  }

  function setConnectedUi(connected) {
    els.status.dataset.state = connected ? 'connected' : 'idle';
    els.statusText.textContent = connected ? 'calculatrice connectée' : 'calculatrice non connectée';
    els.connect.hidden = connected;
    els.disconnect.hidden = !connected;
    if (!connected) {
      state.apps = [];
      state.occupied = 0n;
      state.totalBlocks = 0;
      state.appsLoaded = false;
      renderApps();
    }
    renderQueue();
    refreshControls();
  }

  function withTimeout(promise, milliseconds, message) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  async function closeQuietly(device, interfaceNumber) {
    if (!device) return;
    if (interfaceNumber !== null && interfaceNumber !== undefined) {
      try {
        await device.releaseInterface(interfaceNumber);
      } catch (_) {
        // The interface may already be released or the device unplugged.
      }
    }
    try {
      await device.close();
    } catch (_) {
      // Closing an unplugged device can fail; nothing else to do.
    }
  }

  async function connectDevice(device) {
    let opened = false;
    let claimed = null;
    try {
      await device.open();
      opened = true;
      if (!device.configuration) {
        await device.selectConfiguration(1);
      }
      const configuration = device.configuration;
      if (!configuration) {
        throw new Error('Configuration USB indisponible.');
      }

      let found = null;
      for (const usbInterface of configuration.interfaces) {
        for (const alternate of usbInterface.alternates) {
          if (alternate.interfaceClass !== 0xff) continue;
          const out = alternate.endpoints.find((ep) => ep.direction === 'out' && ep.type === 'bulk');
          const input = alternate.endpoints.find((ep) => ep.direction === 'in' && ep.type === 'bulk');
          if (out && input) {
            found = {
              interfaceNumber: usbInterface.interfaceNumber,
              alternateSetting: alternate.alternateSetting,
              outEndpoint: out.endpointNumber,
              inEndpoint: input.endpointNumber,
            };
            break;
          }
        }
        if (found) break;
      }

      if (!found) {
        throw new Error(
          'La calculatrice n’est pas prête : démarre K.vnx (pas le bootloader), puis rebranche-la.'
        );
      }

      await device.claimInterface(found.interfaceNumber);
      claimed = found.interfaceNumber;
      if (found.alternateSetting !== 0) {
        await device.selectAlternateInterface(found.interfaceNumber, found.alternateSetting);
      }

      state.device = device;
      state.interfaceNumber = found.interfaceNumber;
      state.outEndpoint = found.outEndpoint;
      state.inEndpoint = found.inEndpoint;
      setConnectedUi(true);
      return true;
    } catch (error) {
      await closeQuietly(device, claimed);
      if (opened && error && error.name === 'NetworkError') {
        throw new Error('La calculatrice a été débranchée.');
      }
      throw error;
    }
  }

  async function disconnectCurrent(showMessage = true) {
    const device = state.device;
    const interfaceNumber = state.interfaceNumber;
    state.device = null;
    state.interfaceNumber = null;
    state.outEndpoint = null;
    state.inEndpoint = null;
    await closeQuietly(device, interfaceNumber);
    setConnectedUi(false);
    if (showMessage) {
      setMessage('Calculatrice déconnectée.', 'info');
    }
  }

  async function readReply(timeout = USB.replyTimeout) {
    let data = new Uint8Array(0);
    for (let reads = 0; reads < 64; reads += 1) {
      const result = await withTimeout(
        state.device.transferIn(state.inEndpoint, USB.packetSize),
        timeout,
        'La calculatrice ne répond pas. Garde l’écran USB ouvert, puis reconnecte-la.'
      );
      if (result.status !== 'ok') {
        throw new Error('Lecture USB impossible.');
      }
      if (result.data && result.data.byteLength > 0) {
        const chunk = new Uint8Array(
          result.data.buffer,
          result.data.byteOffset,
          result.data.byteLength
        );
        const merged = new Uint8Array(data.length + chunk.length);
        merged.set(data);
        merged.set(chunk, data.length);
        data = merged;
      }
      if (data.length >= 9) {
        for (let index = 0; index < 4; index += 1) {
          if (data[index] !== USB.magic[index]) {
            throw new Error('Réponse USB invalide.');
          }
        }
        const length = (data[5] | (data[6] << 8) | (data[7] << 16) | (data[8] << 24)) >>> 0;
        if (data.length >= 9 + length) {
          return data;
        }
      }
    }
    throw new Error('Réponse USB incomplète.');
  }

  async function sendChunk(chunk, label = 'transfert') {
    const result = await withTimeout(
      state.device.transferOut(state.outEndpoint, chunk),
      USB.transferTimeout,
      `La calculatrice ne répond pas pendant le ${label}. Garde l’écran USB ouvert, puis reconnecte-la.`
    );
    if (result.status !== 'ok' || result.bytesWritten !== chunk.length) {
      throw new ProtocolError('Le transfert USB a échoué.');
    }
  }

  function responseError(status) {
    return RESPONSES[status] || `Erreur de la calculatrice (code ${status}).`;
  }

  function buildRequest(command, nameBytes, dataLength) {
    const header = new Uint8Array(10 + nameBytes.length);
    header.set(USB.magic, 0);
    header[4] = command;
    header[5] = nameBytes.length;
    new DataView(header.buffer).setUint32(6, dataLength, true);
    header.set(nameBytes, 10);
    return header;
  }

  async function sendRequest(command, nameBytes, dataLength) {
    const request = buildRequest(command, nameBytes, dataLength);
    for (let offset = 0; offset < request.length; offset += USB.packetSize) {
      await sendChunk(
        request.subarray(offset, Math.min(offset + USB.packetSize, request.length)),
        'transfert'
      );
    }
  }

  function parseAppsReply(reply) {
    const status = reply[4];
    if (status !== 0) {
      throw new CalculatorError(responseError(status));
    }
    const view = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
    const payloadLength = view.getUint32(5, true);
    if (payloadLength < 20 || reply.length < 9 + payloadLength) {
      throw new ProtocolError('Liste des applis invalide.');
    }
    const base = 9;
    const totalBlocks = view.getUint32(base, true);
    const blockSize = view.getUint32(base + 4, true);
    const low = BigInt(view.getUint32(base + 8, true));
    const high = BigInt(view.getUint32(base + 12, true));
    const count = view.getUint32(base + 16, true);
    let offset = base + 20;
    const end = base + payloadLength;
    const decoder = new TextDecoder();
    const apps = [];
    for (let index = 0; index < count; index += 1) {
      if (offset + 16 > end) throw new ProtocolError('Liste des applis invalide.');
      const address = view.getUint32(offset, true);
      const size = view.getUint32(offset + 4, true);
      const blocks = view.getUint32(offset + 8, true);
      const nameLength = view.getUint32(offset + 12, true);
      offset += 16;
      if (offset + nameLength > end) throw new ProtocolError('Liste des applis invalide.');
      const name = decoder.decode(
        new Uint8Array(reply.buffer, reply.byteOffset + offset, nameLength)
      );
      offset += nameLength;
      apps.push({ address, size, blocks, name });
    }
    state.totalBlocks = totalBlocks;
    state.blockSize = blockSize;
    state.occupied = (high << 32n) | low;
    state.apps = apps;
    state.appsLoaded = true;
  }

  async function fetchApps() {
    await sendRequest(0x41, new Uint8Array(0), 0); // 'A'
    const reply = await readReply();
    parseAppsReply(reply);
    renderApps();
  }

  async function loadApps(showError = true) {
    if (!state.device || state.busy) return false;
    state.busy = true;
    refreshControls();
    try {
      await fetchApps();
      return true;
    } catch (error) {
      state.appsLoaded = false;
      state.apps = [];
      state.occupied = 0n;
      renderApps();
      if (showError) {
        const text =
          error instanceof CalculatorError || error instanceof ProtocolError
            ? error.message
            : 'Impossible de lire les applis installées.';
        setMessage(text, 'error');
      }
      return false;
    } finally {
      state.busy = false;
      renderApps();
      refreshControls();
    }
  }

  async function afterConnect() {
    if (!state.device) return;
    state.busy = true;
    refreshControls();
    try {
      await fetchApps();
      setMessage(
        'Calculatrice prête. Ajoute des fichiers .nwa ou gère les applis installées.',
        'success'
      );
    } catch (error) {
      state.appsLoaded = false;
      state.apps = [];
      state.occupied = 0n;
      renderApps();
      setMessage(
        'Calculatrice connectée, mais liste des applis indisponible : mets à jour le firmware K.vnx.',
        'error'
      );
    } finally {
      state.busy = false;
      renderApps();
      refreshControls();
    }
  }

  async function connectFromUser() {
    if (!supported) {
      setMessage(
        'WebUSB n’est pas disponible dans ce navigateur. Utilise Chrome ou Edge sur ordinateur.',
        'error'
      );
      return;
    }
    if (state.connecting || state.busy) return;
    state.connecting = true;
    refreshControls();
    try {
      const device = await navigator.usb.requestDevice({
        filters: [{ vendorId: USB.vendorId, productId: USB.productId }],
      });
      await connectDevice(device);
      await afterConnect();
    } catch (error) {
      if (error && error.name === 'NotFoundError') {
        setMessage('Aucune calculatrice sélectionnée.', 'info');
      } else if (error && error.name === 'SecurityError') {
        setMessage(
          'Le navigateur a bloqué l’accès USB. Vérifie que tu es bien sur la page du site et que la calculatrice est branchée.',
          'error'
        );
      } else {
        setMessage(error && error.message ? error.message : 'Connexion impossible.', 'error');
      }
      if (!state.device) setConnectedUi(false);
    } finally {
      state.connecting = false;
      refreshControls();
    }
  }

  async function deleteApp(app) {
    if (!state.device || state.busy) return;
    if (
      !window.confirm(
        `Supprimer l’appli « ${appName(app.name)} » ?\n\nL’appli et ses blocs seront effacés de la calculatrice.`
      )
    ) {
      return;
    }
    state.busy = true;
    refreshControls();
    renderApps();
    try {
      const nameBytes = new TextEncoder().encode(app.name);
      await sendRequest(0x58, nameBytes, 0); // 'X'
      const reply = await readReply();
      if (reply[4] !== 0) {
        throw new CalculatorError(responseError(reply[4]));
      }
      await fetchApps();
      setMessage(`Appli supprimée : ${appName(app.name)}.`, 'success');
    } catch (error) {
      setMessage(error && error.message ? error.message : 'Suppression impossible.', 'error');
      if (!(error instanceof CalculatorError)) {
        await disconnectCurrent(false);
      }
    } finally {
      state.busy = false;
      renderApps();
      refreshControls();
    }
  }

  async function sendItem(item, onProgress) {
    const linker = globalThis.KVNXLinker;
    if (!linker) {
      throw new ProtocolError('Le linker .nwa a disparu. Recharge la page.');
    }
    const nameBytes = new TextEncoder().encode(item.name);
    const plan = item.plan;
    await sendRequest(0x4e, nameBytes, plan.size); // 'N'
    const beginReply = await readReply();
    if (beginReply[4] !== 0) {
      throw new CalculatorError(responseError(beginReply[4]));
    }
    const payloadLength =
      (beginReply[5] | (beginReply[6] << 8) | (beginReply[7] << 16) | (beginReply[8] << 24)) >>> 0;
    if (payloadLength < 4 || beginReply.length < 13) {
      throw new ProtocolError('Réponse USB invalide pour le slot flash.');
    }
    const slot = new DataView(
      beginReply.buffer,
      beginReply.byteOffset,
      beginReply.byteLength
    ).getUint32(9, true);

    const image = linker.link(item.rawData, item.name, slot);
    if (image.length !== plan.size) {
      throw new ProtocolError('Taille d’image liée incohérente.');
    }
    const crc = linker.crc32(image);
    const streamHeader = new Uint8Array(14);
    streamHeader.set(USB.magic, 0);
    streamHeader[4] = 0x44; // 'D'
    streamHeader[5] = 0;
    new DataView(streamHeader.buffer).setUint32(6, 4, true);
    new DataView(streamHeader.buffer).setUint32(10, crc, true);
    await sendChunk(streamHeader, 'transfert');

    let sent = 0;
    while (sent < image.length) {
      const end = Math.min(sent + USB.chunkSize, image.length);
      await sendChunk(image.subarray(sent, end), 'transfert');
      sent = end;
      onProgress(sent, image.length);
    }
    const reply = await readReply();
    if (reply[4] !== 0) {
      throw new CalculatorError(responseError(reply[4]));
    }
    return image.length;
  }

  async function sendQueue() {
    if (!state.device) {
      setMessage('Connecte d’abord la calculatrice.', 'error');
      return;
    }
    if (state.busy) return;
    const items = readyItems();
    if (items.length === 0) {
      setMessage('Ajoute au moins un fichier .nwa valide à la file.', 'error');
      return;
    }
    const totalBytes = items.reduce((sum, item) => sum + item.plan.size, 0);
    state.busy = true;
    refreshControls();
    renderQueue();
    els.progress.hidden = false;
    setProgress(0);

    let completed = 0;
    let failed = 0;
    let bytesDone = 0;
    try {
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        if (!state.queue.includes(item)) continue;
        item.status = 'sending';
        renderQueue();
        setMessage(`Envoi ${index + 1}/${items.length} : ${item.name}…`, 'info');
        try {
          const length = await sendItem(item, (sent, total) => {
            setProgress((bytesDone + sent) / totalBytes);
            setMessage(
              `Envoi ${index + 1}/${items.length} : ${item.name} — ${formatBytes(sent)} / ${formatBytes(total)}`,
              'info'
            );
          });
          bytesDone += length;
          state.queue = state.queue.filter((entry) => entry !== item);
          completed += 1;
          renderQueue();
          refreshControls();
        } catch (error) {
          if (error instanceof CalculatorError) {
            item.status = 'error';
            item.error = error.message;
            failed += 1;
            renderQueue();
            continue;
          }
          throw error;
        }
      }
      try {
        await fetchApps();
      } catch (_) {
        // The batch result is still valid even if the app list refresh failed.
      }
      if (failed === 0) {
        setProgress(1);
        setMessage(
          `${completed} ${plural(completed, 'appli', 'applis')} envoyée${completed > 1 ? 's' : ''}. Reviens sur l’accueil de la calculatrice pour les lancer.`,
          'success'
        );
      } else if (completed === 0) {
        setMessage(
          `Aucune appli envoyée : ${failed} ${plural(failed, 'fichier')} en échec. Lis le détail dans la file.`,
          'error'
        );
      } else {
        setMessage(
          `${completed} ${plural(completed, 'appli', 'applis')} envoyée${completed > 1 ? 's' : ''}, ${failed} en échec. Lis le détail dans la file.`,
          'error'
        );
      }
    } catch (error) {
      setMessage(error && error.message ? error.message : 'Échec de l’envoi.', 'error');
      await disconnectCurrent(false);
    } finally {
      state.busy = false;
      renderQueue();
      renderApps();
      refreshControls();
    }
  }

  // Event wiring
  els.connect.addEventListener('click', connectFromUser);
  els.disconnect.addEventListener('click', () => {
    if (state.busy) return;
    disconnectCurrent(true);
  });
  els.input.addEventListener('change', () => {
    addFiles(els.input.files);
    els.input.value = '';
  });
  els.send.addEventListener('click', sendQueue);
  if (els.queueClear) {
    els.queueClear.addEventListener('click', () => {
      if (state.busy) return;
      state.queue = [];
      renderQueue();
      refreshControls();
    });
  }
  if (els.appsRefresh) {
    els.appsRefresh.addEventListener('click', async () => {
      if (await loadApps(true)) {
        setMessage('Liste des applis mise à jour.', 'info');
      }
    });
  }

  ['dragenter', 'dragover'].forEach((eventName) => {
    els.drop.addEventListener(eventName, (event) => {
      event.preventDefault();
      if (!state.busy) els.drop.classList.add('is-dragover');
    });
  });
  ['dragleave', 'dragend'].forEach((eventName) => {
    els.drop.addEventListener(eventName, () => els.drop.classList.remove('is-dragover'));
  });
  els.drop.addEventListener('drop', (event) => {
    event.preventDefault();
    els.drop.classList.remove('is-dragover');
    if (state.busy) return;
    const files = event.dataTransfer && event.dataTransfer.files;
    if (files && files.length > 0) {
      addFiles(files);
    }
  });

  renderQueue();
  renderApps();

  if (!supported) {
    els.statusText.textContent = 'calculatrice non connectée';
    els.status.dataset.state = 'idle';
    els.connect.disabled = true;
    els.connect.title = 'WebUSB n’est pas disponible dans ce navigateur.';
    setMessage(
      'WebUSB n’est pas disponible dans ce navigateur. Utilise Chrome ou Edge sur ordinateur.',
      'error'
    );
    refreshControls();
    return;
  }

  navigator.usb.addEventListener('disconnect', (event) => {
    if (state.device && event.device === state.device) {
      state.device = null;
      state.interfaceNumber = null;
      state.outEndpoint = null;
      state.inEndpoint = null;
      setConnectedUi(false);
      setMessage('Calculatrice déconnectée.', 'info');
    }
  });

  navigator.usb.addEventListener('connect', async (event) => {
    if (state.device || state.busy || state.connecting) return;
    const device = event.device;
    if (!device || device.vendorId !== USB.vendorId || device.productId !== USB.productId) return;
    state.connecting = true;
    refreshControls();
    try {
      await connectDevice(device);
      await afterConnect();
    } catch (error) {
      setConnectedUi(false);
      if (error && error.message) {
        setMessage(error.message, 'error');
      }
    } finally {
      state.connecting = false;
      refreshControls();
    }
  });

  setConnectedUi(false);

  navigator.usb
    .getDevices()
    .then(async (devices) => {
      if (state.device || state.connecting) return;
      const device = devices.find(
        (candidate) =>
          candidate.vendorId === USB.vendorId && candidate.productId === USB.productId
      );
      if (!device) return;
      state.connecting = true;
      refreshControls();
      try {
        await connectDevice(device);
        await afterConnect();
      } catch (_) {
        setConnectedUi(false);
      } finally {
        state.connecting = false;
        refreshControls();
      }
    })
    .catch(() => {});
})();
