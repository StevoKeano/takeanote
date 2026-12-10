let askInFlight = false;
  let lastAskedSignature = "";
/* Cohere Transcribe UI frontend.
 *
 * Wires every interactive control and initializes on DOMContentLoaded:
 *   #uploadBtn, #recordBtn, #liveToggle, #modelSelect, #languageSelect,
 *   #timestampsToggle, #clearBtn, #copyBtn, #statusBadge, #transcriptOutput
 */
(function () {
  "use strict";

  var LIVE_INTERVAL_MS = 1800; // post growing utterance buffers every ~1.5-2.0s

  var els = {};
  var committedText = "";
  var hypothesisText = "";
  var uiMode = "idle"; // "idle" | "recording" | "live" | "transcribing"

  var recorder = null;
  var liveTimer = null;
  var liveChunks = [];
  var liveRequestInFlight = false;
  var micStream = null;
  var copyResetTimer = null;

  function $(id) {
    return document.getElementById(id);
  }

  function setStatus(kind, label) {
    els.statusBadge.className = "badge badge-" + kind;
    els.statusBadge.textContent = label;
  }

  function hasTranscriptText() {
    return Boolean((committedText + hypothesisText).trim());
  }

  function syncUiState() {
    var busy = uiMode !== "idle";
    var isRecording = uiMode === "recording";
    var isLive = uiMode === "live";
    var hasText = hasTranscriptText();

    // Update Record mic button appearance & lock state
    if (isRecording) {
      els.recordBtn.classList.add("btn-recording-active");
      els.recordBtn.innerHTML = '<span class="stop-square" aria-hidden="true"></span> Stop recording';
      els.recordBtn.disabled = false;
    } else {
      els.recordBtn.classList.remove("btn-recording-active");
      els.recordBtn.textContent = "Record mic";
      els.recordBtn.disabled = busy;
    }

    // Update Live toggle button appearance & lock state
    if (isLive) {
      els.liveToggle.classList.add("btn-recording-active");
      els.liveToggle.innerHTML = '<span class="stop-square" aria-hidden="true"></span> Stop live';
      els.liveToggle.disabled = false;
    } else {
      els.liveToggle.classList.remove("btn-recording-active");
      els.liveToggle.textContent = "Live: off";
      els.liveToggle.disabled = busy;
    }

    // Disable file upload, config selectors, and Clear while recording/live/transcribing
    els.uploadBtn.disabled = busy;
    els.modelSelect.disabled = busy;
    els.languageSelect.disabled = busy;
    els.timestampsToggle.disabled = busy;
    els.clearBtn.disabled = busy || !hasText;
    els.copyBtn.disabled = !hasText;
    if (els.askBtn) els.askBtn.disabled = busy || !hasText;
  }

  function setMode(nextMode) {
    uiMode = nextMode;
    syncUiState();
  }

  function renderTranscript() {
    var out = els.transcriptOutput;
    out.textContent = "";
    if (committedText) {
      out.appendChild(document.createTextNode(committedText));
    }
    if (hypothesisText) {
      var span = document.createElement("span");
      span.className = "hypothesis";
      span.textContent = committedText ? " " + hypothesisText : hypothesisText;
      out.appendChild(span);
    }
    syncUiState();
  }

  function selectedModelId() {
    return els.modelSelect.value;
  }

  function selectedLanguage() {
    return els.languageSelect.value;
  }

  function timestampsEnabled() {
    return els.timestampsToggle.checked;
  }

  function postAudioBlob(blob, isLiveChunk) {
    if (!blob || blob.size === 0) {
      return Promise.resolve("");
    }
    var form = new FormData();
    form.append("file", blob, "utterance.webm");
    form.append("model_id", selectedModelId());
    form.append("language", selectedLanguage());
    form.append("timestamps", timestampsEnabled() ? "true" : "false");
    form.append("is_live_chunk", isLiveChunk ? "true" : "false");
    return fetch("/api/transcribe", { method: "POST", body: form })
      .then(function (res) {
        if (!res.ok) {
          throw new Error("HTTP " + res.status);
        }
        return res.json();
      })
      .then(function (data) {
        return data.text || "";
      });
  }

  function handleUpload() {
    if (uiMode !== "idle") return;
    els.fileInput.click();
  }

  function handleFilePicked(evt) {
    var file = evt.target.files && evt.target.files[0];
    if (!file) return;
    setMode("transcribing");
    setStatus("busy", "transcribing");
    postAudioBlob(file, false)
      .then(function (text) {
        committedText = committedText ? committedText + "\n" + text : text;
        hypothesisText = "";
        setStatus("idle", "done");
      })
      .catch(function () {
        setStatus("error", "error");
      })
      .finally(function () {
        setMode("idle");
        renderTranscript();
        els.fileInput.value = "";
      });
  }

  function startRecording() {
    if (!navigator.mediaDevices || !window.MediaRecorder) {
      setStatus("error", "no mic support");
      return Promise.reject(new Error("MediaRecorder unavailable"));
    }
    return navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then(function (stream) {
        micStream = stream;
        liveChunks = [];
        recorder = new MediaRecorder(stream);
        recorder.ondataavailable = function (evt) {
          if (evt.data && evt.data.size > 0) {
            liveChunks.push(evt.data);
          }
        };
        recorder.start(250);
      });
  }

  function stopRecording() {
    return new Promise(function (resolve) {
      if (!recorder) {
        resolve();
        return;
      }
      recorder.onstop = function () {
        var blob = new Blob(liveChunks, { type: "audio/webm" });
        liveChunks = [];
        resolve(blob);
      };
      try {
        recorder.stop();
      } catch (e) {
        resolve();
      }
      if (micStream) {
        micStream.getTracks().forEach(function (t) {
          t.stop();
        });
        micStream = null;
      }
      recorder = null;
    });
  }

  function handleRecord() {
    if (uiMode === "live" || uiMode === "transcribing") {
      return;
    }
    if (uiMode === "recording" && recorder) {
      setMode("transcribing");
      setStatus("busy", "transcribing");
      stopRecording().then(function (blob) {
        if (blob && blob.size > 0) {
          postAudioBlob(blob, false)
            .then(function (text) {
              committedText = committedText ? committedText + "\n" + text : text;
              hypothesisText = "";
              setStatus("idle", "done");
              if (window.__checkAskAiTrigger) window.__checkAskAiTrigger(text);
            })
            .catch(function () {
              setStatus("error", "error");
            })
            .finally(function () {
              setMode("idle");
              renderTranscript();
            });
        } else {
          setMode("idle");
          setStatus("idle", "idle");
        }
      });
    } else if (uiMode === "idle") {
      startRecording()
        .then(function () {
          setMode("recording");
          setStatus("busy", "recording");
        })
        .catch(function () {
          setMode("idle");
          setStatus("error", "mic error");
        });
    }
  }

  function liveTick() {
    if (liveRequestInFlight || !recorder || uiMode !== "live") {
      return;
    }
    var blob = new Blob(liveChunks, { type: "audio/webm" });
    if (!blob.size) {
      return;
    }
    liveRequestInFlight = true;
    postAudioBlob(blob, true)
      .then(function (text) {
        if (uiMode === "live") {
          hypothesisText = text;
          setStatus("live", "live");
        }
      })
      .catch(function () {
        if (uiMode === "live") {
          setStatus("error", "live error");
        }
      })
      .finally(function () {
        liveRequestInFlight = false;
        renderTranscript();
      });
  }

  function handleLiveToggle() {
    if (uiMode === "recording" || uiMode === "transcribing") {
      return;
    }
    if (uiMode === "live") {
      if (liveTimer) {
        clearInterval(liveTimer);
        liveTimer = null;
      }
      stopRecording().then(function () {
        if (hypothesisText && hypothesisText.trim()) {
          var finalLive = hypothesisText.trim();
          committedText = committedText ? committedText + "\n" + finalLive : finalLive;
          hypothesisText = "";
          if (window.__checkAskAiTrigger) window.__checkAskAiTrigger(finalLive);
        }
        setMode("idle");
        renderTranscript();
        setStatus("idle", "done");
      });
    } else if (uiMode === "idle") {
      startRecording()
        .then(function () {
          setMode("live");
          setStatus("live", "live");
          liveTimer = setInterval(liveTick, LIVE_INTERVAL_MS);
        })
        .catch(function () {
          setMode("idle");
          setStatus("error", "mic error");
        });
    }
  }

  function handleClear() {
    if (uiMode !== "idle") return;
    committedText = "";
    hypothesisText = "";
    liveChunks = [];
    renderTranscript();
    setStatus("idle", "idle");
  }

  function handleCopy() {
    var text = els.transcriptOutput.textContent;
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        setStatus("idle", "copied");
        els.copyBtn.textContent = "Copied ✓";
        if (copyResetTimer) clearTimeout(copyResetTimer);
        copyResetTimer = setTimeout(function () {
          els.copyBtn.textContent = "Copy";
        }, 1500);
      });
    }
  }

  function populateModels() {
    fetch("/api/models")
      .then(function (res) {
        return res.json();
      })
      .then(function (data) {
        var models = data.models || [];
        els.modelSelect.innerHTML = "";
        models.forEach(function (m) {
          var opt = document.createElement("option");
          opt.value = m.id;
          opt.textContent = m.name + " (~" + m.size_mb + " MB)";
          if (m.id === data.default_model_id) {
            opt.selected = true;
          }
          els.modelSelect.appendChild(opt);
        });
      })
      .catch(function () {
        setStatus("error", "model list failed");
      });
  }

  function handleModelChange() {
    fetch("/api/models/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model_id: selectedModelId() })
    }).catch(function () {
      /* best effort */
    });
  }

  function init() {
    els.uploadBtn = $("uploadBtn");
    els.recordBtn = $("recordBtn");
    els.liveToggle = $("liveToggle");
    els.modelSelect = $("modelSelect");
    els.languageSelect = $("languageSelect");
    els.timestampsToggle = $("timestampsToggle");
    els.clearBtn = $("clearBtn");
    els.copyBtn = $("copyBtn");
    els.askBtn = $("askBtn");
    els.statusBadge = $("statusBadge");
    els.transcriptOutput = $("transcriptOutput");
    els.fileInput = $("fileInput");

    els.uploadBtn.addEventListener("click", handleUpload);
    els.fileInput.addEventListener("change", handleFilePicked);
    els.recordBtn.addEventListener("click", handleRecord);
    els.liveToggle.addEventListener("click", handleLiveToggle);
    els.clearBtn.addEventListener("click", handleClear);
    els.copyBtn.addEventListener("click", handleCopy);
    if (els.askBtn) els.askBtn.addEventListener("click", function () {
      var full = (els.transcriptOutput.textContent || "").trim();
      if (full && window.__runAskAi) window.__runAskAi(full);
    });
    els.modelSelect.addEventListener("change", handleModelChange);

    populateModels();
    renderTranscript();
    syncUiState();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();

// --- Newbie Quick-Tour Bubble ---
(function initQuickTour() {
  const STORAGE_KEY = "cohere_transcribe_tour_v4";
  let currentStep = 0;

  function findRecordBtn() {
    return document.getElementById("recordBtn");
  }

  function findLiveBtn() {
    return document.getElementById("liveToggle");
  }

  function clearHighlight() {
    document.querySelectorAll(".tour-highlight").forEach((el) => {
      el.classList.remove("tour-highlight");
    });
  }

  function removeBubble() {
    const existing = document.getElementById("quickTourBubble");
    if (existing) existing.remove();
    clearHighlight();
  }

  function dismissTour() {
    try {
      localStorage.setItem(STORAGE_KEY, "1");
    } catch (_) {}
    removeBubble();
  }

  function positionBubble(bubble, target) {
    const rect = target.getBoundingClientRect();
    const bw = bubble.offsetWidth;
    const bh = bubble.offsetHeight;
    const pad = 12;

    let left = rect.left + rect.width / 2 - bw / 2;
    left = Math.max(pad, Math.min(window.innerWidth - bw - pad, left));

    const spaceBelow = window.innerHeight - rect.bottom;
    let top;
    if (spaceBelow >= bh + 16) {
      top = rect.bottom + 12;
      bubble.classList.remove("above");
    } else {
      top = Math.max(pad, rect.top - bh - 12);
      bubble.classList.add("above");
    }

    const arrowLeft = Math.max(16, Math.min(bw - 26, rect.left + rect.width / 2 - left - 7));
    bubble.style.setProperty("--arrow-left", `${arrowLeft}px`);
    bubble.style.left = `${left}px`;
    bubble.style.top = `${top}px`;
  }

  function renderStep(stepIndex) {
    const steps = [
      {
        target: findRecordBtn(),
        title: "Step 1 of 2: Standard Dictation",
        body: `
          <ol>
            <li>Click <strong>Record mic</strong> above</li>
            <li>Click <strong>Allow</strong> if asked for mic access</li>
            <li>Speak naturally, then click <strong>■ Stop recording</strong></li>
          </ol>
        `,
        nextLabel: "Next: Live Mode →",
      },
      {
        target: findLiveBtn(),
        title: "Step 2 of 2: Live Transcription",
        body: `
          <p style="margin:0 0 12px 0;">
            Click <strong>Live: off</strong> to start continuous dictation—your words appear while you talk. Click <strong>■ Stop live</strong> when finished.
          </p>
        `,
        nextLabel: "Got it",
      },
    ].filter((s) => s.target);

    if (!steps.length || stepIndex >= steps.length) {
      dismissTour();
      return;
    }

    currentStep = stepIndex;
    const step = steps[currentStep];
    removeBubble();
    step.target.classList.add("tour-highlight");

    const bubble = document.createElement("div");
    bubble.id = "quickTourBubble";
    bubble.className = "tour-bubble";
    bubble.setAttribute("role", "dialog");
    bubble.setAttribute("aria-label", step.title);
    bubble.innerHTML = `
      <div class="tour-bubble-title">${step.title}</div>
      ${step.body}
      <div class="tour-bubble-actions" style="justify-content: space-between; align-items: center;">
        <button type="button" id="tourSkipBtn" style="background:transparent;border:none;color:#94a3b8;font-size:13px;cursor:pointer;padding:4px;">Skip</button>
        <button type="button" class="tour-bubble-btn" id="tourNextBtn">${step.nextLabel}</button>
      </div>
    `;

    document.body.appendChild(bubble);
    positionBubble(bubble, step.target);

    const onResize = () => {
      if (document.getElementById("quickTourBubble")) {
        positionBubble(bubble, step.target);
      } else {
        window.removeEventListener("resize", onResize);
      }
    };
    window.addEventListener("resize", onResize);

    document.getElementById("tourSkipBtn").addEventListener("click", dismissTour);
    document.getElementById("tourNextBtn").addEventListener("click", () => {
      if (currentStep + 1 < steps.length) {
        renderStep(currentStep + 1);
      } else {
        dismissTour();
      }
    });
  }

  function showTour(force) {
    if (!force) {
      try {
        if (localStorage.getItem(STORAGE_KEY) === "1") return;
      } catch (_) {}
    }
    renderStep(0);
  }

  function addReplayButton() {
    if (document.getElementById("tourReplayBtn")) return;
    const btn = document.createElement("button");
    btn.id = "tourReplayBtn";
    btn.type = "button";
    btn.className = "tour-replay-btn";
    btn.textContent = "? Quick Start";
    btn.addEventListener("click", () => showTour(true));
    document.body.appendChild(btn);
  }

  function boot() {
    addReplayButton();
    setTimeout(() => showTour(false), 250);
  }

  if (document.readyState === "loading") {
    window.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();

// --- Auto Update Notification Bubble ---
(function initUpdateWatcher() {
  const SEEN_KEY = "cohere_transcribe_seen_version";
  let loadedVersion = null;

  function showUpdateBubble(info, needsReload) {
    if (document.getElementById("appUpdateBubble")) return;

    const bubble = document.createElement("div");
    bubble.id = "appUpdateBubble";
    bubble.className = "update-bubble";
    bubble.setAttribute("role", "status");
    bubble.setAttribute("aria-live", "polite");

    const title = document.createElement("div");
    title.className = "update-bubble-title";
    title.textContent = needsReload ? "New Update Available" : "App Updated";

    const note = document.createElement("div");
    note.className = "update-bubble-note";
    note.textContent = info.note
      ? "Latest change: " + info.note
      : "A newer version of Cohere Transcribe UI is ready.";

    const actions = document.createElement("div");
    actions.className = "update-bubble-actions";

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "update-bubble-dismiss";
    dismissBtn.textContent = "Dismiss";
    dismissBtn.addEventListener("click", () => {
      try {
        localStorage.setItem(SEEN_KEY, info.version);
      } catch (_) {}
      bubble.remove();
    });
    actions.appendChild(dismissBtn);

    if (needsReload) {
      const reloadBtn = document.createElement("button");
      reloadBtn.type = "button";
      reloadBtn.className = "update-bubble-refresh";
      reloadBtn.textContent = "Reload now";
      reloadBtn.addEventListener("click", () => {
        try {
          localStorage.setItem(SEEN_KEY, info.version);
        } catch (_) {}
        window.location.reload();
      });
      actions.appendChild(reloadBtn);
    } else {
      try {
        localStorage.setItem(SEEN_KEY, info.version);
      } catch (_) {}
    }

    bubble.appendChild(title);
    bubble.appendChild(note);
    bubble.appendChild(actions);
    document.body.appendChild(bubble);
  }

  function checkVersion(isPoll) {
    if (document.hidden) return;
    fetch("/api/version", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((info) => {
        if (!info || !info.version) return;
        if (!loadedVersion) {
          loadedVersion = info.version;
          let prev = null;
          try {
            prev = localStorage.getItem(SEEN_KEY);
          } catch (_) {}
          if (!prev) {
            try {
              localStorage.setItem(SEEN_KEY, info.version);
            } catch (_) {}
          } else if (prev !== info.version) {
            showUpdateBubble(info, false);
          }
        } else if (isPoll && info.version !== loadedVersion) {
          showUpdateBubble(info, true);
        }
      })
      .catch(() => {});
  }

  window.addEventListener("load", () => {
    checkVersion(false);
    setInterval(() => checkVersion(true), 45000);
  });
})();

// --- Non-Blocking ASK AI Panel (Test Page Only) ---
(function () {
  var WAKE_START_RE = /^\s*ask\s*,?\s*a\.?\s*i\.?\b[,:.!?\s]*/i;

  function copyClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () {});
    }
    return Promise.resolve();
  }

  function renderAskPanel(prompt) {
    copyClipboard(prompt);

    var panel = document.getElementById("askAiPanel");
    if (!panel) {
      panel = document.createElement("section");
      panel.id = "askAiPanel";
      panel.className = "transcript-panel";
      panel.style.marginTop = "16px";
      panel.style.borderColor = "#3b82f6";
      var main = document.querySelector("main.app");
      if (main) main.appendChild(panel);
    }

    panel.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">' +
      '  <h2 style="margin:0;color:#93c5fd;">✨ Ask AI</h2>' +
      '  <div style="display:flex;gap:8px;">' +
      '    <button type="button" id="askOpenGeminiBtn">Open Gemini &amp; Paste ↗</button>' +
      '    <button type="button" id="askDismissBtn">Close</button>' +
      '  </div>' +
      '</div>' +
      '<div id="askPromptLabel" style="font-size:13px;color:#94a3b8;margin-bottom:8px;"></div>' +
      '<pre id="askReplyOutput" class="transcript" style="min-height:64px;"></pre>';

    document.getElementById("askPromptLabel").textContent = "Prompt (copied): " + prompt;
    var replyOut = document.getElementById("askReplyOutput");
    replyOut.textContent = "Thinking...";

    document.getElementById("askDismissBtn").addEventListener("click", function () {
      panel.remove();
    });

    document.getElementById("askOpenGeminiBtn").addEventListener("click", function () {
      copyClipboard(prompt);
      window.open("https://gemini.google.com/app", "_blank", "noopener");
    });

    fetch("/api/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: prompt }),
    })
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then(function (data) {
        if (data && data.configured && data.reply) {
          replyOut.textContent = data.reply;
        } else {
          copyClipboard(prompt);
          replyOut.textContent =
            "Prompt copied to clipboard.\nClick 'Open Gemini & Paste ↗' above and press Ctrl+V (or Paste) in Gemini.";
        }
      })
      .catch(function () {
        copyClipboard(prompt);
        replyOut.textContent =
          "Prompt copied to clipboard.\nClick 'Open Gemini & Paste ↗' above and press Ctrl+V (or Paste) in Gemini.";
      })
      .finally(function () {
        askInFlight = false;
      });
  }

  window.__runAskAi = renderAskPanel;
  window.__checkAskAiTrigger = function (utterance) {
    if (!utterance || !WAKE_START_RE.test(utterance)) return;
    var cleaned = utterance.replace(WAKE_START_RE, "").trim();
    if (cleaned.length >= 3) {
      renderAskPanel(cleaned);
    }
  };
})();

// --- ASK AI: Immediate "ASK AI NOW" + 2.5s Pause "ASK AI" + Button (/test) ---
(function () {
  var PAUSE_MS = 2500;
  var NOW_RE = /\bask\s*,?\s*(?:a\.?\s*i\.?|gemini)\s+now\b[,:.!?\s]*/i;
  var WAKE_RE = /\bask\s*,?\s*(?:a\.?\s*i\.?|gemini)\b[,:.!?\s]*/i;
  var pauseTimer = null;
  var lastSentPrompt = "";
  var currentAudio = null;

  function hasNowPhrase(rawText) {
    return Boolean(rawText && NOW_RE.test(rawText));
  }

  function hasWakePhrase(rawText) {
    return Boolean(rawText && WAKE_RE.test(rawText));
  }

  function cleanPrompt(rawText) {
    if (!rawText) return "";
    var text = rawText
      .replace(/\b(?:s\.?\s*a\.?\s*i\.?|ask\s*,?\s*(?:a\.?\s*i\.?|gemini))\s+now\b[.!?\s]*/gi, " ")
      .replace(/\bask\s*,?\s*(?:a\.?\s*i\.?|gemini)\b[,:.!?\s]*/gi, " ");
    return text.replace(/\s+/g, " ").trim();
  }

  function clearPauseTimer() {
    if (pauseTimer) {
      clearTimeout(pauseTimer);
      pauseTimer = null;
    }
    setCountdownHint(0);
  }

  function stopSpeech() {
    if (currentAudio) {
      try { currentAudio.pause(); } catch (_) {}
      currentAudio = null;
    }
    if (window.speechSynthesis) {
      try { window.speechSynthesis.cancel(); } catch (_) {}
    }
    var btn = document.getElementById("askSpeakBtn");
    if (btn) btn.textContent = "🔊 Speak";
  }

  function speakBrowserFallback(text, btn) {
    if (!window.speechSynthesis) return;
    stopSpeech();
    var clean = text.replace(/[*#_`]/g, "").trim();
    var utter = new SpeechSynthesisUtterance(clean);
    utter.rate = 1.02;
    utter.onstart = function () { if (btn) btn.textContent = "⏹ Stop"; };
    utter.onend = function () { if (btn) btn.textContent = "🔊 Speak"; };
    utter.onerror = function () { if (btn) btn.textContent = "🔊 Speak"; };
    window.speechSynthesis.speak(utter);
  }

  function speakReply(text) {
    var btn = document.getElementById("askSpeakBtn");
    stopSpeech();
    var clean = text.replace(/[*#_`]/g, "").trim();
    if (!clean) return;

    fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: clean }),
    })
      .then(function (res) {
        if (!res.ok) throw new Error("BlueTTS offline");
        return res.blob();
      })
      .then(function (blob) {
        var url = URL.createObjectURL(blob);
        currentAudio = new Audio(url);
        if (btn) btn.textContent = "⏹ Stop";
        currentAudio.onended = function () {
          URL.revokeObjectURL(url);
          currentAudio = null;
          if (btn) btn.textContent = "🔊 Speak";
        };
        return currentAudio.play();
      })
      .catch(function () {
        speakBrowserFallback(clean, btn);
      });
  }

  function copyClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () {});
    }
    return Promise.resolve();
  }

  function setCountdownHint(secondsLeft) {
    var badge = document.getElementById("askPauseHint");
    if (!badge) return;
    if (secondsLeft > 0) {
      badge.textContent = "Sending in " + secondsLeft.toFixed(1) + "s (or say 'Ask AI now')...";
    } else {
      badge.textContent = "";
    }
  }

  var askInFlight = false;

  function turnLiveOffIfOn() {
    try {
      var liveBtn = document.getElementById("liveToggleBtn") || document.getElementById("liveBtn");
      if (liveBtn && /\bon\b/i.test(liveBtn.textContent || "")) {
        liveBtn.click();
        return;
      }
      if (typeof handleLiveToggle === "function" && typeof liveActive !== "undefined" && liveActive) {
        handleLiveToggle();
      }
    } catch (_) {}
  }

  function sendToGemini(prompt) {
    if (!prompt || prompt.length < 2) return;
    if (askInFlight) return;
    if (prompt === lastSentPrompt) return;
    askInFlight = true;
    clearPauseTimer();
    lastSentPrompt = prompt;
    stopSpeech();
    turnLiveOffIfOn();

    var panel = document.getElementById("askAiPanel");
    if (!panel) {
      panel = document.createElement("section");
      panel.id = "askAiPanel";
      panel.className = "transcript-panel";
      panel.style.marginTop = "16px";
      panel.style.borderColor = "#3b82f6";
      var main = document.querySelector("main.app");
      if (main) main.appendChild(panel);
    }

    panel.innerHTML =
      '<div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">' +
      '  <h2 style="margin:0;color:#93c5fd;">✨ Ask Gemini <small id="askSourceTag" style="font-size:12px;color:#94a3b8;"></small></h2>' +
      '  <div style="display:flex;gap:8px;">' +
      '    <button type="button" id="askSpeakBtn" disabled>🔊 Speak</button>' +
      '    <button type="button" id="askOpenGeminiBtn">Open Gemini &amp; Paste ↗</button>' +
      '    <button type="button" id="askDismissBtn">Close</button>' +
      '  </div>' +
      '</div>' +
      '<div id="askPromptLabel" style="font-size:13px;color:#94a3b8;margin-bottom:8px;"></div>' +
      '<pre id="askReplyOutput" class="transcript" style="min-height:64px;"></pre>';

    document.getElementById("askPromptLabel").textContent = "Prompt: " + prompt;
    var replyOut = document.getElementById("askReplyOutput");
    var speakBtn = document.getElementById("askSpeakBtn");
    var sourceTag = document.getElementById("askSourceTag");
    var latestReply = "";
    replyOut.textContent = "Sending to Gemini...";

    document.getElementById("askDismissBtn").addEventListener("click", function () {
      stopSpeech();
      panel.remove();
    });

    speakBtn.addEventListener("click", function () {
      if (speakBtn.textContent.indexOf("Stop") !== -1) {
        stopSpeech();
      } else if (latestReply) {
        speakReply(latestReply);
      }
    });

    document.getElementById("askOpenGeminiBtn").addEventListener("click", function () {
      copyClipboard(prompt);
      window.open("https://gemini.google.com/app", "_blank", "noopener");
    });

    fetch("/api/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: prompt }),
    })
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then(function (data) {
        if (data && data.configured && data.reply) {
          latestReply = data.reply;
          if (sourceTag && data.source) sourceTag.textContent = "(" + data.source + ")";
          replyOut.textContent = latestReply;
          speakBtn.disabled = false;
          speakReply(latestReply);
        } else {
          replyOut.textContent =
            "Prompt copied to clipboard.\nClick 'Open Gemini & Paste ↗' above and press Ctrl+V (or Paste) in Gemini.";
        }
      })
      .catch(function () {
        replyOut.textContent =
          "Prompt copied to clipboard.\nClick 'Open Gemini & Paste ↗' above and press Ctrl+V (or Paste) in Gemini.";
      });
  }

  function evaluateTranscript() {
    var out = document.getElementById("transcriptOutput");
    if (!out) return;
    var raw = (out.textContent || "").trim();
    if (!raw) {
      clearPauseTimer();
      return;
    }

    // Immediate button-equivalent dispatch when "ASK AI NOW" appears
    if (hasNowPhrase(raw)) {
      var immediatePrompt = cleanPrompt(raw);
      if (immediatePrompt.length >= 2 && immediatePrompt !== lastSentPrompt) {
        sendToGemini(immediatePrompt);
      }
      return;
    }

    // Standard "ASK AI" waits for 2.5s pause
    if (!hasWakePhrase(raw)) {
      clearPauseTimer();
      return;
    }

    var prompt = cleanPrompt(raw);
    if (!prompt || prompt === lastSentPrompt) return;

    clearPauseTimer();
    setCountdownHint(PAUSE_MS / 1000);
    pauseTimer = setTimeout(function () {
      pauseTimer = null;
      var latestRaw = (out.textContent || "").trim();
      if (hasNowPhrase(latestRaw)) {
        var nowP = cleanPrompt(latestRaw);
        if (nowP.length >= 2 && nowP !== lastSentPrompt) sendToGemini(nowP);
        return;
      }
      var latestPrompt = cleanPrompt(latestRaw);
      if (hasWakePhrase(latestRaw) && latestPrompt.length >= 2 && latestPrompt !== lastSentPrompt) {
        sendToGemini(latestPrompt);
      } else {
        setCountdownHint(0);
      }
    }, PAUSE_MS);
  }

  window.__scheduleAskAiPause = evaluateTranscript;
  window.__askAiNow = function () {
    var out = document.getElementById("transcriptOutput");
    if (!out) return;
    var raw = (out.textContent || "").trim();
    var prompt = (hasNowPhrase(raw) || hasWakePhrase(raw)) ? cleanPrompt(raw) : raw;
    if (prompt) {
      sendToGemini(prompt);
    }
  };

  window.addEventListener("DOMContentLoaded", function () {
    var out = document.getElementById("transcriptOutput");
    var controls = document.querySelector(".controls");
    if (controls && !document.getElementById("askPauseHint")) {
      var hint = document.createElement("span");
      hint.id = "askPauseHint";
      hint.style.cssText = "font-size:12px;color:#93c5fd;margin-left:8px;";
      controls.appendChild(hint);
    }
    if (out) {
      var obs = new MutationObserver(function () {
        evaluateTranscript();
      });
      obs.observe(out, { childList: true, characterData: true, subtree: true });
    }
  });
})();
