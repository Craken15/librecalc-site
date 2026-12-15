(() => {
  'use strict';

  const USB = {
    vendorId: 0x0483,
    productId: 0xa291,
    magic: [0x4c, 0x43, 0x46, 0x54], // "LCFT"
    packetSize: 64,
    maxFile: 32 * 1024,
    maxName: 48,
    connectTimeout: 5000,
  };

  const RESPONSES = {
    0: 'Fichier reçu par la calculatrice.',
    1: 'La calculatrice a refusé la demande.',
    2: 'Nom de fichier invalide.',
    3: 'Le stockage de la calculatrice est plein.',
    4: 'Fichier trop grand : 32 Ko maximum.',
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
    els.send.disabled = !connected || state.busy || Boolean(problem);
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
    if (file.size > USB.maxFile) {
      return `Fichier trop grand : ${formatBytes(file.size)} (32 Ko maximum).`;
    }
    if (file.name.length > USB.maxName) {
      return `Nom trop long : ${USB.maxName} caractères maximum.`;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file.name)) {
      return 'Nom invalide : lettres, chiffres, points, tirets et _ uniquement.';
    }
    return null;
  }

  function chooseFile(file) {
    state.file = file || null;
    if (!state.file) {
      els.fileLabel.textContent = 'Choisir un fichier .nwa';
      els.fileHint.textContent = 'ou dépose-le ici · 32 Ko max';
      setMessage('');
      els.progress.hidden = true;
      setProgress(0);
      refreshControls();
      return;
    }
    const problem = validateFile(state.file);
    if (problem) {
      els.fileLabel.textContent = state.file.name;
      els.fileHint.textContent = problem;
      setMessage(problem, 'error');
      els.progress.hidden = true;
      setProgress(0);
    } else {
      els.fileLabel.textContent = state.file.name;
      els.fileHint.textContent = `${formatBytes(state.file.size)} · prêt à envoyer`;
      setMessage('');
      els.progress.hidden = true;
      setProgress(0);
    }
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

  async function readReply() {
    let data = new Uint8Array(0);
    for (let reads = 0; reads < 64; reads += 1) {
      const result = await withTimeout(
        state.device.transferIn(state.inEndpoint, USB.packetSize),
        USB.connectTimeout,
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
    if (state.busy) return;

    state.busy = true;
    refreshControls();
    els.progress.hidden = false;
    setProgress(0);
    setMessage('Envoi en cours…', 'info');

    let protocolFailure = null;
    try {
      const data = new Uint8Array(await file.arrayBuffer());
      const nameBytes = new TextEncoder().encode(file.name);
      const packet = new Uint8Array(10 + nameBytes.length + data.length);
      packet.set(USB.magic, 0);
      packet[4] = 0x50; // 'P' : put a file
      packet[5] = nameBytes.length;
      new DataView(packet.buffer).setUint32(6, data.length, true);
      packet.set(nameBytes, 10);
      packet.set(data, 10 + nameBytes.length);

      for (let offset = 0; offset < packet.length; offset += USB.packetSize) {
        const chunk = packet.subarray(offset, Math.min(offset + USB.packetSize, packet.length));
        const result = await withTimeout(
          state.device.transferOut(state.outEndpoint, chunk),
          USB.connectTimeout,
          'La calculatrice ne répond pas. Garde l’écran USB ouvert, puis reconnecte-la.'
        );
        if (result.status !== 'ok' || result.bytesWritten !== chunk.length) {
          throw new Error('Le transfert USB a échoué.');
        }
        const sent = offset + chunk.length;
        if ((offset / USB.packetSize) % 4 === 0 || sent === packet.length) {
          setProgress(sent / packet.length);
        }
      }

      const reply = await readReply();
      const status = reply[4];
      if (status !== 0) {
        protocolFailure = RESPONSES[status] || `Erreur de la calculatrice (code ${status}).`;
      } else {
        setProgress(1);
        setMessage(
          `Fichier envoyé : ${file.name} (${formatBytes(file.size)}). L’appli est installée sur la calculatrice : reviens sur l’accueil pour la lancer.`,
          'success'
        );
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
