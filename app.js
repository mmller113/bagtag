(() => {
  'use strict';

  // =========================================================================
  // Shared BLE Contract (Single Source of Truth — Section 3 of Spec)
  // =========================================================================
  const BLE_DEVICE_NAME = 'BagTag-BLE';
  const BLE_SERVICE_UUID = '4fafc201-1fb5-459e-8fcc-c5c9c331914b';
  const BLE_CONTROL_CHAR_UUID = 'beb5483e-36e1-4688-b7f5-ea07361b26a8';
  const BLE_IMAGE_CHAR_UUID = 'cba1d466-344c-4be3-ab3f-189f80dd7518';

  const CMD_START_PARTIAL = 0x01;
  const CMD_START_FULL = 0x02;
  const CMD_SHOW_SAFE_BOOT = 0x03;
  const CMD_COMMIT = 0xFF;

  const CANVAS_WIDTH = 296;
  const CANVAS_HEIGHT = 128;
  const BYTES_PER_ROW = CANVAS_WIDTH / 8; // 37
  const BITMAP_BYTE_LENGTH = BYTES_PER_ROW * CANVAS_HEIGHT; // 4736
  const CHUNK_SIZE = 128;
  const TOTAL_CHUNKS = BITMAP_BYTE_LENGTH / CHUNK_SIZE; // 37

  const STORAGE_CUSTOM_PRESETS_KEY = 'bagtag_custom_presets_v1';
  const STORAGE_ONE_TAP_KEY = 'bagtag_one_tap_send_v1';
  const MAX_UNDO_STEPS = 20;

  // =========================================================================
  // State
  // =========================================================================
  let bleDevice = null;
  let bleServer = null;
  let controlChar = null;
  let imageChar = null;
  let isConnected = false;
  let isSending = false;

  let drawTool = 'draw'; // 'draw' | 'erase'
  let brushSize = 5;
  let isPointerDrawing = false;
  let activePointerId = null;
  let lastDrawPoint = null;
  const undoStack = [];

  let selectedFontSize = 24;

  // Original imported image snapshot (296x128 RGB before thresholding)
  let importedSourceImageData = null;

  let customPresets = [];
  let oneTapSend = false;
  let toastTimer = null;

  // =========================================================================
  // DOM References
  // =========================================================================
  const canvas = document.getElementById('einkCanvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const statusBadge = document.getElementById('statusBadge');
  const statusText = document.getElementById('statusText');
  const statusProgressFill = document.getElementById('statusProgressFill');
  const bezelLed = document.getElementById('bezelLed');

  const connectBtn = document.getElementById('connectBtn');
  const connectBtnText = document.getElementById('connectBtnText');
  const safeBootBtn = document.getElementById('safeBootBtn');

  const toolDrawBtn = document.getElementById('toolDrawBtn');
  const toolEraseBtn = document.getElementById('toolEraseBtn');
  const brushButtons = Array.from(document.querySelectorAll('.brush-btn'));
  const undoBtn = document.getElementById('undoBtn');
  const clearBtn = document.getElementById('clearBtn');

  const tabButtons = Array.from(document.querySelectorAll('.tab-btn'));
  const tabPanels = {
    presets: document.getElementById('panelPresets'),
    text: document.getElementById('panelText'),
    image: document.getElementById('panelImage')
  };

  const oneTapToggle = document.getElementById('oneTapToggle');
  const savePresetBtn = document.getElementById('savePresetBtn');
  const presetsGrid = document.getElementById('presetsGrid');

  const textInput = document.getElementById('textInput');
  const sizeButtons = Array.from(document.querySelectorAll('.size-btn'));
  const textClearFirst = document.getElementById('textClearFirst');
  const addTextBtn = document.getElementById('addTextBtn');

  const imageInput = document.getElementById('imageInput');
  const imageFileName = document.getElementById('imageFileName');
  const imageControls = document.getElementById('imageControls');
  const thresholdSlider = document.getElementById('thresholdSlider');
  const thresholdValue = document.getElementById('thresholdValue');
  const resetThresholdBtn = document.getElementById('resetThresholdBtn');
  const invertToggle = document.getElementById('invertToggle');

  const sendFastBtn = document.getElementById('sendFastBtn');
  const sendFullBtn = document.getElementById('sendFullBtn');

  const savePresetModal = document.getElementById('savePresetModal');
  const modalPreviewImg = document.getElementById('modalPreviewImg');
  const savePresetForm = document.getElementById('savePresetForm');
  const presetLabelInput = document.getElementById('presetLabelInput');
  const cancelPresetModalBtn = document.getElementById('cancelPresetModalBtn');

  const toastEl = document.getElementById('toast');

  // =========================================================================
  // Bitmap Packing (296x128 -> Uint8Array(4736), MSB-first, 1=black, 0=white)
  // =========================================================================
  function packImageDataToBitmap(imageData) {
    const { width, height, data } = imageData;
    if (width !== CANVAS_WIDTH || height !== CANVAS_HEIGHT) {
      throw new Error(`Invalid bitmap dimensions: ${width}x${height}`);
    }

    const buffer = new Uint8Array(BITMAP_BYTE_LENGTH);
    for (let y = 0; y < CANVAS_HEIGHT; y++) {
      const rowByteBase = y * BYTES_PER_ROW;
      const rowPixelBase = y * CANVAS_WIDTH;
      for (let x = 0; x < CANVAS_WIDTH; x++) {
        const pIdx = (rowPixelBase + x) * 4;
        const alpha = data[pIdx + 3] / 255;
        const invAlpha = 1 - alpha;
        const r = data[pIdx] * alpha + 255 * invAlpha;
        const g = data[pIdx + 1] * alpha + 255 * invAlpha;
        const b = data[pIdx + 2] * alpha + 255 * invAlpha;
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;

        if (luma < 128) {
          const byteIndex = rowByteBase + (x >> 3);
          const bitMask = 0x80 >> (x & 7);
          buffer[byteIndex] |= bitMask;
        }
      }
    }
    return buffer;
  }

  function packCanvasToBitmap() {
    const imageData = ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    return packImageDataToBitmap(imageData);
  }

  // =========================================================================
  // UI Feedback Helpers
  // =========================================================================
  function showToast(message, durationMs = 2400) {
    toastEl.textContent = message;
    toastEl.hidden = false;
    if (toastTimer) {
      clearTimeout(toastTimer);
    }
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
      toastTimer = null;
    }, durationMs);
  }

  function setStatus(text, variant = 'disconnected', progressPct = 0) {
    statusText.textContent = text;
    statusBadge.classList.remove(
      'status-disconnected',
      'status-connected',
      'status-busy',
      'status-error'
    );
    statusBadge.classList.add(`status-${variant}`);
    statusProgressFill.style.width = `${Math.max(0, Math.min(100, progressPct))}%`;
  }

  function syncConnectionUi() {
    connectBtnText.textContent = isConnected ? 'Disconnect' : 'Connect';
    connectBtn.classList.toggle('is-connected', isConnected);
    bezelLed.classList.toggle('is-on', isConnected);

    connectBtn.disabled = isSending;
    safeBootBtn.disabled = isSending;
    sendFastBtn.disabled = isSending;
    sendFullBtn.disabled = isSending;
  }

  // =========================================================================
  // Canvas Utilities & 1-Bit Monochrome Rendering
  // =========================================================================
  function createOffscreenCanvas() {
    const off = document.createElement('canvas');
    off.width = CANVAS_WIDTH;
    off.height = CANVAS_HEIGHT;
    return off;
  }

  function fillCanvasWhite(targetCtx = ctx) {
    targetCtx.fillStyle = '#ffffff';
    targetCtx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  }

  function pushUndoState() {
    const snapshot = ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    undoStack.push(snapshot);
    if (undoStack.length > MAX_UNDO_STEPS) {
      undoStack.shift();
    }
    undoBtn.disabled = undoStack.length === 0;
  }

  function performUndo() {
    if (undoStack.length === 0) return;
    const prev = undoStack.pop();
    ctx.putImageData(prev, 0, 0);
    undoBtn.disabled = undoStack.length === 0;
  }

  function snapToMonochrome(targetCtx, threshold = 128) {
    const img = targetCtx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const luma = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      const val = luma < threshold ? 0 : 255;
      d[i] = val;
      d[i + 1] = val;
      d[i + 2] = val;
      d[i + 3] = 255;
    }
    targetCtx.putImageData(img, 0, 0);
  }

  function stampMonoCircle(cx, cy, diameter, color) {
    ctx.fillStyle = color;
    const r = Math.max(0.5, diameter / 2);
    const ix = Math.round(cx);
    const iy = Math.round(cy);

    if (diameter <= 2) {
      const size = Math.max(1, Math.round(diameter));
      ctx.fillRect(ix - Math.floor(size / 2), iy - Math.floor(size / 2), size, size);
      return;
    }

    const rSq = r * r;
    const rCeil = Math.ceil(r);
    for (let dy = -rCeil; dy <= rCeil; dy++) {
      const spanSq = rSq - dy * dy;
      if (spanSq < 0) continue;
      const dxMax = Math.floor(Math.sqrt(spanSq));
      ctx.fillRect(ix - dxMax, iy + dy, dxMax * 2 + 1, 1);
    }
  }

  function drawMonoLine(x0, y0, x1, y1, diameter, color) {
    let ix0 = Math.round(x0);
    let iy0 = Math.round(y0);
    const ix1 = Math.round(x1);
    const iy1 = Math.round(y1);

    const dx = Math.abs(ix1 - ix0);
    const dy = Math.abs(iy1 - iy0);
    const sx = ix0 < ix1 ? 1 : -1;
    const sy = iy0 < iy1 ? 1 : -1;
    let err = dx - dy;

    while (true) {
      stampMonoCircle(ix0, iy0, diameter, color);
      if (ix0 === ix1 && iy0 === iy1) break;
      const e2 = 2 * err;
      if (e2 > -dy) {
        err -= dy;
        ix0 += sx;
      }
      if (e2 < dx) {
        err += dx;
        iy0 += sy;
      }
    }
  }

  function getCanvasCoords(event) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = CANVAS_WIDTH / rect.width;
    const scaleY = CANVAS_HEIGHT / rect.height;
    return {
      x: Math.max(0, Math.min(CANVAS_WIDTH - 1, (event.clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.min(CANVAS_HEIGHT - 1, (event.clientY - rect.top) * scaleY))
    };
  }

  // =========================================================================
  // Built-In Screen Renderers (Delta Safe Screen & Quick-Fire Starters)
  // =========================================================================
  function renderSafeDeltaScreen(targetCtx = ctx) {
    fillCanvasWhite(targetCtx);

    // Subtle crisp frame
    targetCtx.strokeStyle = '#000000';
    targetCtx.lineWidth = 2;
    targetCtx.strokeRect(4, 4, CANVAS_WIDTH - 8, CANVAS_HEIGHT - 8);

    // Crisp geometric Delta widget (left side)
    const cx = 62;
    const topY = 22;
    const midY = 74;
    const botY = 98;
    const halfW = 38;

    // Upper left facet (solid black)
    targetCtx.fillStyle = '#000000';
    targetCtx.beginPath();
    targetCtx.moveTo(cx, topY);
    targetCtx.lineTo(cx - halfW, botY - 8);
    targetCtx.lineTo(cx - 2, midY);
    targetCtx.closePath();
    targetCtx.fill();

    // Upper right facet (solid black, distinct center split)
    targetCtx.beginPath();
    targetCtx.moveTo(cx + 2, topY + 2);
    targetCtx.lineTo(cx + halfW, botY - 8);
    targetCtx.lineTo(cx + 2, midY);
    targetCtx.closePath();
    targetCtx.fill();

    // Lower split base wings
    targetCtx.beginPath();
    targetCtx.moveTo(cx - halfW, botY - 2);
    targetCtx.lineTo(cx - 2, midY + 6);
    targetCtx.lineTo(cx - 2, botY + 4);
    targetCtx.closePath();
    targetCtx.fill();

    targetCtx.beginPath();
    targetCtx.moveTo(cx + halfW, botY - 2);
    targetCtx.lineTo(cx + 2, midY + 6);
    targetCtx.lineTo(cx + 2, botY + 4);
    targetCtx.closePath();
    targetCtx.fill();

    // Vertical divider
    targetCtx.fillRect(114, 24, 2, 80);

    // "DELTA" title + "Powered On" subtitle
    targetCtx.fillStyle = '#000000';
    targetCtx.textAlign = 'left';
    targetCtx.textBaseline = 'alphabetic';
    targetCtx.font = '800 34px "Arial Black", Impact, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    targetCtx.fillText('DELTA', 128, 66);

    targetCtx.fillRect(128, 74, 146, 2);

    targetCtx.font = '700 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    targetCtx.fillText('Powered On', 128, 99);

    snapToMonochrome(targetCtx, 155);
  }

  function renderFramedMessage(message, targetCtx = ctx, fontSize = 26) {
    fillCanvasWhite(targetCtx);

    // Bold e-ink border card
    targetCtx.strokeStyle = '#000000';
    targetCtx.lineWidth = 3;
    targetCtx.strokeRect(5, 5, CANVAS_WIDTH - 10, CANVAS_HEIGHT - 10);

    renderWrappedTextToContext(targetCtx, message, fontSize, 18);
    snapToMonochrome(targetCtx, 160);
  }

  function wrapParagraph(targetCtx, paragraph, maxWidth) {
    const trimmed = paragraph.trim();
    if (!trimmed) return [''];

    const words = trimmed.split(/\s+/);
    const lines = [];
    let currentLine = '';

    for (const word of words) {
      const candidate = currentLine ? `${currentLine} ${word}` : word;
      if (targetCtx.measureText(candidate).width <= maxWidth) {
        currentLine = candidate;
      } else {
        if (currentLine) {
          lines.push(currentLine);
          currentLine = '';
        }
        // Break overly long single word cleanly by character
        if (targetCtx.measureText(word).width > maxWidth) {
          let chunk = '';
          for (const ch of word) {
            if (targetCtx.measureText(chunk + ch).width <= maxWidth || !chunk) {
              chunk += ch;
            } else {
              lines.push(chunk);
              chunk = ch;
            }
          }
          currentLine = chunk;
        } else {
          currentLine = word;
        }
      }
    }

    if (currentLine) {
      lines.push(currentLine);
    }
    return lines;
  }

  function renderWrappedTextToContext(targetCtx, rawText, requestedFontSize, paddingX = 12) {
    const maxWidth = CANVAS_WIDTH - paddingX * 2;
    const maxHeight = CANVAS_HEIGHT - 16;
    const paragraphs = rawText.replace(/\r\n/g, '\n').split('\n');

    let fontSize = requestedFontSize;
    let lines = [];
    let lineHeight = 0;

    // Auto-shrink gently if text exceeds vertical bounds
    while (fontSize >= 12) {
      targetCtx.font = `800 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
      lines = [];
      for (const para of paragraphs) {
        lines.push(...wrapParagraph(targetCtx, para, maxWidth));
      }
      lineHeight = Math.round(fontSize * 1.18);
      if (lines.length * lineHeight <= maxHeight) {
        break;
      }
      fontSize -= 2;
    }

    targetCtx.fillStyle = '#000000';
    targetCtx.textAlign = 'center';
    targetCtx.textBaseline = 'middle';

    const totalHeight = lines.length * lineHeight;
    const startY = Math.round((CANVAS_HEIGHT - totalHeight) / 2 + lineHeight / 2);

    lines.forEach((line, index) => {
      targetCtx.fillText(line, CANVAS_WIDTH / 2, startY + index * lineHeight);
    });
  }

  function addTextToCanvas() {
    const raw = textInput.value.trim();
    if (!raw) {
      showToast('Enter some text first');
      textInput.focus();
      return;
    }

    pushUndoState();

    const off = createOffscreenCanvas();
    const offCtx = off.getContext('2d', { willReadFrequently: true });
    fillCanvasWhite(offCtx);
    renderWrappedTextToContext(offCtx, raw, selectedFontSize, 12);
    snapToMonochrome(offCtx, 160);

    if (textClearFirst.checked) {
      ctx.drawImage(off, 0, 0);
    } else {
      // Overlay only black text pixels onto current canvas
      const src = offCtx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
      const dst = ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
      for (let i = 0; i < src.data.length; i += 4) {
        if (src.data[i] === 0) {
          dst.data[i] = 0;
          dst.data[i + 1] = 0;
          dst.data[i + 2] = 0;
          dst.data[i + 3] = 255;
        }
      }
      ctx.putImageData(dst, 0, 0);
    }

    showToast('Text added to canvas');
  }

  // =========================================================================
  // Gallery Image Importer (Live Threshold 0-255 + Invert)
  // =========================================================================
  function setImageControlsEnabled(enabled) {
    imageControls.classList.toggle('is-disabled', !enabled);
    thresholdSlider.disabled = !enabled;
    resetThresholdBtn.disabled = !enabled;
    invertToggle.disabled = !enabled;
  }

  function applyImageThresholdToCanvas() {
    if (!importedSourceImageData) return;

    const threshold = parseInt(thresholdSlider.value, 10);
    const invert = invertToggle.checked;
    thresholdValue.textContent = String(threshold);

    const src = importedSourceImageData.data;
    const out = ctx.createImageData(CANVAS_WIDTH, CANVAS_HEIGHT);
    const dst = out.data;

    for (let i = 0; i < src.length; i += 4) {
      const luma = 0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2];
      let isBlack = luma < threshold;
      if (invert) {
        isBlack = !isBlack;
      }
      const val = isBlack ? 0 : 255;
      dst[i] = val;
      dst[i + 1] = val;
      dst[i + 2] = val;
      dst[i + 3] = 255;
    }

    ctx.putImageData(out, 0, 0);
  }

  function handleImageFileSelected(file) {
    if (!file) return;

    const objectUrl = URL.createObjectURL(file);
    const img = new Image();

    img.onload = () => {
      URL.revokeObjectURL(objectUrl);

      pushUndoState();

      // Scale & center onto 296x128 white background preserving aspect ratio
      const off = createOffscreenCanvas();
      const offCtx = off.getContext('2d', { willReadFrequently: true });
      fillCanvasWhite(offCtx);

      const scale = Math.min(CANVAS_WIDTH / img.width, CANVAS_HEIGHT / img.height);
      const drawW = Math.round(img.width * scale);
      const drawH = Math.round(img.height * scale);
      const offsetX = Math.round((CANVAS_WIDTH - drawW) / 2);
      const offsetY = Math.round((CANVAS_HEIGHT - drawH) / 2);

      offCtx.imageSmoothingEnabled = true;
      offCtx.imageSmoothingQuality = 'high';
      offCtx.drawImage(img, offsetX, offsetY, drawW, drawH);

      importedSourceImageData = offCtx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

      imageFileName.textContent = `Loaded: ${file.name} (${img.width}×${img.height})`;
      setImageControlsEnabled(true);
      applyImageThresholdToCanvas();
      showToast('Image loaded — adjust contrast if needed');
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      showToast('Could not read that image file');
    };

    img.src = objectUrl;
  }

  // =========================================================================
  // Quick-Fire Presets (Built-in + localStorage Custom)
  // =========================================================================
  const BUILTIN_PRESETS = [
    {
      id: 'builtin-safe-delta',
      label: 'Safe Screen (Delta)',
      builtin: true,
      isSafeBoot: true,
      render: (targetCtx) => renderSafeDeltaScreen(targetCtx)
    },
    {
      id: 'builtin-hands-off',
      label: 'Hands Off',
      builtin: true,
      isSafeBoot: false,
      render: (targetCtx) => renderFramedMessage("Hey! That's not your bag!", targetCtx, 28)
    },
    {
      id: 'builtin-excuse-me',
      label: 'Excuse Me',
      builtin: true,
      isSafeBoot: false,
      render: (targetCtx) => renderFramedMessage("Easy there, Captain's bag!", targetCtx, 26)
    }
  ];

  function generatePresetThumbnail(preset) {
    if (preset.dataUrl) return preset.dataUrl;
    const off = createOffscreenCanvas();
    const offCtx = off.getContext('2d', { willReadFrequently: true });
    preset.render(offCtx);
    return off.toDataURL('image/png');
  }

  function loadPersistedSettings() {
    try {
      const savedPresetsRaw = localStorage.getItem(STORAGE_CUSTOM_PRESETS_KEY);
      if (savedPresetsRaw) {
        const parsed = JSON.parse(savedPresetsRaw);
        if (Array.isArray(parsed)) {
          customPresets = parsed.filter(
            (p) => p && typeof p.id === 'string' && typeof p.label === 'string' && typeof p.dataUrl === 'string'
          );
        }
      }
    } catch (_) {
      customPresets = [];
    }

    try {
      oneTapSend = localStorage.getItem(STORAGE_ONE_TAP_KEY) === 'true';
      oneTapToggle.checked = oneTapSend;
    } catch (_) {
      oneTapSend = false;
    }
  }

  function saveCustomPresetsToStorage() {
    try {
      localStorage.setItem(STORAGE_CUSTOM_PRESETS_KEY, JSON.stringify(customPresets));
      return true;
    } catch (_) {
      showToast('Storage full — delete an old preset first');
      return false;
    }
  }

  async function applyPreset(preset) {
    pushUndoState();

    if (preset.builtin && typeof preset.render === 'function') {
      preset.render(ctx);
    } else if (preset.dataUrl) {
      await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
          fillCanvasWhite(ctx);
          ctx.drawImage(img, 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
          snapToMonochrome(ctx, 128);
          resolve();
        };
        img.onerror = reject;
        img.src = preset.dataUrl;
      });
    }

    if (oneTapSend && isConnected && !isSending) {
      if (preset.isSafeBoot) {
        await sendSafeBootCommand({ updateCanvas: false });
      } else {
        await sendCanvasToTag(CMD_START_PARTIAL);
      }
    } else {
      showToast(`Loaded "${preset.label}"`);
    }
  }

  function deleteCustomPreset(presetId) {
    const target = customPresets.find((p) => p.id === presetId);
    customPresets = customPresets.filter((p) => p.id !== presetId);
    saveCustomPresetsToStorage();
    renderPresetsGrid();
    if (target) {
      showToast(`Deleted "${target.label}"`);
    }
  }

  function renderPresetsGrid() {
    presetsGrid.innerHTML = '';
    const allPresets = [...BUILTIN_PRESETS, ...customPresets];

    for (const preset of allPresets) {
      const card = document.createElement('div');
      card.className = 'preset-card';
      card.setAttribute('role', 'button');
      card.setAttribute('tabindex', '0');
      card.setAttribute('aria-label', `Load preset ${preset.label}`);

      const thumb = document.createElement('img');
      thumb.className = 'preset-thumb';
      thumb.alt = preset.label;
      thumb.src = generatePresetThumbnail(preset);

      const meta = document.createElement('div');
      meta.className = 'preset-meta';

      const nameEl = document.createElement('span');
      nameEl.className = 'preset-name';
      nameEl.textContent = preset.label;

      const tagEl = document.createElement('span');
      tagEl.className = 'preset-tag';
      tagEl.textContent = preset.builtin ? 'Starter' : 'Saved';

      meta.appendChild(nameEl);
      meta.appendChild(tagEl);
      card.appendChild(thumb);
      card.appendChild(meta);

      if (!preset.builtin) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'preset-delete-btn';
        delBtn.textContent = '×';
        delBtn.title = `Delete ${preset.label}`;
        delBtn.setAttribute('aria-label', `Delete preset ${preset.label}`);
        delBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          deleteCustomPreset(preset.id);
        });
        card.appendChild(delBtn);
      }

      const handleActivate = () => {
        applyPreset(preset).catch(() => showToast('Failed to load preset'));
      };

      card.addEventListener('click', handleActivate);
      card.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          handleActivate();
        }
      });

      presetsGrid.appendChild(card);
    }
  }

  function openSavePresetModal() {
    modalPreviewImg.src = canvas.toDataURL('image/png');
    presetLabelInput.value = '';
    savePresetModal.hidden = false;
    setTimeout(() => presetLabelInput.focus(), 40);
  }

  function closeSavePresetModal() {
    savePresetModal.hidden = true;
  }

  // =========================================================================
  // Web Bluetooth Logic (Strict BLE Contract)
  // =========================================================================
  async function writeCharacteristicValue(characteristic, uint8Array) {
    if (typeof characteristic.writeValueWithResponse === 'function') {
      await characteristic.writeValueWithResponse(uint8Array);
    } else {
      await characteristic.writeValue(uint8Array);
    }
  }

  function handleGattDisconnected() {
    isConnected = false;
    isSending = false;
    bleServer = null;
    controlChar = null;
    imageChar = null;
    setStatus('Disconnected', 'disconnected', 0);
    syncConnectionUi();
    showToast('Disconnected from BagTag-BLE');
  }

  async function connectToBagTag() {
    if (!('bluetooth' in navigator)) {
      setStatus('Web Bluetooth unavailable', 'error', 0);
      showToast('Use Chrome on Android over HTTPS for Bluetooth', 3600);
      return;
    }

    try {
      setStatus('Scanning...', 'busy', 0);
      connectBtn.disabled = true;

      const device = await navigator.bluetooth.requestDevice({
        filters: [
          { name: BLE_DEVICE_NAME },
          { services: [BLE_SERVICE_UUID] }
        ],
        optionalServices: [BLE_SERVICE_UUID]
      });

      if (bleDevice && bleDevice !== device) {
        bleDevice.removeEventListener('gattserverdisconnected', handleGattDisconnected);
      }

      bleDevice = device;
      bleDevice.removeEventListener('gattserverdisconnected', handleGattDisconnected);
      bleDevice.addEventListener('gattserverdisconnected', handleGattDisconnected);

      setStatus(`Connecting to ${device.name || BLE_DEVICE_NAME}...`, 'busy', 0);
      bleServer = await device.gatt.connect();

      const service = await bleServer.getPrimaryService(BLE_SERVICE_UUID);
      controlChar = await service.getCharacteristic(BLE_CONTROL_CHAR_UUID);
      imageChar = await service.getCharacteristic(BLE_IMAGE_CHAR_UUID);

      isConnected = true;
      const connectedName = device.name || BLE_DEVICE_NAME;
      setStatus(`Connected to ${connectedName}`, 'connected', 0);
      syncConnectionUi();
      showToast(`Connected to ${connectedName}`);
    } catch (error) {
      isConnected = false;
      bleServer = null;
      controlChar = null;
      imageChar = null;

      if (error && error.name === 'NotFoundError') {
        setStatus('Disconnected', 'disconnected', 0);
      } else {
        setStatus('Connection failed', 'error', 0);
        showToast(error && error.message ? error.message : 'Bluetooth connection failed', 3200);
      }
      syncConnectionUi();
    }
  }

  function disconnectFromBagTag() {
    if (bleDevice && bleDevice.gatt && bleDevice.gatt.connected) {
      bleDevice.gatt.disconnect();
    } else {
      handleGattDisconnected();
    }
  }

  async function sendSafeBootCommand({ updateCanvas = true } = {}) {
    if (updateCanvas) {
      pushUndoState();
      renderSafeDeltaScreen(ctx);
    }

    if (!isConnected || !controlChar) {
      showToast('Delta Safe Screen loaded (connect to send 0x03)');
      return;
    }

    if (isSending) return;

    try {
      isSending = true;
      syncConnectionUi();
      setStatus('Sending Safe Boot...', 'busy', 50);

      await writeCharacteristicValue(controlChar, new Uint8Array([CMD_SHOW_SAFE_BOOT]));

      setStatus('Safe Boot Sent', 'connected', 100);
      showToast('Safe Boot screen triggered on BagTag');
      setTimeout(() => {
        if (isConnected && !isSending) {
          setStatus(`Connected to ${(bleDevice && bleDevice.name) || BLE_DEVICE_NAME}`, 'connected', 0);
        }
      }, 1500);
    } catch (error) {
      setStatus('Safe Boot failed', 'error', 0);
      showToast(error && error.message ? error.message : 'Failed to send Safe Boot');
    } finally {
      isSending = false;
      syncConnectionUi();
    }
  }

  async function sendCanvasToTag(startCommand) {
    if (!isConnected || !controlChar || !imageChar) {
      showToast('Connect to BagTag-BLE first');
      return;
    }

    if (isSending) return;

    const modeLabel = startCommand === CMD_START_FULL ? 'Full Refresh' : 'Fast Refresh';

    try {
      isSending = true;
      syncConnectionUi();

      const bitmap = packCanvasToBitmap();
      setStatus('Sending... 0%', 'busy', 0);

      // 1. Send START_PARTIAL (0x01) or START_FULL (0x02)
      await writeCharacteristicValue(controlChar, new Uint8Array([startCommand]));

      // 2. Stream 37 sequential 128-byte chunks (37 * 128 = 4736 bytes)
      for (let chunkIndex = 0; chunkIndex < TOTAL_CHUNKS; chunkIndex++) {
        const start = chunkIndex * CHUNK_SIZE;
        const chunk = bitmap.slice(start, start + CHUNK_SIZE);
        await writeCharacteristicValue(imageChar, chunk);

        const pct = Math.round(((chunkIndex + 1) / TOTAL_CHUNKS) * 100);
        setStatus(`Sending... ${pct}%`, 'busy', pct);
      }

      // 3. Send COMMIT (0xFF)
      await writeCharacteristicValue(controlChar, new Uint8Array([CMD_COMMIT]));

      setStatus(`Sent (${modeLabel})`, 'connected', 100);
      showToast(`Tag updated (${modeLabel})`);

      setTimeout(() => {
        if (isConnected && !isSending) {
          setStatus(`Connected to ${(bleDevice && bleDevice.name) || BLE_DEVICE_NAME}`, 'connected', 0);
        }
      }, 1800);
    } catch (error) {
      setStatus('Send failed', 'error', 0);
      showToast(error && error.message ? error.message : 'Bluetooth transfer failed', 3200);
    } finally {
      isSending = false;
      syncConnectionUi();
    }
  }

  // =========================================================================
  // Event Bindings
  // =========================================================================
  connectBtn.addEventListener('click', () => {
    if (isConnected) {
      disconnectFromBagTag();
    } else {
      connectToBagTag();
    }
  });

  safeBootBtn.addEventListener('click', () => {
    sendSafeBootCommand();
  });

  sendFastBtn.addEventListener('click', () => {
    sendCanvasToTag(CMD_START_PARTIAL);
  });

  sendFullBtn.addEventListener('click', () => {
    sendCanvasToTag(CMD_START_FULL);
  });

  // Pointer drawing on 296x128 canvas
  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== undefined && event.button !== 0 && event.pointerType === 'mouse') {
      return;
    }
    event.preventDefault();
    pushUndoState();
    isPointerDrawing = true;
    activePointerId = event.pointerId;
    canvas.setPointerCapture(event.pointerId);

    const pt = getCanvasCoords(event);
    lastDrawPoint = pt;
    const color = drawTool === 'erase' ? '#ffffff' : '#000000';
    stampMonoCircle(pt.x, pt.y, brushSize, color);
  });

  canvas.addEventListener('pointermove', (event) => {
    if (!isPointerDrawing || event.pointerId !== activePointerId) return;
    event.preventDefault();

    const pt = getCanvasCoords(event);
    const color = drawTool === 'erase' ? '#ffffff' : '#000000';
    if (lastDrawPoint) {
      drawMonoLine(lastDrawPoint.x, lastDrawPoint.y, pt.x, pt.y, brushSize, color);
    } else {
      stampMonoCircle(pt.x, pt.y, brushSize, color);
    }
    lastDrawPoint = pt;
  });

  function stopPointerDrawing(event) {
    if (!isPointerDrawing || event.pointerId !== activePointerId) return;
    isPointerDrawing = false;
    activePointerId = null;
    lastDrawPoint = null;
    if (canvas.hasPointerCapture(event.pointerId)) {
      canvas.releasePointerCapture(event.pointerId);
    }
  }

  canvas.addEventListener('pointerup', stopPointerDrawing);
  canvas.addEventListener('pointercancel', stopPointerDrawing);

  // Draw / Erase mode buttons
  toolDrawBtn.addEventListener('click', () => {
    drawTool = 'draw';
    toolDrawBtn.classList.add('active');
    toolDrawBtn.setAttribute('aria-pressed', 'true');
    toolEraseBtn.classList.remove('active');
    toolEraseBtn.setAttribute('aria-pressed', 'false');
  });

  toolEraseBtn.addEventListener('click', () => {
    drawTool = 'erase';
    toolEraseBtn.classList.add('active');
    toolEraseBtn.setAttribute('aria-pressed', 'true');
    toolDrawBtn.classList.remove('active');
    toolDrawBtn.setAttribute('aria-pressed', 'false');
  });

  // Brush size buttons
  brushButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      brushSize = parseInt(btn.dataset.brush, 10) || 5;
      brushButtons.forEach((b) => {
        const isCurrent = b === btn;
        b.classList.toggle('active', isCurrent);
        b.setAttribute('aria-pressed', String(isCurrent));
      });
    });
  });

  undoBtn.addEventListener('click', performUndo);

  clearBtn.addEventListener('click', () => {
    pushUndoState();
    fillCanvasWhite(ctx);
    showToast('Canvas cleared');
  });

  // Editor Tabs
  tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetTab = btn.dataset.tab;
      tabButtons.forEach((b) => {
        const isCurrent = b === btn;
        b.classList.toggle('active', isCurrent);
        b.setAttribute('aria-selected', String(isCurrent));
      });
      Object.entries(tabPanels).forEach(([key, panel]) => {
        const isActive = key === targetTab;
        panel.hidden = !isActive;
        panel.classList.toggle('active', isActive);
      });
    });
  });

  // Text Tool
  sizeButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedFontSize = parseInt(btn.dataset.fontSize, 10) || 24;
      sizeButtons.forEach((b) => {
        const isCurrent = b === btn;
        b.classList.toggle('active', isCurrent);
        b.setAttribute('aria-pressed', String(isCurrent));
      });
    });
  });

  addTextBtn.addEventListener('click', addTextToCanvas);

  // Image Importer
  imageInput.addEventListener('change', () => {
    const file = imageInput.files && imageInput.files[0];
    if (file) {
      handleImageFileSelected(file);
    }
    // Reset input value so re-picking the same file still fires change
    imageInput.value = '';
  });

  thresholdSlider.addEventListener('input', applyImageThresholdToCanvas);
  invertToggle.addEventListener('change', applyImageThresholdToCanvas);
  resetThresholdBtn.addEventListener('click', () => {
    thresholdSlider.value = '128';
    invertToggle.checked = false;
    applyImageThresholdToCanvas();
  });

  // Presets Controls
  oneTapToggle.addEventListener('change', () => {
    oneTapSend = oneTapToggle.checked;
    try {
      localStorage.setItem(STORAGE_ONE_TAP_KEY, String(oneTapSend));
    } catch (_) {
      // Ignore storage failures
    }
    showToast(oneTapSend ? 'One-tap send enabled' : 'One-tap send disabled');
  });

  savePresetBtn.addEventListener('click', openSavePresetModal);
  cancelPresetModalBtn.addEventListener('click', closeSavePresetModal);

  savePresetModal.addEventListener('click', (event) => {
    if (event.target === savePresetModal) {
      closeSavePresetModal();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !savePresetModal.hidden) {
      closeSavePresetModal();
    }
  });

  savePresetForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const label = presetLabelInput.value.trim();
    if (!label) return;

    const newPreset = {
      id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      label,
      builtin: false,
      isSafeBoot: false,
      dataUrl: canvas.toDataURL('image/png')
    };

    customPresets.push(newPreset);
    if (saveCustomPresetsToStorage()) {
      renderPresetsGrid();
      closeSavePresetModal();
      showToast(`Saved preset "${label}"`);
    } else {
      customPresets.pop();
    }
  });

  // =========================================================================
  // Service Worker Registration (Offline Airplane Mode Support)
  // =========================================================================
  function registerServiceWorker() {
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(() => {
          // Ignore registration errors on unsupported origins (e.g. file://)
        });
      });
    }
  }

  // =========================================================================
  // Initialize App
  // =========================================================================
  function init() {
    loadPersistedSettings();
    renderSafeDeltaScreen(ctx);
    renderPresetsGrid();
    setStatus('Disconnected', 'disconnected', 0);
    syncConnectionUi();
    registerServiceWorker();
  }

  init();
})();
