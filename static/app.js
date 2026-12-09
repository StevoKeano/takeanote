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

  var recorder = null;
  var liveTimer = null;
  var liveChunks = [];
  var liveRequestInFlight = false;
  var micStream = null;

  function $(id) {
    return document.getElementById(id);
  }

  function setStatus(kind, label) {
    els.statusBadge.className = "badge badge-" + kind;
    els.statusBadge.textContent = label;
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
    els.fileInput.click();
  }

  function handleFilePicked(evt) {
    var file = evt.target.files && evt.target.files[0];
    if (!file) return;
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
        setStatus("busy", "recording");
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
    if (recorder) {
      stopRecording().then(function (blob) {
        if (blob && blob.size > 0) {
          setStatus("busy", "transcribing");
          postAudioBlob(blob, false)
            .then(function (text) {
              committedText = committedText ? committedText + "\n" + text : text;
              hypothesisText = "";
              setStatus("idle", "done");
            })
            .catch(function () {
              setStatus("error", "error");
            })
            .finally(renderTranscript);
        } else {
          setStatus("idle", "idle");
        }
      });
    } else {
      startRecording().catch(function () {
        setStatus("error", "mic error");
      });
    }
  }

  function liveTick() {
    // Skip overlapping in-flight requests.
    if (liveRequestInFlight || !recorder) {
      return;
    }
    var blob = new Blob(liveChunks, { type: "audio/webm" });
    if (!blob.size) {
      return;
    }
    liveRequestInFlight = true;
    postAudioBlob(blob, true)
      .then(function (text) {
        hypothesisText = text;
        setStatus("live", "live");
      })
      .catch(function () {
        setStatus("error", "live error");
      })
      .finally(function () {
        liveRequestInFlight = false;
        renderTranscript();
      });
  }

  function handleLiveToggle() {
    if (liveTimer) {
      clearInterval(liveTimer);
      liveTimer = null;
      stopRecording().then(function () {
        els.liveToggle.textContent = "Live: off";
        setStatus("idle", "idle");
      });
    } else {
      startRecording()
        .then(function () {
          els.liveToggle.textContent = "Live: on";
          setStatus("live", "live");
          liveTimer = setInterval(liveTick, LIVE_INTERVAL_MS);
        })
        .catch(function () {
          setStatus("error", "mic error");
        });
    }
  }

  function handleClear() {
    committedText = "";
    hypothesisText = "";
    liveChunks = [];
    renderTranscript();
    setStatus("idle", "idle");
  }

  function handleCopy() {
    var text = els.transcriptOutput.textContent;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        setStatus("idle", "copied");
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
    els.statusBadge = $("statusBadge");
    els.transcriptOutput = $("transcriptOutput");
    els.fileInput = $("fileInput");

    els.uploadBtn.addEventListener("click", handleUpload);
    els.fileInput.addEventListener("change", handleFilePicked);
    els.recordBtn.addEventListener("click", handleRecord);
    els.liveToggle.addEventListener("click", handleLiveToggle);
    els.clearBtn.addEventListener("click", handleClear);
    els.copyBtn.addEventListener("click", handleCopy);
    els.modelSelect.addEventListener("change", handleModelChange);

    populateModels();
    renderTranscript();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();

// --- Newbie Quick-Tour Bubble ---
(function initQuickTour() {
  const STORAGE_KEY = "cohere_transcribe_tour_v3";
  let currentStep = 0;

  function findRecordBtn() {
    return (
      document.getElementById("recordBtn") ||
      document.getElementById("record-btn") ||
      Array.from(document.querySelectorAll("button")).find((b) =>
        /record\s*mic/i.test(b.textContent || "")
      )
    );
  }

  function findLiveBtn() {
    return (
      document.getElementById("liveBtn") ||
      document.getElementById("live-btn") ||
      Array.from(document.querySelectorAll("button, label")).find((el) =>
        /\blive\b/i.test(el.textContent || "")
      )
    );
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
            <li>Speak naturally, then click <strong>Stop</strong></li>
          </ol>
        `,
        nextLabel: "Next: Live Mode →",
      },
      {
        target: findLiveBtn(),
        title: "Step 2 of 2: Live Transcription",
        body: `
          <p style="margin:0 0 12px 0;">
            Turn <strong>Live</strong> on before recording to see your words appear continuously as you speak instead of waiting until you press Stop.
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
