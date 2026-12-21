const FIELD_LABELS = Object.freeze({
  sunDirectionDeg: { label: "Sun direction · اتجاه الشمس (0° = behind the car)", unit: "°" },
  sunElevationDeg: { label: "Sun height · ارتفاع الشمس", unit: "°" },
  sunIntensity: { label: "Sun strength · قوة الشمس", unit: "" },
  sunWarmth: { label: "Sun colour · لون الشمس (white → golden)", unit: "%" },
  ambient: { label: "Sky ambient · الإضاءة المحيطة", unit: "" },
  shadowLift: { label: "Shadow lift · تفتيح الضل", unit: "%" },
  exposure: { label: "Exposure · السطوع", unit: "%" },
});

function formatValue(key, value, step) {
  const unit = FIELD_LABELS[key]?.unit ?? "";
  const digits = step < 1 ? 2 : 0;
  return `${Number(value).toFixed(digits)}${unit}`;
}

/**
 * Mounts the emergency HUD "Lighting" dropdown. The caller owns settings and persistence;
 * this module only renders sliders and reports user input.
 */
export function mountScenarioLightingPanel(doc, { fields, onInput, onReset }) {
  const root = doc.getElementById("emergencyLightingOptions");
  const host = doc.getElementById("emergencyLightingSliders");
  const resetBtn = doc.getElementById("emergencyLightingReset");
  if (!root || !host) return { sync() {} };
  const inputs = new Map();
  for (const [key, spec] of Object.entries(fields)) {
    const wrap = doc.createElement("div");
    wrap.className = "graphics-slider";
    const id = `scenarioLighting-${key}`;
    const label = doc.createElement("label");
    label.htmlFor = id;
    label.textContent = FIELD_LABELS[key]?.label ?? key;
    const output = doc.createElement("output");
    output.htmlFor = id;
    const input = doc.createElement("input");
    input.id = id;
    input.type = "range";
    input.min = String(spec.min);
    input.max = String(spec.max);
    input.step = String(spec.step);
    input.dataset.lightingField = key;
    input.addEventListener("input", () => {
      output.textContent = formatValue(key, input.value, spec.step);
      onInput?.(key, Number(input.value));
    });
    wrap.append(label, output, input);
    host.append(wrap);
    inputs.set(key, { input, output, spec });
  }
  resetBtn?.addEventListener("click", () => onReset?.());
  return {
    sync(settings) {
      root.hidden = !settings;
      if (!settings) {
        root.open = false;
        return;
      }
      for (const [key, { input, output, spec }] of inputs) {
        const value = settings[key];
        if (Number(input.value) !== value) input.value = String(value);
        output.textContent = formatValue(key, value, spec.step);
      }
    },
  };
}
