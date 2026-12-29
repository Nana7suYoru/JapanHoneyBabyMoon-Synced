/* ==========================================================================
   Japan 2027 — ui-assistant.js
   Phase 3: In-App Gemini Voice & Text Assistant (Full 4-Tab Authority)
   - Text prompt OR tap-to-talk Voice recording (MediaRecorder -> Gemini audio)
   - Works in both Windows Firefox and Android Chrome/PWA
   - Optional Read-Aloud voice replies via browser speechSynthesis
   - Structured Preview & Confirm cards across Itinerary, Bookings, Budget,
     Events/Luggage, and Alerts before applying any edit
   - Full Change History Undo + Google Sheet auto-sync
   Zero hardcoded URLs, tokens, API keys, or trip data.
   ========================================================================== */

(function (global) {
  'use strict';

  const TTS_PREF_KEY = 'jhb2027_ai_tts_v1';
  const MAX_RECORD_SEC = 45;

  const runtime = {
    busy: false,
    recording: false,
    recordSec: 0,
    recordTimer: null,
    mediaRecorder: null,
    mediaStream: null,
    audioChunks: [],
    cancelRecording: false,
    lastPrompt: '',
    lastTranscript: '',
    lastReply: '',
    lastModel: '',
    lastError: '',
    proposedEdits: []
  };

  function escapeHtml(str) {
    if (global.App && typeof global.App.escapeHtml === 'function') {
      return global.App.escapeHtml(str);
    }
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function uid(prefix) {
    if (global.App && typeof global.App.uid === 'function') {
      return global.App.uid(prefix);
    }
    return (prefix || 'ai') + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  }

  /* ------------------------------------------------------------------------
     Voice Reply (Text-to-Speech) Helpers
     ------------------------------------------------------------------------ */
  function isTtsEnabled() {
    try {
      const val = localStorage.getItem(TTS_PREF_KEY);
      return val === null ? true : val === '1';
    } catch (_) {
      return true;
    }
  }

  function setTtsEnabled(enabled) {
    try {
      localStorage.setItem(TTS_PREF_KEY, enabled ? '1' : '0');
    } catch (_) {}
  }

  function stopSpeaking() {
    try {
      if (global.speechSynthesis && typeof global.speechSynthesis.cancel === 'function') {
        global.speechSynthesis.cancel();
      }
    } catch (_) {}
  }

  function speakText(text) {
    if (!text || !global.speechSynthesis || typeof global.SpeechSynthesisUtterance === 'undefined') {
      return;
    }
    try {
      stopSpeaking();
      const utter = new global.SpeechSynthesisUtterance(String(text));
      utter.lang = 'en-AU';
      utter.rate = 1.04;
      global.speechSynthesis.speak(utter);
    } catch (_) {}
  }

  /* ------------------------------------------------------------------------
     Voice Recording Helpers (MediaRecorder -> Base64 for Gemini Audio)
     ------------------------------------------------------------------------ */
  function supportsVoiceRecording() {
    return Boolean(
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === 'function' &&
      typeof global.MediaRecorder !== 'undefined'
    );
  }

  function pickAudioMimeType() {
    if (typeof global.MediaRecorder === 'undefined' || typeof global.MediaRecorder.isTypeSupported !== 'function') {
      return '';
    }
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/ogg;codecs=opus',
      'audio/ogg',
      'audio/mp4'
    ];
    for (let i = 0; i < candidates.length; i += 1) {
      if (global.MediaRecorder.isTypeSupported(candidates[i])) {
        return candidates[i];
      }
    }
    return '';
  }

  function cleanupMediaStream() {
    clearInterval(runtime.recordTimer);
    runtime.recordTimer = null;
    if (runtime.mediaStream) {
      try {
        runtime.mediaStream.getTracks().forEach(function (track) { track.stop(); });
      } catch (_) {}
      runtime.mediaStream = null;
    }
    runtime.mediaRecorder = null;
    runtime.recording = false;
    runtime.recordSec = 0;
  }

  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onloadend = function () {
        const res = String(reader.result || '');
        const comma = res.indexOf(',');
        resolve(comma >= 0 ? res.slice(comma + 1) : res);
      };
      reader.onerror = function () {
        reject(new Error('Could not read recorded audio.'));
      };
      reader.readAsDataURL(blob);
    });
  }

  function formatSec(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return m + ':' + String(s).padStart(2, '0');
  }

  function updateVoiceControlsUi() {
    const recBtn = document.getElementById('aiVoiceBtn');
    const cancelBtn = document.getElementById('aiVoiceCancelBtn');
    const submitBtn = document.getElementById('aiSubmitBtn');
    const statusEl = document.getElementById('aiVoiceStatus');
    const syncReady = global.TripSync && global.TripSync.isConfigured && global.TripSync.isConfigured();

    if (recBtn) {
      recBtn.disabled = !syncReady || runtime.busy || !supportsVoiceRecording();
      if (runtime.recording) {
        recBtn.className = 'btn btn-danger btn-sm';
        recBtn.textContent = '⏹️ Send Voice (' + formatSec(runtime.recordSec) + ')';
      } else {
        recBtn.className = 'btn btn-soft btn-sm';
        recBtn.textContent = '🎙️ Speak';
      }
    }
    if (cancelBtn) {
      cancelBtn.classList.toggle('hidden', !runtime.recording);
    }
    if (submitBtn) {
      submitBtn.disabled = !syncReady || runtime.busy || runtime.recording;
    }
    if (statusEl) {
      if (runtime.recording) {
        statusEl.textContent = '🔴 Listening… tap "Send Voice" when finished (max ' + MAX_RECORD_SEC + 's)';
      } else if (!supportsVoiceRecording()) {
        statusEl.textContent = 'Voice recording unavailable in this browser';
      } else {
        statusEl.textContent = navigator.onLine ? 'Online · Text & Voice ready' : 'Offline — requires internet';
      }
    }
  }

  async function startVoiceRecording() {
    if (runtime.busy || runtime.recording) return;
    if (!navigator.onLine) {
      global.App.toast('You are offline — Ask Gemini requires an internet connection.', 'warn');
      return;
    }
    if (!supportsVoiceRecording()) {
      global.App.toast('Microphone recording is not supported in this browser.', 'warn');
      return;
    }

    stopSpeaking();

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = pickAudioMimeType();
      const opts = mimeType ? { mimeType: mimeType, audioBitsPerSecond: 32000 } : {};
      const recorder = new global.MediaRecorder(stream, opts);

      runtime.mediaStream = stream;
      runtime.mediaRecorder = recorder;
      runtime.audioChunks = [];
      runtime.cancelRecording = false;
      runtime.recording = true;
      runtime.recordSec = 0;

      recorder.ondataavailable = function (ev) {
        if (ev.data && ev.data.size > 0) runtime.audioChunks.push(ev.data);
      };

      recorder.onstop = async function () {
        const wasCancelled = runtime.cancelRecording;
        const chunks = runtime.audioChunks.slice();
        const finalMime = (recorder.mimeType || mimeType || 'audio/webm').split(';')[0];
        cleanupMediaStream();
        updateVoiceControlsUi();

        if (wasCancelled || !chunks.length) {
          if (wasCancelled) global.App.toast('Voice recording cancelled.');
          return;
        }

        const blob = new Blob(chunks, { type: finalMime });
        if (blob.size < 400) {
          global.App.toast('Recording was too short. Try speaking a bit longer.', 'warn');
          return;
        }

        try {
          const base64 = await blobToBase64(blob);
          const input = document.getElementById('aiPromptInput');
          const extraNote = input ? input.value.trim() : '';
          await sendToGemini({
            prompt: extraNote,
            audioBase64: base64,
            audioMimeType: finalMime,
            fromVoice: true
          });
        } catch (err) {
          runtime.lastError = err && err.message ? err.message : 'Failed to process voice recording.';
          renderResultArea();
        }
      };

      recorder.start(250);
      updateVoiceControlsUi();

      runtime.recordTimer = setInterval(function () {
        runtime.recordSec += 1;
        updateVoiceControlsUi();
        if (runtime.recordSec >= MAX_RECORD_SEC) {
          stopVoiceRecording(false);
        }
      }, 1000);
    } catch (err) {
      cleanupMediaStream();
      updateVoiceControlsUi();
      const msg = err && err.name === 'NotAllowedError'
        ? 'Microphone permission was denied. Allow mic access in browser settings.'
        : (err && err.message ? err.message : 'Could not access microphone.');
      global.App.toast(msg, 'error');
    }
  }

  function stopVoiceRecording(cancel) {
    runtime.cancelRecording = Boolean(cancel);
    if (runtime.mediaRecorder && runtime.mediaRecorder.state !== 'inactive') {
      try {
        runtime.mediaRecorder.stop();
        return;
      } catch (_) {}
    }
    cleanupMediaStream();
    updateVoiceControlsUi();
  }

  /* ------------------------------------------------------------------------
     Build Compact Context Snapshot Across ALL 4 Tabs + Alerts
     (Strips heavy photo/PDF attachments so requests stay fast)
     ------------------------------------------------------------------------ */
  function buildCompactContext(state) {
    const st = state || {};

    const days = Array.isArray(st.days)
      ? st.days.map(function (d, idx) {
          const dayNum = d && d.day != null ? d.day : (idx + 1);
          const stops = Array.isArray(d && d.stops)
            ? d.stops.map(function (s) {
                return {
                  id: s.id || '',
                  time: s.time || '',
                  title: s.title || s.name || '',
                  category: s.category || '',
                  done: Boolean(s.done),
                  notes: String(s.notes || '').slice(0, 120)
                };
              })
            : [];
          return {
            day: dayNum,
            date: (d && d.date) || '',
            title: (d && d.title) || '',
            location: (d && (d.location || d.city)) || '',
            stops: stops
          };
        })
      : [];

    const hotels = Array.isArray(st.hotels)
      ? st.hotels.map(function (h) {
          return {
            name: h.name || h.title || '',
            city: h.city || '',
            checkIn: h.checkIn || h.dates || '',
            checkOut: h.checkOut || '',
            confirmation: h.confirmation || h.ref || '',
            status: h.status || '',
            notes: String(h.notes || '').slice(0, 100)
          };
        })
      : [];

    const flights = Array.isArray(st.flights)
      ? st.flights.map(function (f) {
          return {
            code: f.code || f.flightNo || f.number || '',
            route: f.route || [f.from || f.depAirport, f.to || f.arrAirport].filter(Boolean).join('-'),
            date: f.date || '',
            depTime: f.depTime || '',
            arrTime: f.arrTime || '',
            seat: f.seat || '',
            meal: f.meal || '',
            notes: String(f.notes || '').slice(0, 90)
          };
        })
      : [];

    const rails = Array.isArray(st.rails)
      ? st.rails.map(function (r) {
          return {
            name: r.name || r.title || r.train || '',
            date: r.date || '',
            depTime: r.depTime || '',
            arrTime: r.arrTime || '',
            seat: r.seat || '',
            status: r.status || '',
            notes: String(r.notes || '').slice(0, 90)
          };
        })
      : [];

    const budgetItems = Array.isArray(st.budgetItems)
      ? st.budgetItems.map(function (b) {
          return {
            name: b.name || '',
            category: b.category || '',
            status: b.status || (b.paid ? 'Prepaid' : 'Unpaid'),
            amount: b.amount,
            currency: b.currency || ''
          };
        })
      : [];

    const onTripExpenses = Array.isArray(st.onTripExpenses)
      ? st.onTripExpenses.slice(-20).map(function (ex) {
          return {
            id: ex.id || '',
            date: ex.date || '',
            item: ex.item || ex.title || '',
            category: ex.category || '',
            amount: ex.amount,
            currency: ex.currency || 'JPY'
          };
        })
      : [];

    const events = Array.isArray(st.events)
      ? st.events.map(function (ev) {
          return {
            id: ev.id || '',
            name: ev.name || ev.title || '',
            city: ev.city || ev.cityDates || '',
            runDates: ev.runDates || ev.dates || '',
            venue: ev.venue || '',
            status: ev.status || '',
            notes: String(ev.notes || '').slice(0, 120)
          };
        })
      : [];

    const lugList = (st.luggageData && Array.isArray(st.luggageData.checklist))
      ? st.luggageData.checklist.map(function (it, idx) {
          const id = (it && it.id) ? String(it.id) : String(idx);
          const text = typeof it === 'string' ? it : (it.text || it.label || it.title || '');
          const checked = Boolean(st.takkyubinChecks && st.takkyubinChecks[id]);
          return { id: id, text: text, checked: checked };
        })
      : [];

    const alerts = Array.isArray(st.alerts)
      ? st.alerts.map(function (al) {
          return {
            id: al.id || '',
            date: al.date || al.dueDate || '',
            title: al.title || al.label || '',
            done: Boolean(al.done || al.checked)
          };
        })
      : [];

    return {
      meta: st.meta || st.trip || {},
      exchangeRateJpyToAud: st.exchangeRateJpyToAud || st.fxRate || null,
      days: days,
      hotels: hotels,
      flights: flights,
      rails: rails,
      budgetItems: budgetItems,
      onTripExpenses: onTripExpenses,
      events: events,
      luggageChecklist: lugList,
      alerts: alerts
    };
  }

  /* ------------------------------------------------------------------------
     Structured Edit Preview Helpers
     ------------------------------------------------------------------------ */
  function getOpMeta(op) {
    const map = {
      add_stop: { badge: '+ Add Stop', tone: 'status-confirmed' },
      update_stop: { badge: '✏️ Update Stop', tone: 'pill-indigo' },
      delete_stop: { badge: '🗑️ Delete Stop', tone: 'status-urgent' },
      move_stop: { badge: '↔️ Move Stop', tone: 'pill-sky' },
      update_day: { badge: '🗓️ Update Day', tone: 'pill-indigo' },
      update_hotel: { badge: '🏨 Update Hotel', tone: 'pill-indigo' },
      update_flight: { badge: '✈️ Update Flight', tone: 'pill-indigo' },
      update_rail: { badge: '🚆 Update Rail/Bus', tone: 'pill-indigo' },
      set_map_link: { badge: '📍 Set Map Link', tone: 'pill-sky' },
      add_expense: { badge: '💴 Log Expense', tone: 'status-confirmed' },
      delete_expense: { badge: '🗑️ Delete Expense', tone: 'status-urgent' },
      add_budget_item: { badge: '+ Budget Item', tone: 'status-confirmed' },
      update_budget_item: { badge: '💳 Update Budget', tone: 'pill-indigo' },
      set_fx_rate: { badge: '💱 Set FX Rate', tone: 'pill-sky' },
      add_event: { badge: '+ Add Event', tone: 'status-confirmed' },
      update_event: { badge: '✏️ Update Event', tone: 'pill-indigo' },
      delete_event: { badge: '🗑️ Delete Event', tone: 'status-urgent' },
      add_luggage_item: { badge: '🧳 Add Luggage Task', tone: 'status-confirmed' },
      toggle_luggage_item: { badge: '🧳 Luggage Check', tone: 'pill-sky' },
      add_alert: { badge: '🔔 Add Alert', tone: 'status-pending' },
      toggle_alert: { badge: '✓ Toggle Alert', tone: 'pill-sky' },
      delete_alert: { badge: '🗑️ Delete Alert', tone: 'status-urgent' }
    };
    return map[op] || { badge: op || 'Edit', tone: 'pill-gray' };
  }

  function formatPatchLines(patch) {
    if (!patch || typeof patch !== 'object') return [];
    return Object.keys(patch).map(function (k) {
      return k + ' → ' + String(patch[k]);
    });
  }

  function describeEditDetails(ed) {
    if (!ed || typeof ed !== 'object') return '';
    const lines = [];
    if (ed.op === 'add_stop' && ed.stop) {
      lines.push('Day ' + (ed.day || '?') + ' · ' + [ed.stop.time, ed.stop.title].filter(Boolean).join(' — '));
      if (ed.stop.notes) lines.push('Notes: ' + ed.stop.notes);
    } else if (ed.op === 'update_stop') {
      lines.push('Day ' + (ed.day || '?') + ' · ' + (ed.matchTitle || ed.stopId || 'Stop'));
      lines.push.apply(lines, formatPatchLines(ed.patch));
    } else if (ed.op === 'delete_stop') {
      lines.push('Day ' + (ed.day || '?') + ' · Remove: ' + (ed.matchTitle || ed.stopId || 'Stop'));
    } else if (ed.op === 'move_stop') {
      lines.push('Move "' + (ed.matchTitle || ed.stopId || 'Stop') + '" from Day ' + ed.fromDay + ' → Day ' + ed.toDay + (ed.newTime ? (' (' + ed.newTime + ')') : ''));
    } else if (ed.op === 'update_day') {
      lines.push('Day ' + (ed.day || '?'));
      lines.push.apply(lines, formatPatchLines(ed.patch));
    } else if (ed.op === 'update_hotel') {
      lines.push('Hotel: ' + (ed.matchName || 'Hotel'));
      lines.push.apply(lines, formatPatchLines(ed.patch));
    } else if (ed.op === 'update_flight') {
      lines.push('Flight: ' + (ed.matchCode || 'Flight'));
      lines.push.apply(lines, formatPatchLines(ed.patch));
    } else if (ed.op === 'update_rail') {
      lines.push('Rail/Bus: ' + (ed.matchName || 'Rail'));
      lines.push.apply(lines, formatPatchLines(ed.patch));
    } else if (ed.op === 'set_map_link') {
      lines.push((ed.key || 'Place') + ' → ' + (ed.url || ''));
    } else if (ed.op === 'add_expense' && ed.expense) {
      lines.push([ed.expense.date || '', ed.expense.item || 'Expense', (ed.expense.currency || 'JPY') + ' ' + Number(ed.expense.amount || 0).toLocaleString()].filter(Boolean).join(' · '));
      if (ed.expense.notes) lines.push(ed.expense.notes);
    } else if (ed.op === 'delete_expense') {
      lines.push('Remove expense: ' + (ed.matchItem || ed.expenseId || 'Expense'));
    } else if (ed.op === 'add_budget_item' && ed.item) {
      lines.push([ed.item.name, (ed.item.currency || 'JPY') + ' ' + Number(ed.item.amount || 0).toLocaleString(), ed.item.status].filter(Boolean).join(' · '));
    } else if (ed.op === 'update_budget_item') {
      lines.push('Budget item: ' + (ed.matchName || 'Item'));
      lines.push.apply(lines, formatPatchLines(ed.patch));
    } else if (ed.op === 'set_fx_rate') {
      lines.push('Exchange rate → ¥' + ed.rate + ' per AUD');
    } else if (ed.op === 'add_event' && ed.event) {
      lines.push([ed.event.name, ed.event.city, ed.event.status].filter(Boolean).join(' · '));
      if (ed.event.notes) lines.push('Notes: ' + ed.event.notes);
    } else if (ed.op === 'update_event') {
      lines.push('Event: ' + (ed.matchName || ed.eventId || 'Event'));
      lines.push.apply(lines, formatPatchLines(ed.patch));
    } else if (ed.op === 'delete_event') {
      lines.push('Remove event: ' + (ed.matchName || ed.eventId || 'Event'));
    } else if (ed.op === 'add_luggage_item') {
      lines.push(ed.text || 'Checklist item');
      if (ed.sub) lines.push(ed.sub);
    } else if (ed.op === 'toggle_luggage_item') {
      lines.push((ed.matchText || 'Item') + ' → ' + (ed.checked ? 'Checked ✓' : 'Unchecked'));
    } else if (ed.op === 'add_alert' && ed.alert) {
      lines.push([ed.alert.date || 'TBD', ed.alert.title].filter(Boolean).join(' · '));
      if (ed.alert.notes) lines.push(ed.alert.notes);
    } else if (ed.op === 'toggle_alert') {
      lines.push('Alert: ' + (ed.matchTitle || ed.alertId || 'Alert') + ' → ' + (ed.done ? 'Done ✓' : 'Open'));
    } else if (ed.op === 'delete_alert') {
      lines.push('Remove alert: ' + (ed.matchTitle || ed.alertId || 'Alert'));
    }
    return lines.join('\n');
  }

  /* ------------------------------------------------------------------------
     Apply Approved Edits Across All 4 Tabs + Alerts
     ------------------------------------------------------------------------ */
  function findDayObj(state, dayNum) {
    if (!Array.isArray(state.days)) return null;
    const n = Number(dayNum);
    return (
      state.days.find(function (d, idx) {
        const dn = d && d.day != null ? Number(d.day) : (idx + 1);
        return dn === n;
      }) || null
    );
  }

  function findStopIndex(stops, stopId, matchTitle) {
    if (!Array.isArray(stops)) return -1;
    if (stopId) {
      const byId = stops.findIndex(function (s) { return s && String(s.id) === String(stopId); });
      if (byId >= 0) return byId;
    }
    const target = String(matchTitle || '').trim().toLowerCase();
    if (!target) return -1;
    const exact = stops.findIndex(function (s) {
      return s && String(s.title || s.name || '').trim().toLowerCase() === target;
    });
    if (exact >= 0) return exact;
    return stops.findIndex(function (s) {
      return s && String(s.title || s.name || '').toLowerCase().indexOf(target) !== -1;
    });
  }

  function findByText(arr, fields, query) {
    if (!Array.isArray(arr)) return -1;
    const q = String(query || '').trim().toLowerCase();
    if (!q) return -1;
    const exact = arr.findIndex(function (item) {
      if (!item || typeof item !== 'object') return false;
      return fields.some(function (f) {
        return String(item[f] || '').trim().toLowerCase() === q;
      });
    });
    if (exact >= 0) return exact;
    return arr.findIndex(function (item) {
      if (!item || typeof item !== 'object') return false;
      return fields.some(function (f) {
        return String(item[f] || '').toLowerCase().indexOf(q) !== -1;
      });
    });
  }

  function applySingleEdit(state, ed) {
    if (!ed || !ed.op) return false;

    /* --- TAB 1: ITINERARY --- */
    if (ed.op === 'add_stop' && ed.stop) {
      const dayObj = findDayObj(state, ed.day);
      if (!dayObj) return false;
      if (!Array.isArray(dayObj.stops)) dayObj.stops = [];
      const stop = {
        id: uid('stop'),
        title: String(ed.stop.title || 'New Stop').trim(),
        time: String(ed.stop.time || '').trim(),
        category: String(ed.stop.category || 'Activity').trim(),
        notes: String(ed.stop.notes || '').trim(),
        urgent: Boolean(ed.stop.urgent),
        done: false
      };
      if (ed.stop.mapUrl) stop.mapUrl = String(ed.stop.mapUrl).trim();
      if (Number.isFinite(Number(ed.stop.lat)) && Number.isFinite(Number(ed.stop.lng))) {
        stop.lat = Number(ed.stop.lat);
        stop.lng = Number(ed.stop.lng);
      }
      dayObj.stops.push(stop);
      return true;
    }

    if (ed.op === 'update_stop' && ed.patch) {
      const dayObj = findDayObj(state, ed.day);
      if (!dayObj || !Array.isArray(dayObj.stops)) return false;
      const idx = findStopIndex(dayObj.stops, ed.stopId, ed.matchTitle);
      if (idx < 0) return false;
      const target = dayObj.stops[idx];
      ['title', 'time', 'notes', 'category', 'mapUrl'].forEach(function (k) {
        if (ed.patch[k] != null) target[k] = String(ed.patch[k]);
      });
      if (typeof ed.patch.done === 'boolean') target.done = ed.patch.done;
      if (typeof ed.patch.urgent === 'boolean') target.urgent = ed.patch.urgent;
      return true;
    }

    if (ed.op === 'delete_stop') {
      const dayObj = findDayObj(state, ed.day);
      if (!dayObj || !Array.isArray(dayObj.stops)) return false;
      const idx = findStopIndex(dayObj.stops, ed.stopId, ed.matchTitle);
      if (idx < 0) return false;
      dayObj.stops.splice(idx, 1);
      return true;
    }

    if (ed.op === 'move_stop') {
      const fromDay = findDayObj(state, ed.fromDay);
      const toDay = findDayObj(state, ed.toDay);
      if (!fromDay || !toDay || !Array.isArray(fromDay.stops)) return false;
      const idx = findStopIndex(fromDay.stops, ed.stopId, ed.matchTitle);
      if (idx < 0) return false;
      const moved = fromDay.stops.splice(idx, 1)[0];
      if (ed.newTime) moved.time = String(ed.newTime).trim();
      if (!Array.isArray(toDay.stops)) toDay.stops = [];
      toDay.stops.push(moved);
      return true;
    }

    if (ed.op === 'update_day' && ed.patch) {
      const dayObj = findDayObj(state, ed.day);
      if (!dayObj) return false;
      ['title', 'location', 'notes'].forEach(function (k) {
        if (ed.patch[k] != null) dayObj[k] = String(ed.patch[k]);
      });
      return true;
    }

    /* --- TAB 2: BOOKINGS --- */
    if (ed.op === 'update_hotel' && ed.patch) {
      const idx = findByText(state.hotels, ['name', 'title', 'city'], ed.matchName);
      if (idx < 0) return false;
      const h = state.hotels[idx];
      ['confirmation', 'ref', 'status', 'checkIn', 'checkOut', 'notes', 'mapUrl', 'address', 'breakfast'].forEach(function (k) {
        if (ed.patch[k] != null) h[k] = String(ed.patch[k]);
      });
      return true;
    }

    if (ed.op === 'update_flight' && ed.patch) {
      const idx = findByText(state.flights, ['code', 'flightNo', 'number', 'route'], ed.matchCode);
      if (idx < 0) return false;
      const f = state.flights[idx];
      ['depTime', 'arrTime', 'seat', 'meal', 'confirmation', 'ref', 'status', 'notes'].forEach(function (k) {
        if (ed.patch[k] != null) f[k] = String(ed.patch[k]);
      });
      return true;
    }

    if (ed.op === 'update_rail' && ed.patch) {
      const idx = findByText(state.rails, ['name', 'title', 'train', 'route'], ed.matchName);
      if (idx < 0) return false;
      const r = state.rails[idx];
      ['date', 'depTime', 'arrTime', 'seat', 'confirmation', 'ref', 'status', 'notes'].forEach(function (k) {
        if (ed.patch[k] != null) r[k] = String(ed.patch[k]);
      });
      return true;
    }

    if (ed.op === 'set_map_link' && ed.key && ed.url) {
      if (!state.customMapLinks || typeof state.customMapLinks !== 'object') state.customMapLinks = {};
      state.customMapLinks[String(ed.key).trim()] = String(ed.url).trim();
      return true;
    }

    /* --- TAB 3: BUDGET --- */
    if (ed.op === 'add_expense' && ed.expense) {
      if (!Array.isArray(state.onTripExpenses)) state.onTripExpenses = [];
      const amount = Number(ed.expense.amount || 0);
      if (!Number.isFinite(amount) || amount <= 0) return false;
      state.onTripExpenses.push({
        id: uid('exp'),
        date: String(ed.expense.date || new Date().toISOString().slice(0, 10)).trim(),
        item: String(ed.expense.item || 'Expense').trim(),
        category: String(ed.expense.category || 'Food').trim(),
        amount: amount,
        currency: String(ed.expense.currency || 'JPY').toUpperCase(),
        notes: String(ed.expense.notes || '').trim()
      });
      return true;
    }

    if (ed.op === 'delete_expense') {
      if (!Array.isArray(state.onTripExpenses)) return false;
      let idx = -1;
      if (ed.expenseId) {
        idx = state.onTripExpenses.findIndex(function (x) { return x && String(x.id) === String(ed.expenseId); });
      }
      if (idx < 0) idx = findByText(state.onTripExpenses, ['item', 'title', 'name'], ed.matchItem);
      if (idx < 0) return false;
      state.onTripExpenses.splice(idx, 1);
      return true;
    }

    if (ed.op === 'add_budget_item' && ed.item) {
      if (!Array.isArray(state.budgetItems)) state.budgetItems = [];
      const stStr = String(ed.item.status || 'Pay on Arrival').trim();
      state.budgetItems.push({
        id: uid('bgt'),
        name: String(ed.item.name || 'Budget Item').trim(),
        category: String(ed.item.category || 'Activities').trim(),
        amount: Number(ed.item.amount || 0),
        currency: String(ed.item.currency || 'JPY').toUpperCase(),
        status: stStr,
        paid: typeof ed.item.paid === 'boolean' ? ed.item.paid : /prepaid|paid/i.test(stStr),
        notes: String(ed.item.notes || '').trim()
      });
      return true;
    }

    if (ed.op === 'update_budget_item' && ed.patch) {
      const idx = findByText(state.budgetItems, ['name', 'title'], ed.matchName);
      if (idx < 0) return false;
      const item = state.budgetItems[idx];
      if (ed.patch.status != null) item.status = String(ed.patch.status);
      if (typeof ed.patch.paid === 'boolean') item.paid = ed.patch.paid;
      else if (ed.patch.status != null) item.paid = /prepaid|paid/i.test(String(ed.patch.status));
      if (ed.patch.amount != null && Number.isFinite(Number(ed.patch.amount))) item.amount = Number(ed.patch.amount);
      if (ed.patch.currency != null) item.currency = String(ed.patch.currency).toUpperCase();
      if (ed.patch.notes != null) item.notes = String(ed.patch.notes);
      return true;
    }

    if (ed.op === 'set_fx_rate') {
      const r = Number(ed.rate);
      if (!Number.isFinite(r) || r <= 0) return false;
      state.exchangeRateJpyToAud = r;
      if ('fxRate' in state) state.fxRate = r;
      return true;
    }

    /* --- TAB 4: EVENTS & LUGGAGE --- */
    if (ed.op === 'add_event' && ed.event) {
      if (!Array.isArray(state.events)) state.events = [];
      state.events.push({
        id: uid('ev'),
        name: String(ed.event.name || 'New Event').trim(),
        city: String(ed.event.city || 'Tokyo').trim(),
        cityDates: String(ed.event.city || 'Tokyo').trim(),
        category: String(ed.event.category || 'Pop-Up / Event').trim(),
        runDates: String(ed.event.runDates || '').trim(),
        venue: String(ed.event.venue || '').trim(),
        booking: String(ed.event.booking || '').trim(),
        status: String(ed.event.status || 'Optional').trim(),
        notes: String(ed.event.notes || '').trim(),
        url: String(ed.event.url || '').trim()
      });
      return true;
    }

    if (ed.op === 'update_event' && ed.patch) {
      if (!Array.isArray(state.events)) return false;
      let idx = -1;
      if (ed.eventId) {
        idx = state.events.findIndex(function (x) { return x && String(x.id) === String(ed.eventId); });
      }
      if (idx < 0) idx = findByText(state.events, ['name', 'title'], ed.matchName);
      if (idx < 0) return false;
      const ev = state.events[idx];
      ['status', 'notes', 'runDates', 'venue', 'booking', 'url', 'city'].forEach(function (k) {
        if (ed.patch[k] != null) ev[k] = String(ed.patch[k]);
      });
      return true;
    }

    if (ed.op === 'delete_event') {
      if (!Array.isArray(state.events)) return false;
      let idx = -1;
      if (ed.eventId) {
        idx = state.events.findIndex(function (x) { return x && String(x.id) === String(ed.eventId); });
      }
      if (idx < 0) idx = findByText(state.events, ['name', 'title'], ed.matchName);
      if (idx < 0) return false;
      state.events.splice(idx, 1);
      return true;
    }

    if (ed.op === 'add_luggage_item' && ed.text) {
      if (!state.luggageData || typeof state.luggageData !== 'object') state.luggageData = {};
      if (!Array.isArray(state.luggageData.checklist)) state.luggageData.checklist = [];
      state.luggageData.checklist.push({
        id: uid('lug'),
        text: String(ed.text).trim(),
        sub: String(ed.sub || '').trim()
      });
      return true;
    }

    if (ed.op === 'toggle_luggage_item') {
      const list = state.luggageData && Array.isArray(state.luggageData.checklist) ? state.luggageData.checklist : [];
      const q = String(ed.matchText || '').trim().toLowerCase();
      if (!q || !list.length) return false;
      let matchedId = null;
      for (let i = 0; i < list.length; i += 1) {
        const it = list[i];
        const txt = (typeof it === 'string' ? it : (it && (it.text || it.label || it.title))) || '';
        if (txt.toLowerCase().indexOf(q) !== -1) {
          matchedId = (it && it.id) ? String(it.id) : String(i);
          break;
        }
      }
      if (matchedId === null) return false;
      if (!state.takkyubinChecks || typeof state.takkyubinChecks !== 'object') state.takkyubinChecks = {};
      state.takkyubinChecks[matchedId] = Boolean(ed.checked);
      return true;
    }

    /* --- TOP-BAR ALERTS --- */
    if (ed.op === 'add_alert' && ed.alert) {
      if (!Array.isArray(state.alerts)) state.alerts = [];
      state.alerts.push({
        id: uid('al'),
        title: String(ed.alert.title || 'Reminder').trim(),
        date: String(ed.alert.date || '').trim(),
        notes: String(ed.alert.notes || '').trim(),
        urgent: Boolean(ed.alert.urgent),
        done: false
      });
      return true;
    }

    if (ed.op === 'toggle_alert') {
      if (!Array.isArray(state.alerts)) return false;
      let idx = -1;
      if (ed.alertId) {
        idx = state.alerts.findIndex(function (x) { return x && String(x.id) === String(ed.alertId); });
      }
      if (idx < 0) idx = findByText(state.alerts, ['title', 'label', 'text'], ed.matchTitle);
      if (idx < 0) return false;
      const al = state.alerts[idx];
      al.done = Boolean(ed.done);
      if ('checked' in al) al.checked = al.done;
      return true;
    }

    if (ed.op === 'delete_alert') {
      if (!Array.isArray(state.alerts)) return false;
      let idx = -1;
      if (ed.alertId) {
        idx = state.alerts.findIndex(function (x) { return x && String(x.id) === String(ed.alertId); });
      }
      if (idx < 0) idx = findByText(state.alerts, ['title', 'label', 'text'], ed.matchTitle);
      if (idx < 0) return false;
      state.alerts.splice(idx, 1);
      return true;
    }

    return false;
  }

  /* ------------------------------------------------------------------------
     Send Request (Text or Voice) & Render Preview Cards
     ------------------------------------------------------------------------ */
  async function sendToGemini(req) {
    const state = global.App && global.App.getState ? global.App.getState() : null;
    if (!state) return;

    runtime.busy = true;
    runtime.lastError = '';
    runtime.lastReply = '';
    runtime.lastTranscript = '';
    runtime.proposedEdits = [];
    if (req.prompt) runtime.lastPrompt = req.prompt;
    updateVoiceControlsUi();
    renderResultArea();

    try {
      const context = buildCompactContext(state);
      const res = await global.TripSync.askGemini({
        prompt: req.prompt || '',
        audioBase64: req.audioBase64 || '',
        audioMimeType: req.audioMimeType || '',
        context: context
      });

      runtime.lastTranscript = res.transcript || '';
      runtime.lastReply = res.reply || 'Done.';
      runtime.lastModel = res.model || '';
      runtime.proposedEdits = Array.isArray(res.edits) ? res.edits : [];

      if (runtime.lastTranscript) {
        runtime.lastPrompt = runtime.lastTranscript;
      }

      if (isTtsEnabled() && (req.fromVoice || runtime.proposedEdits.length === 0)) {
        speakText(runtime.lastReply);
      }
    } catch (err) {
      runtime.lastError = err && err.message ? err.message : 'Gemini request failed.';
    } finally {
      runtime.busy = false;
      updateVoiceControlsUi();
      renderResultArea();
    }
  }

  function renderResultArea() {
    const host = document.getElementById('aiResultHost');
    if (!host) return;

    if (runtime.busy) {
      host.innerHTML =
        '<div class="card card-pad" style="text-align:center;">' +
          '<div style="font-weight:700;">✨ Thinking…</div>' +
          '<div class="small muted" style="margin-top:4px;">Sending securely via your Apps Script bridge</div>' +
        '</div>';
      return;
    }

    if (runtime.lastError) {
      host.innerHTML =
        '<div class="stop-callout is-allergy">⚠️ ' + escapeHtml(runtime.lastError) + '</div>';
      return;
    }

    if (!runtime.lastReply && !runtime.proposedEdits.length) {
      host.innerHTML = '';
      return;
    }

    let editsHtml = '';
    if (runtime.proposedEdits.length) {
      const cards = runtime.proposedEdits.map(function (ed, idx) {
        const meta = getOpMeta(ed.op);
        const detail = describeEditDetails(ed);
        return (
          '<label class="card card-pad" style="display:flex;gap:10px;align-items:flex-start;cursor:pointer;margin-bottom:8px;">' +
            '<input type="checkbox" data-ai-edit-idx="' + idx + '" checked style="width:18px;height:18px;margin-top:2px;accent-color:var(--indigo);flex-shrink:0;" />' +
            '<div style="min-width:0;flex:1 1 auto;">' +
              '<div class="row-between" style="gap:8px;margin-bottom:4px;">' +
                '<span style="font-weight:700;font-size:0.88rem;">' + escapeHtml(ed.summary || meta.badge) + '</span>' +
                '<span class="pill ' + meta.tone + '">' + escapeHtml(meta.badge) + '</span>' +
              '</div>' +
              (detail ? '<div class="small muted" style="white-space:pre-line;">' + escapeHtml(detail) + '</div>' : '') +
            '</div>' +
          '</label>'
        );
      }).join('');

      editsHtml =
        '<div class="section-title" style="margin-top:12px;">' +
          '<span>📋 Preview &amp; Confirm Changes</span>' +
          '<span class="pill pill-indigo">' + runtime.proposedEdits.length + ' proposed</span>' +
        '</div>' +
        '<div>' + cards + '</div>' +
        '<div class="row-wrap" style="margin-top:10px;">' +
          '<button type="button" id="aiApplyBtn" class="btn btn-primary btn-sm">✅ Apply Selected Changes</button>' +
          '<button type="button" id="aiDiscardBtn" class="btn btn-secondary btn-sm">Dismiss</button>' +
        '</div>';
    }

    const transcriptHtml = runtime.lastTranscript
      ? '<div class="small muted" style="margin-bottom:8px;padding-bottom:8px;border-bottom:1px dashed var(--border);">🎙️ <strong>Heard:</strong> “' + escapeHtml(runtime.lastTranscript) + '”</div>'
      : '';

    host.innerHTML =
      '<div class="card card-pad">' +
        '<div class="row-between" style="margin-bottom:6px;gap:8px;">' +
          '<span style="font-weight:700;font-size:0.88rem;">✨ Gemini Response</span>' +
          '<div class="row" style="gap:6px;">' +
            '<button type="button" id="aiReplayTtsBtn" class="btn btn-secondary btn-xs" title="Read response aloud">🔊</button>' +
            (runtime.lastModel ? '<span class="pill pill-gray mono">' + escapeHtml(runtime.lastModel) + '</span>' : '') +
          '</div>' +
        '</div>' +
        transcriptHtml +
        '<div style="font-size:0.88rem;white-space:pre-line;">' + escapeHtml(runtime.lastReply) + '</div>' +
      '</div>' +
      editsHtml;

    const replayBtn = document.getElementById('aiReplayTtsBtn');
    if (replayBtn) {
      replayBtn.addEventListener('click', function () {
        speakText(runtime.lastReply);
      });
    }

    const applyBtn = document.getElementById('aiApplyBtn');
    if (applyBtn) applyBtn.addEventListener('click', handleApplyEdits);

    const discardBtn = document.getElementById('aiDiscardBtn');
    if (discardBtn) {
      discardBtn.addEventListener('click', function () {
        runtime.proposedEdits = [];
        renderResultArea();
      });
    }
  }

  function handleApplyEdits() {
    const state = global.App && global.App.getState ? global.App.getState() : null;
    if (!state) return;

    const checkedIndices = [];
    document.querySelectorAll('[data-ai-edit-idx]').forEach(function (cb) {
      if (cb.checked) checkedIndices.push(Number(cb.getAttribute('data-ai-edit-idx')));
    });

    if (!checkedIndices.length) {
      global.App.toast('Select at least one change to apply.', 'warn');
      return;
    }

    let appliedCount = 0;
    let failedCount = 0;
    checkedIndices.forEach(function (idx) {
      const ed = runtime.proposedEdits[idx];
      if (applySingleEdit(state, ed)) appliedCount += 1;
      else failedCount += 1;
    });

    if (appliedCount === 0) {
      global.App.toast('Could not match target items in your trip state. Try naming the item more specifically.', 'warn');
      return;
    }

    const label = 'Gemini: ' + (runtime.lastPrompt || 'voice/text edit').slice(0, 40);
    if (!global.App.saveState({ changeLabel: label })) {
      global.App.toast('Could not save edits (browser storage quota exceeded).', 'error');
      return;
    }

    runtime.proposedEdits = [];
    stopSpeaking();
    if (typeof global.App.refreshAll === 'function') {
      global.App.refreshAll();
    }
    global.App.closeModal();

    const msg =
      'Applied ' + appliedCount + ' Gemini edit' + (appliedCount === 1 ? '' : 's') +
      (failedCount ? ' (' + failedCount + ' skipped — target not found)' : '') + '.';
    global.App.toastUndo(msg);
  }

  async function handleAskSubmit(e) {
    e.preventDefault();
    if (runtime.busy || runtime.recording) return;

    const input = document.getElementById('aiPromptInput');
    const prompt = input ? input.value.trim() : '';
    if (!prompt) {
      global.App.toast('Type a request or tap 🎙️ Speak.', 'warn');
      return;
    }
    if (!navigator.onLine) {
      global.App.toast('You are offline — Ask Gemini requires an internet connection.', 'warn');
      return;
    }
    await sendToGemini({ prompt: prompt, fromVoice: false });
  }

  function openModal() {
    if (!global.App || typeof global.App.openModal !== 'function') return;

    const syncReady = global.TripSync && typeof global.TripSync.isConfigured === 'function' && global.TripSync.isConfigured();

    const setupBanner = !syncReady
      ? '<div class="stop-callout is-allergy" style="margin-bottom:12px;">' +
          '<strong>Google Sheet Sync not configured yet.</strong> Ask Gemini routes securely through your private Apps Script Web App URL &amp; <code>SYNC_TOKEN</code>.' +
          '<div style="margin-top:8px;"><button type="button" id="aiGoSyncBtn" class="btn btn-primary btn-xs">⚙️ Open PWA / Sync Settings</button></div>' +
        '</div>'
      : '';

    const bodyHtml =
      setupBanner +
      '<form id="aiPromptForm" class="form-grid" novalidate>' +
        '<div class="field">' +
          '<label class="field-label" for="aiPromptInput">Type or tap 🎙️ Speak to update any tab (Itinerary, Bookings, Budget, Events &amp; Alerts)</label>' +
          '<textarea id="aiPromptInput" class="textarea" rows="3" placeholder="e.g. Move Akihabara shopping to Day 14, log ¥3,200 lunch, update Gajoen notes, or ask a question…">' + escapeHtml(runtime.lastPrompt) + '</textarea>' +
        '</div>' +
        '<div class="row-wrap" style="align-items:center;">' +
          '<button type="button" id="aiVoiceBtn" class="btn btn-soft btn-sm"' + (!syncReady || !supportsVoiceRecording() ? ' disabled' : '') + '>🎙️ Speak</button>' +
          '<button type="button" id="aiVoiceCancelBtn" class="btn btn-secondary btn-sm hidden">Cancel</button>' +
          '<button type="submit" id="aiSubmitBtn" class="btn btn-primary btn-sm"' + (!syncReady ? ' disabled' : '') + '>✨ Send Text</button>' +
          '<label class="check-row" style="margin-left:auto;font-size:0.78rem;">' +
            '<input type="checkbox" id="aiTtsToggle"' + (isTtsEnabled() ? ' checked' : '') + ' />' +
            '<span>🔊 Read replies aloud</span>' +
          '</label>' +
        '</div>' +
        '<div id="aiVoiceStatus" class="small muted"></div>' +
        '<div class="filter-chips">' +
          '<button type="button" class="filter-chip" data-ai-sample="Log a ¥3,200 lunch expense for today under Food">💴 Log expense</button>' +
          '<button type="button" class="filter-chip" data-ai-sample="Add a stop on Day 13 at 15:00 for Akihabara shopping">📍 Add stop</button>' +
          '<button type="button" class="filter-chip" data-ai-sample="Add a note to Hotel Gajoen Tokyo: Special arrangements confirmed">🏨 Hotel note</button>' +
          '<button type="button" class="filter-chip" data-ai-sample="Summarize our confirmed schedule for Day 13">🗓️ Summarize Day 13</button>' +
        '</div>' +
      '</form>' +
      '<div id="aiResultHost" style="margin-top:14px;"></div>';

    const footHtml =
      '<button type="button" class="btn btn-secondary btn-sm" data-modal-close="1">Close</button>';

    global.App.openModal({
      title: '✨ Ask Gemini (Voice & Text)',
      size: 'lg',
      bodyHtml: bodyHtml,
      footHtml: footHtml,
      onOpen: function () {
        const goSyncBtn = document.getElementById('aiGoSyncBtn');
        if (goSyncBtn) {
          goSyncBtn.addEventListener('click', function () {
            global.App.closeModal();
            global.App.switchTab('sync');
          });
        }

        const form = document.getElementById('aiPromptForm');
        if (form) form.addEventListener('submit', handleAskSubmit);

        const voiceBtn = document.getElementById('aiVoiceBtn');
        if (voiceBtn) {
          voiceBtn.addEventListener('click', function () {
            if (runtime.recording) stopVoiceRecording(false);
            else startVoiceRecording();
          });
        }

        const cancelBtn = document.getElementById('aiVoiceCancelBtn');
        if (cancelBtn) {
          cancelBtn.addEventListener('click', function () {
            stopVoiceRecording(true);
          });
        }

        const ttsToggle = document.getElementById('aiTtsToggle');
        if (ttsToggle) {
          ttsToggle.addEventListener('change', function () {
            setTtsEnabled(Boolean(ttsToggle.checked));
            if (!ttsToggle.checked) stopSpeaking();
          });
        }

        const input = document.getElementById('aiPromptInput');
        document.querySelectorAll('[data-ai-sample]').forEach(function (chip) {
          chip.addEventListener('click', function () {
            if (!input) return;
            input.value = chip.getAttribute('data-ai-sample') || '';
            input.focus();
          });
        });

        updateVoiceControlsUi();
        renderResultArea();

        /* Cleanup mic & speech when modal closes */
        return function () {
          if (runtime.recording) stopVoiceRecording(true);
          stopSpeaking();
        };
      }
    });
  }

  function clearSession() {
    if (runtime.recording) stopVoiceRecording(true);
    stopSpeaking();
    runtime.busy = false;
    runtime.lastPrompt = '';
    runtime.lastTranscript = '';
    runtime.lastReply = '';
    runtime.lastModel = '';
    runtime.lastError = '';
    runtime.proposedEdits = [];
  }

  global.UIAssistant = {
    openModal: openModal,
    clearSession: clearSession
  };
})(window);
