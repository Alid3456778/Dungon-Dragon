/**
 * audio_test.js — Fully automated microphone test.
 *
 * Instead of asking a human to "listen and confirm audio works", this
 * measures real signal from the mic (via the Web Audio API) and decides
 * pass/fail itself based on numbers:
 *
 *   1. Does the browser support mic access at all?
 *   2. Does the user grant permission, and does a track actually come back?
 *   3. Is that track "live" (not ended/muted at the OS/hardware level)?
 *   4. Over a few seconds, is the analyser ever reading a non-zero signal?
 *      (A totally silent room still has a noise floor — if literally every
 *      sample is 0.000, that's a strong signal the mic isn't actually
 *      capturing anything, e.g. wrong input device selected, disconnected
 *      hardware, or OS-level mute.)
 *
 * Usage (no UI required):
 *   const result = await testMicrophone();
 *   console.log(result.pass, result.reasons, result.stats);
 *
 * Usage (with a visible live meter + verdict banner):
 *   runMicTestUI('#mic-test-container');
 */

async function testMicrophone({ durationMs = 3000, sampleIntervalMs = 100, onSample } = {}) {
  const result = {
    pass: false,
    reasons: [],
    deviceLabel: null,
    stats: { samples: 0, avgLevel: 0, maxLevel: 0, silentSamples: 0 },
  };

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    result.reasons.push("This browser does not support microphone access (getUserMedia missing).");
    return result;
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    result.reasons.push(`Microphone permission/access failed: ${err.name || err.message}`);
    return result;
  }

  const track = stream.getAudioTracks()[0];
  if (!track) {
    result.reasons.push("No audio track was returned by the microphone.");
    stream.getTracks().forEach((t) => t.stop());
    return result;
  }
  result.deviceLabel = track.label || "(unnamed device)";

  if (track.readyState !== "live") {
    result.reasons.push(`Audio track state is "${track.readyState}", expected "live".`);
  }
  if (track.muted) {
    result.reasons.push("Audio track reports as muted at the hardware/OS level.");
  }

  // ---- measure actual signal via Web Audio API ----
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const audioCtx = new AudioCtx();
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 2048;
  const source = audioCtx.createMediaStreamSource(stream);
  source.connect(analyser);

  const buffer = new Uint8Array(analyser.frequencyBinCount);
  const levels = [];

  await new Promise((resolve) => {
    const start = performance.now();
    const tick = () => {
      analyser.getByteTimeDomainData(buffer);
      // RMS deviation from the silent midpoint (128)
      let sumSquares = 0;
      for (let i = 0; i < buffer.length; i++) {
        const dev = (buffer[i] - 128) / 128;
        sumSquares += dev * dev;
      }
      const rms = Math.sqrt(sumSquares / buffer.length);
      levels.push(rms);
      if (onSample) onSample(rms, levels.length);

      if (performance.now() - start < durationMs) {
        setTimeout(tick, sampleIntervalMs);
      } else {
        resolve();
      }
    };
    tick();
  });

  // cleanup
  source.disconnect();
  audioCtx.close();
  stream.getTracks().forEach((t) => t.stop());

  const samples = levels.length;
  const avgLevel = levels.reduce((a, b) => a + b, 0) / (samples || 1);
  const maxLevel = Math.max(0, ...levels);
  const silentSamples = levels.filter((l) => l === 0).length;

  result.stats = {
    samples,
    avgLevel: Number(avgLevel.toFixed(5)),
    maxLevel: Number(maxLevel.toFixed(5)),
    silentSamples,
  };

  if (samples === 0) {
    result.reasons.push("No audio samples were captured.");
  } else if (silentSamples === samples) {
    result.reasons.push(
      "Every sample read exactly zero signal — the mic is not capturing any sound (check OS input device / hardware mute)."
    );
  }

  result.pass = result.reasons.length === 0;
  if (result.pass) {
    result.reasons.push(
      maxLevel > 0.05
        ? "Signal detected, including moments louder than ambient background — mic is capturing sound correctly."
        : "Mic is capturing a normal quiet-room signal. Speak or make noise during the test for a stronger reading."
    );
  }

  return result;
}

/**
 * Renders a live volume bar + pass/fail verdict into the given container,
 * running the automated test above. No manual judgement required from
 * the user beyond clicking "Run Test".
 */
function runMicTestUI(containerSelector) {
  const container = document.querySelector(containerSelector);
  if (!container) return;

  container.innerHTML = `
    <div class="mic-test-box">
      <button id="mic-test-btn" class="btn btn-secondary">🎙 Run Mic Test</button>
      <div id="mic-test-meter" class="mic-test-meter"><div id="mic-test-fill" class="mic-test-fill"></div></div>
      <div id="mic-test-result" class="mic-test-result"></div>
    </div>
  `;

  const btn = container.querySelector("#mic-test-btn");
  const fill = container.querySelector("#mic-test-fill");
  const resultBox = container.querySelector("#mic-test-result");

  btn.addEventListener("click", async () => {
    btn.disabled = true;
    btn.textContent = "Testing… (speak now)";
    resultBox.textContent = "";
    resultBox.className = "mic-test-result";

    const result = await testMicrophone({
      onSample: (rms) => {
        fill.style.width = Math.min(100, rms * 300) + "%";
      },
    });

    fill.style.width = "0%";
    btn.disabled = false;
    btn.textContent = "🎙 Run Mic Test Again";

    resultBox.classList.add(result.pass ? "pass" : "fail");
    resultBox.innerHTML = `
      <strong>${result.pass ? "✅ Microphone working" : "❌ Microphone problem detected"}</strong>
      <div>${result.reasons.join("<br>")}</div>
      <div class="mic-test-stats">
        Device: ${result.deviceLabel || "unknown"} · avg level: ${result.stats.avgLevel} · peak: ${result.stats.maxLevel}
      </div>
    `;
  });
}
