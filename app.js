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
    send: document.getElementById('usb-send'),
    progress: document.getElementById('usb-progress'),
    progressBar: document.getElementById('usb-progress-bar'),
    message: document.getElementById('usb-message'),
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
    file: null,
    rawData: null,
    plan: null,
    analyzing: false,
    chooseToken: 0,
    busy: false,
    connecting: false,
  };

  class ProtocolError extends Error {}

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} o`;
    const kib = bytes / 1024;
    const rounded = kib >= 100 ? Math.round(kib).toString() : kib.toFixed(1).replace('.', ',');
    return `${rounded} Ko`;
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

  function setConnectedUi(connected) {
    els.status.dataset.state = connected ? 'connected' : 'idle';
    els.statusText.textContent = connected ? 'calculatrice connectée' : 'calculatrice non connectée';
    els.connect.hidden = connected;
    els.disconnect.hidden = !connected;
    els.connect.disabled = !supported || state.connecting || state.busy;
    els.disconnect.disabled = state.busy;
    refreshControls();
  }

  function refreshControls() {
    const connected = Boolean(state.device);
    const problem = state.file ? validateFile(state.file) : 'Choisis un fichier .nwa.';
    els.input.disabled = state.busy;
    els.send.disabled =
      !connected || state.busy || state.analyzing || Boolean(problem) || !state.plan || !state.rawData;
    els.connect.disabled = !supported || state.connecting || state.busy;
    els.disconnect.disabled = state.busy;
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

  function resetFileUi() {
    state.rawData = null;
    state.plan = null;
    state.analyzing = false;
    els.progress.hidden = true;
    setProgress(0);
  }

  function chooseFile(file) {
    state.chooseToken += 1;
    const token = state.chooseToken;
    state.file = file || null;
    resetFileUi();
    if (!state.file) {
      els.fileLabel.textContent = 'Choisir un fichier .nwa';
      els.fileHint.textContent = 'ou dépose-le ici · ~1,87 Mio max une fois lié';
      setMessage('');
      refreshControls();
      return;
    }
    const problem = validateFile(state.file);
    if (problem) {
      els.fileLabel.textContent = state.file.name;
      els.fileHint.textContent = problem;
      setMessage(problem, 'error');
      refreshControls();
      return;
    }
    const linker = globalThis.KVNXLinker;
    if (!linker) {
      els.fileLabel.textContent = state.file.name;
      els.fileHint.textContent = 'Linker indisponible.';
      setMessage('Le linker .nwa n’a pas pu être chargé. Recharge la page.', 'error');
      refreshControls();
      return;
    }

    state.analyzing = true;
    els.fileLabel.textContent = state.file.name;
    els.fileHint.textContent = 'Analyse du fichier .nwa…';
    setMessage('Analyse et liaison du fichier .nwa…', 'info');
    refreshControls();

    (async () => {
      try {
        const data = new Uint8Array(await state.file.arrayBuffer());
        if (token !== state.chooseToken || !state.file) return;
        const plan = linker.analyze(data, state.file.name);
        if (token !== state.chooseToken || !state.file) return;
        state.rawData = data;
        state.plan = plan;
        state.analyzing = false;
        els.fileLabel.textContent = state.file.name;
        els.fileHint.textContent = `${formatBytes(state.file.size)} → ${formatBytes(plan.size)} liés · ${plan.blocks} bloc${plan.blocks > 1 ? 's' : ''} · prêt à envoyer`;
        setMessage('');
      } catch (error) {
        if (token !== state.chooseToken) return;
        state.analyzing = false;
        state.rawData = null;
        state.plan = null;
        els.fileLabel.textContent = state.file ? state.file.name : 'Choisir un fichier .nwa';
        const text = error && error.message ? error.message : 'Fichier .nwa illisible ou incompatible.';
        els.fileHint.textContent = text;
        setMessage(text, 'error');
      }
      refreshControls();
    })();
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
      setMessage('Calculatrice prête. Choisis un fichier .nwa à envoyer.', 'success');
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
      setConnectedUi(false);
    } finally {
      state.connecting = false;
      refreshControls();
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
        const length =
          (data[5] | (data[6] << 8) | (data[7] << 16) | (data[8] << 24)) >>> 0;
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

  async function sendSelectedFile() {
    if (!state.device) {
      setMessage('Connecte d’abord la calculatrice.', 'error');
      return;
    }
    const file = state.file;
    const problem = validateFile(file);
    if (problem) {
      setMessage(problem, 'error');
      return;
    }
    if (!state.rawData || !state.plan) {
      setMessage('Le fichier .nwa n’est pas encore prêt. Attends la fin de l’analyse ou choisis-le à nouveau.', 'error');
      return;
    }
    const linker = globalThis.KVNXLinker;
    if (!linker) {
      setMessage('Le linker .nwa n’a pas pu être chargé. Recharge la page.', 'error');
      return;
    }
    if (state.busy) return;

    state.busy = true;
    refreshControls();
    els.progress.hidden = false;
    setProgress(0);
    setMessage('Demande d’un emplacement flash…', 'info');

    let protocolFailure = null;
    try {
      const nameBytes = new TextEncoder().encode(file.name);
      const plan = state.plan;

      // 1. Ask the calculator for a flash slot for the linked image size.
      const request = buildRequest(0x4e, nameBytes, plan.size); // 'N'
      for (let offset = 0; offset < request.length; offset += USB.packetSize) {
        await sendChunk(
          request.subarray(offset, Math.min(offset + USB.packetSize, request.length)),
          'transfert'
        );
      }
      const beginReply = await readReply();
      const beginStatus = beginReply[4];
      if (beginStatus !== 0) {
        protocolFailure = responseError(beginStatus);
      } else {
        const payloadLength =
          (beginReply[5] | (beginReply[6] << 8) | (beginReply[7] << 16) | (beginReply[8] << 24)) >>> 0;
        if (payloadLength < 4 || beginReply.length < 13) {
          throw new ProtocolError('Réponse USB invalide pour le slot flash.');
        }
        const slot = new DataView(beginReply.buffer, beginReply.byteOffset, beginReply.byteLength).getUint32(
          9,
          true
        );

        // 2. Link for the exact slot, then stream the CRC32 and the raw image.
        setMessage('Liaison de l’appli .nwa…', 'info');
        const image = linker.link(state.rawData, file.name, slot);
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
        setMessage(`Envoi en cours… ${formatBytes(0)} / ${formatBytes(image.length)}`, 'info');
        while (sent < image.length) {
          const end = Math.min(sent + USB.chunkSize, image.length);
          await sendChunk(image.subarray(sent, end), 'transfert');
          sent = end;
          setProgress(sent / image.length);
          setMessage(`Envoi en cours… ${formatBytes(sent)} / ${formatBytes(image.length)}`, 'info');
        }

        setMessage('Vérification et installation par la calculatrice…', 'info');
        const reply = await readReply();
        const status = reply[4];
        if (status !== 0) {
          protocolFailure = responseError(status);
        } else {
          setProgress(1);
          setMessage(
            `Fichier envoyé : ${file.name} (${formatBytes(file.size)} → ${formatBytes(image.length)} liés). L’appli est installée sur la calculatrice : reviens sur l’accueil pour la lancer.`,
            'success'
          );
        }
      }
    } catch (error) {
      setMessage(error && error.message ? error.message : 'Échec de l’envoi.', 'error');
      state.busy = false;
      await disconnectCurrent(false);
    } finally {
      state.busy = false;
      refreshControls();
    }

    if (protocolFailure) {
      setMessage(protocolFailure, 'error');
    }
  }

  // Event wiring
  els.connect.addEventListener('click', connectFromUser);
  els.disconnect.addEventListener('click', () => {
    if (state.busy) return;
    disconnectCurrent(true);
  });
  els.input.addEventListener('change', () => chooseFile(els.input.files && els.input.files[0]));
  els.send.addEventListener('click', sendSelectedFile);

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
      chooseFile(files[0]);
    }
  });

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
      setMessage('Calculatrice prête. Choisis un fichier .nwa à envoyer.', 'success');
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
        setMessage('Calculatrice prête. Choisis un fichier .nwa à envoyer.', 'success');
      } catch (_) {
        setConnectedUi(false);
      } finally {
        state.connecting = false;
        refreshControls();
      }
    })
    .catch(() => {});
})();
