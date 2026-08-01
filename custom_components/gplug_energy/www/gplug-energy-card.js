const GPLUG_CARD_VERSION = "0.3.16";
const GPLUG_CHART_INTERVAL_MS = 10 * 60 * 1000;
const GPLUG_CHART_MAX_POINTS = 144;

class GPlugEnergyCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._config = {};
    this._history = [];
    this._historyGroup = null;
    this._lastPoint = "";
    this._lastCapture = 0;
  }

  static getStubConfig() { return {}; }
  static getGridOptions() { return { columns: 12, rows: 8, min_columns: 6, min_rows: 5 }; }
  getCardSize() { return 8; }

  setConfig(config) {
    this._config = config || {};
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    this._capture();
    this._render();
  }

  _metrics() {
    if (!this._hass) return {};
    let anchor = this._config.entity ? this._hass.states[this._config.entity] : null;
    if (!anchor) {
      anchor = Object.values(this._hass.states).find((state) => state.attributes?.metric_key === "meter_status" && state.attributes?.cockpit_group_id);
    }
    if (!anchor) return {};
    const group = anchor.attributes.cockpit_group_id;
    const metrics = { _anchor: anchor };
    Object.values(this._hass.states).forEach((state) => {
      if (state.attributes?.cockpit_group_id === group) metrics[state.attributes.metric_key] = state;
    });
    return metrics;
  }

  _num(state) {
    if (!state || ["unknown", "unavailable"].includes(state.state)) return null;
    const number = Number(state.state);
    return Number.isFinite(number) ? number : null;
  }

  _netValue(metrics) {
    const direct = this._num(metrics.net_power);
    if (direct !== null) return direct;
    const importing = this._num(metrics.import_power);
    const exporting = this._num(metrics.export_power);
    if (importing === null && exporting === null) return null;
    return (importing || 0) - (exporting || 0);
  }

  _format(state, digits, multiplier = 1, locale) {
    const value = this._num(state);
    if (value === null) return "—";
    const unit = state.attributes.unit_of_measurement || "";
    const displayValue = value * multiplier;
    const precision = digits ?? (unit === "kW" && Math.abs(displayValue) < 1 ? 3 : Math.abs(displayValue) < 10 ? 2 : Math.abs(displayValue) < 100 ? 1 : 0);
    return `${displayValue.toLocaleString(locale, { minimumFractionDigits: precision, maximumFractionDigits: precision })}${unit ? ` ${unit}` : ""}`;
  }

  _formatExactScaled(state, decimalShift = 3, minimumFractionDigits = 3) {
    if (!state || ["unknown", "unavailable"].includes(state.state)) return "—";
    const match = String(state.state).trim().replace(",", ".").match(/^([+-]?)(\d+)(?:\.(\d+))?$/);
    if (!match) return this._format(state, minimumFractionDigits, 10 ** decimalShift, "de-DE");
    const sign = match[1];
    const integerPart = match[2];
    const fractionPart = match[3] || "";
    let digits = integerPart + fractionPart;
    let decimalPosition = integerPart.length + decimalShift;
    if (decimalPosition > digits.length) digits = digits.padEnd(decimalPosition, "0");
    if (decimalPosition <= 0) {
      digits = digits.padStart(digits.length + 1 - decimalPosition, "0");
      decimalPosition = 1;
    }
    let whole = digits.slice(0, decimalPosition).replace(/^0+(?=\d)/, "") || "0";
    let fraction = digits.slice(decimalPosition);
    fraction = fraction.padEnd(minimumFractionDigits, "0");
    const unit = state.attributes.unit_of_measurement || "";
    return `${sign}${whole}${fraction ? `,${fraction}` : ""}${unit ? ` ${unit}` : ""}`;
  }

  _capture() {
    const m = this._metrics();
    const group = m._anchor?.attributes?.cockpit_group_id || "default";
    this._loadHistory(group);
    const backendHistory = m.meter_status?.attributes?.history_24h;
    this._mergeBackendHistory(backendHistory);
    if (Array.isArray(backendHistory) && backendHistory.length) return;
    const net = this._netValue(m);
    if (net === null) return;
    const chartValue = net * 1000;
    const now = Date.now();
    const point = `${chartValue}`;
    if (this._lastCapture && now - this._lastCapture < GPLUG_CHART_INTERVAL_MS) return;
    this._lastPoint = point;
    this._lastCapture = now;
    this._history.push({ value: chartValue, time: now });
    if (this._history.length > GPLUG_CHART_MAX_POINTS) this._history.shift();
    this._saveHistory();
  }

  _loadHistory(group) {
    if (this._historyGroup === group) return;
    this._historyGroup = group;
    this._history = [];
    this._lastCapture = 0;
    try {
      const raw = window.localStorage.getItem(`gplug-energy-history-${group}`);
      const parsed = raw ? JSON.parse(raw) : [];
      const now = Date.now();
      const cutoff = now - GPLUG_CHART_INTERVAL_MS * GPLUG_CHART_MAX_POINTS;
      this._history = (Array.isArray(parsed) ? parsed : [])
        .filter((sample) => Number.isFinite(sample?.value) && Number.isFinite(sample?.time) && sample.time >= cutoff && sample.time <= now)
        .sort((a, b) => a.time - b.time)
        .slice(-GPLUG_CHART_MAX_POINTS);
      this._lastCapture = this._history.at(-1)?.time || 0;
    } catch (_error) {
      this._history = [];
      this._lastCapture = 0;
    }
  }

  _saveHistory() {
    if (!this._historyGroup) return;
    try {
      window.localStorage.setItem(`gplug-energy-history-${this._historyGroup}`, JSON.stringify(this._history));
    } catch (_error) {
      // The graph still works for the current dashboard session.
    }
  }

  _mergeBackendHistory(backendHistory) {
    if (!Array.isArray(backendHistory) || !backendHistory.length) return;
    const now = Date.now();
    const cutoff = now - GPLUG_CHART_INTERVAL_MS * GPLUG_CHART_MAX_POINTS;
    const merged = new Map();
    [...this._history, ...backendHistory].forEach((sample) => {
      if (
        Number.isFinite(sample?.value)
        && Number.isFinite(sample?.time)
        && sample.time >= cutoff
        && sample.time <= now
      ) {
        merged.set(sample.time, { value: sample.value, time: sample.time });
      }
    });
    this._history = [...merged.values()]
      .sort((a, b) => a.time - b.time)
      .slice(-GPLUG_CHART_MAX_POINTS);
    this._lastCapture = this._history.at(-1)?.time || 0;
    this._saveHistory();
  }

  _sparkline() {
    if (!this._history.length) return `<div class="chart-empty">Keine Netzleistungsdaten verfügbar</div>`;
    const width = 640;
    const height = 190;
    const margin = { left: 58, right: 14, top: 12, bottom: 32 };
    const plotWidth = width - margin.left - margin.right;
    const plotHeight = height - margin.top - margin.bottom;
    const maximum = Math.max(0.001, ...this._history.map((sample) => Math.abs(sample.value)));
    const exponent = Math.floor(Math.log10(maximum));
    const fraction = maximum / (10 ** exponent);
    const niceFraction = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
    const limit = niceFraction * (10 ** exponent);
    const startTime = this._history.length === 1 ? this._history[0].time - GPLUG_CHART_INTERVAL_MS : this._history[0].time;
    const endTime = this._history[this._history.length - 1].time;
    const timeSpan = Math.max(1, endTime - startTime);
    const xFor = (time) => margin.left + ((time - startTime) / timeSpan) * plotWidth;
    const yFor = (value) => margin.top + ((limit - value) / (2 * limit)) * plotHeight;
    const points = this._history.map((sample) => `${xFor(sample.time).toFixed(1)},${yFor(sample.value).toFixed(1)}`).join(" ");
    const latest = this._history[this._history.length - 1];
    const latestX = xFor(latest.time).toFixed(1);
    const latestY = yFor(latest.value).toFixed(1);
    const yDigits = limit < 1 ? 3 : limit < 10 ? 2 : 1;
    const yGrid = Array.from({ length: 5 }, (_, index) => {
      const y = margin.top + index * plotHeight / 4;
      const value = limit - index * (2 * limit) / 4;
      const label = value.toLocaleString("de-DE", { minimumFractionDigits: yDigits, maximumFractionDigits: yDigits });
      return `<line x1="${margin.left}" y1="${y}" x2="${width - margin.right}" y2="${y}" class="grid-line ${Math.abs(value) < limit / 1000 ? "zero" : ""}"></line><text x="${margin.left - 8}" y="${y + 4}" class="axis y-axis" text-anchor="end">${label}</text>`;
    }).join("");
    const xGrid = Array.from({ length: 5 }, (_, index) => {
      const x = margin.left + index * plotWidth / 4;
      const time = startTime + index * timeSpan / 4;
      const label = new Date(time).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit", second: timeSpan < 120000 ? "2-digit" : undefined });
      const anchor = index === 0 ? "start" : index === 4 ? "end" : "middle";
      return `<line x1="${x}" y1="${margin.top}" x2="${x}" y2="${height - margin.bottom}" class="grid-line vertical"></line><text x="${x}" y="${height - 10}" class="axis x-axis" text-anchor="${anchor}">${label}</text>`;
    }).join("");
    return `<svg class="spark" viewBox="0 0 ${width} ${height}" role="img" aria-label="Live-Netzleistung in Kilowatt über die Zeit">
      <defs><linearGradient id="gplug-power-line" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="var(--blue)"></stop><stop offset="49%" stop-color="var(--blue)"></stop><stop offset="51%" stop-color="var(--amber)"></stop><stop offset="100%" stop-color="var(--amber)"></stop></linearGradient></defs>
      ${yGrid}${xGrid}
      <text x="14" y="${margin.top + plotHeight / 2}" class="axis-title" text-anchor="middle" transform="rotate(-90 14 ${margin.top + plotHeight / 2})">kW</text>
      <text x="${margin.left + plotWidth / 2}" y="${height - 1}" class="axis-title" text-anchor="middle">Zeit</text>
      <polyline points="${points}"></polyline>
      <circle class="latest-point" cx="${latestX}" cy="${latestY}" r="4"></circle>
    </svg>`;
  }

  _clickable(state, html, className = "") {
    return `<button class="clickable ${className}" data-entity="${state?.entity_id || ""}">${html}</button>`;
  }

  _energyRow(label, state, digits = 3, multiplier = 1, locale) {
    if (!state) return "";
    return this._clickable(state, `<span>${label}</span><strong>${this._format(state, digits, multiplier, locale)}</strong>`, "row");
  }

  _exactScaledRow(label, state, decimalShift = 3, minimumFractionDigits = 3) {
    if (!state) return "";
    return this._clickable(state, `<span>${label}</span><strong>${this._formatExactScaled(state, decimalShift, minimumFractionDigits)}</strong>`, "row");
  }

  _peakTime(state) {
    const reachedAt = state?.attributes?.reached_at;
    if (!reachedAt) return "";
    const date = new Date(reachedAt);
    if (Number.isNaN(date.getTime())) return "";
    return `erreicht um ${date.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
  }

  _render() {
    if (!this.shadowRoot || !this._hass) return;
    const m = this._metrics();
    if (!m._anchor) {
      this.shadowRoot.innerHTML = `<ha-card><div class="empty">Kein gPlug Energy Cockpit gefunden.</div></ha-card>`;
      return;
    }
    const net = this._netValue(m) ?? 0;
    const importing = net >= 0;
    const status = m.meter_status?.state || "unavailable";
    const title = this._config.title || "gPlug Energy Cockpit";
    const hasTariffs = m.import_energy_t1 || m.import_energy_t2 || m.export_energy_t1 || m.export_energy_t2;
    const hasSolar = Boolean(m.inverter_grid_power);
    const peakState = importing ? m.peak_import_today : m.peak_export_today;
    const peakValue = importing ? this._format(m.peak_import_today, 3, 100) : this._formatExactScaled(m.peak_export_today);
    const peakTime = this._peakTime(peakState);

    this.shadowRoot.innerHTML = `
      <style>
        :host { display:block; --blue:#2196f3; --cyan:#00acc1; --amber:#ff9800; --green:#43a047; --red:#e53935; }
        ha-card { overflow:hidden; }
        button { font:inherit; color:inherit; }
        .header { display:flex; justify-content:space-between; align-items:center; padding:14px 20px 8px; }
        .brand { display:flex; align-items:center; gap:11px; min-width:0; }
        .brand-text { min-width:0; }
        .brand-logo { width:46px; height:46px; object-fit:contain; flex:0 0 auto; box-sizing:border-box; padding:4px; border-radius:12px; background:#fff; border:1px solid color-mix(in srgb,#102a43 12%,transparent); }
        .header h2 { margin:0; font-size:20px; font-weight:650; }
        .version { display:block; margin-top:2px; color:var(--secondary-text-color); font-size:9px; }
        .status { padding:5px 10px; border-radius:99px; font-size:12px; font-weight:700; }
        .status.online { color:var(--green); background:color-mix(in srgb,var(--green) 14%,transparent); }
        .status.stale,.status.unavailable { color:var(--red); background:color-mix(in srgb,var(--red) 14%,transparent); }
        .flow { display:grid; grid-template-columns:1fr 1.2fr 1fr; gap:16px; align-items:center; padding:18px 20px 20px; }
        .node { text-align:center; }
        .node .icon { width:64px; height:64px; margin:auto; border-radius:50%; display:grid; place-items:center; background:var(--secondary-background-color); font-size:30px; }
        .node strong { display:block; margin-top:8px; }
        .flow-center { text-align:center; }
        .flow-value { font-size:clamp(28px,7vw,44px); font-weight:750; white-space:nowrap; }
        .flow-label { color:var(--secondary-text-color); font-size:12px; margin-bottom:4px; }
        .arrow { height:5px; border-radius:99px; margin:12px 0 5px; background:linear-gradient(90deg,var(--blue),var(--cyan)); position:relative; }
        .arrow::after { content:""; position:absolute; right:-1px; top:-5px; border-left:11px solid var(--cyan); border-top:7px solid transparent; border-bottom:7px solid transparent; }
        .arrow.export { transform:rotate(180deg); background:linear-gradient(90deg,var(--amber),var(--cyan)); }
        .kpis { display:grid; grid-template-columns:repeat(4,1fr); border-top:1px solid var(--divider-color); border-bottom:1px solid var(--divider-color); }
        .clickable { appearance:none; border:0; background:transparent; cursor:pointer; }
        .kpi { padding:14px 10px; text-align:center; border-right:1px solid var(--divider-color); }
        .kpi:last-child { border-right:0; }
        .kpi span { display:block; color:var(--secondary-text-color); font-size:11px; margin-bottom:5px; }
        .kpi strong { font-size:16px; }
        .kpi small { display:block; min-height:14px; margin-top:4px; color:var(--secondary-text-color); font-size:10px; font-weight:500; }
        .chart { padding:15px 20px 10px; }
        .chart-title { display:flex; justify-content:space-between; color:var(--secondary-text-color); font-size:11px; }
        .spark { display:block; width:100%; height:auto; min-height:150px; margin-top:6px; }
        .spark polyline { fill:none; stroke:url(#gplug-power-line); stroke-width:2.5; stroke-linejoin:round; stroke-linecap:round; vector-effect:non-scaling-stroke; }
        .spark .latest-point { fill:var(--blue); stroke:var(--card-background-color); stroke-width:2; vector-effect:non-scaling-stroke; }
        .spark .grid-line { stroke:color-mix(in srgb,var(--divider-color) 72%,transparent); stroke-width:1; vector-effect:non-scaling-stroke; }
        .spark .grid-line.vertical { stroke-dasharray:2 4; }
        .spark .grid-line.zero { stroke:color-mix(in srgb,var(--primary-text-color) 48%,transparent); stroke-width:1.4; stroke-dasharray:none; }
        .spark .axis { fill:var(--secondary-text-color); font-size:10px; }
        .spark .axis-title { fill:var(--secondary-text-color); font-size:10px; font-weight:700; }
        .chart-empty { height:150px; display:grid; place-items:center; color:var(--secondary-text-color); font-size:12px; }
        .sections { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:14px; padding:10px 20px 20px; }
        .panel { border:1px solid var(--divider-color); border-radius:14px; padding:13px; min-width:0; }
        .panel h3 { margin:0 0 9px; font-size:13px; }
        .panel.tariffs { grid-column:1 / -1; }
        .tariff-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:0 28px; }
        .tariff-legend { display:block; margin:-3px 0 7px; color:var(--secondary-text-color); font-size:9px; }
        .row { width:100%; display:flex; justify-content:space-between; gap:10px; padding:5px 0; }
        .row span { color:var(--secondary-text-color); text-align:left; }
        .row strong { white-space:nowrap; }
        .solar { margin:0 20px 20px; padding:14px; border:1px solid color-mix(in srgb,var(--amber) 45%,var(--divider-color)); border-radius:14px; background:color-mix(in srgb,var(--amber) 5%,transparent); }
        .solar h3 { margin:0 0 10px; font-size:14px; }
        .solar-grid { display:grid; grid-template-columns:repeat(3,1fr); gap:8px; text-align:center; }
        .solar-grid span { display:block; color:var(--secondary-text-color); font-size:11px; }
        .solar-grid strong { display:block; margin-top:5px; }
        .empty { padding:24px; }
        @media(max-width:650px) {
          .flow { grid-template-columns:70px 1fr 70px; padding-left:10px; padding-right:10px; }
          .node .icon { width:48px; height:48px; font-size:23px; }
          .flow-value { font-size:26px; }
          .kpis { grid-template-columns:repeat(2,1fr); }
          .kpi:nth-child(2) { border-right:0; } .kpi:nth-child(-n+2) { border-bottom:1px solid var(--divider-color); }
          .sections { grid-template-columns:1fr; padding-left:12px; padding-right:12px; }
          .panel.tariffs { grid-column:auto; }
          .tariff-grid { grid-template-columns:1fr; }
          .solar { margin-left:12px; margin-right:12px; }
        }
      </style>
      <ha-card>
        <div class="header"><div class="brand"><img class="brand-logo" src="/gplug_energy/gplug-energy-logo.png?v=${GPLUG_CARD_VERSION}" alt=""><div class="brand-text"><h2>${title}</h2><small class="version">v${GPLUG_CARD_VERSION}</small></div></div><span class="status ${status}">${status === "online" ? "● Online" : "● Daten veraltet"}</span></div>
        <div class="flow">
          <div class="node"><div class="icon">⚡</div><strong>Stromnetz</strong></div>
          <div class="flow-center">
            <div class="flow-label">${importing ? "Netzbezug" : "Einspeisung"}</div>
            <div class="flow-value">${importing ? this._format(m.import_power, 2, 1000) : this._formatExactScaled(m.export_power)}</div>
            <div class="arrow ${importing ? "" : "export"}"></div>
          </div>
          <div class="node"><div class="icon">⌂</div><strong>Haus</strong></div>
        </div>
        <div class="kpis">
          ${this._clickable(m.import_today, `<span>Bezug heute</span><strong>${this._format(m.import_today, 3)}</strong>`, "kpi")}
          ${this._clickable(m.export_today, `<span>Einspeisung heute</span><strong>${this._format(m.export_today, 3)}</strong>`, "kpi")}
          ${this._clickable(m.net_cost_today, `<span>Nettokosten heute</span><strong>${this._format(m.net_cost_today, 2)}</strong>`, "kpi")}
          ${this._clickable(peakState, `<span>Spitze heute</span><strong>${peakValue}</strong><small>${peakTime || "Zeit wird ermittelt"}</small>`, "kpi")}
        </div>
        <div class="chart"><div class="chart-title"><span>Live-Netzleistung</span><span>Bezug + / Einspeisung − · alle 10 Min.</span></div>${this._sparkline()}</div>
        <div class="sections">
          <div class="panel"><h3>Energiezähler</h3>
            ${this._energyRow("Netzbezug gesamt", m.import_energy_total)}
            ${this._energyRow("Einspeisung gesamt", m.export_energy_total)}
            ${!m.import_energy_total && !m.export_energy_total ? `<span class="flow-label">Keine Gesamtzähler zugeordnet</span>` : ""}
          </div>
          <div class="panel"><h3>Datenqualität</h3>${this._energyRow("Alter der Daten",m.data_age,0)}${this._energyRow("Bezugsspitze",m.peak_import_today,3,100)}${this._exactScaledRow("Einspeisespitze",m.peak_export_today)}</div>
          ${hasTariffs ? `<div class="panel tariffs"><h3>Tarifzähler</h3><small class="tariff-legend">HT = Hochtarif · NT = Niedertarif</small><div class="tariff-grid">${this._energyRow("Bezug HT",m.import_energy_t1)}${this._energyRow("Bezug NT",m.import_energy_t2)}${this._energyRow("Einspeisung HT",m.export_energy_t1)}${this._energyRow("Einspeisung NT",m.export_energy_t2)}</div></div>` : ""}
        </div>
        ${hasSolar ? `<div class="solar"><h3>Optionaler Wechselrichtervergleich</h3><div class="solar-grid"><div><span>Wechselrichter</span><strong>${this._format(m.inverter_grid_power)}</strong></div><div><span>Abweichung</span><strong>${this._format(m.inverter_absolute_difference)}</strong></div><div><span>Übereinstimmung</span><strong>${this._format(m.inverter_agreement,1)}</strong></div></div></div>` : ""}
      </ha-card>`;

    this.shadowRoot.querySelectorAll("[data-entity]").forEach((element) => {
      element.addEventListener("click", () => {
        if (!element.dataset.entity) return;
        this.dispatchEvent(new CustomEvent("hass-more-info", { bubbles:true, composed:true, detail:{ entityId:element.dataset.entity } }));
      });
    });
  }
}

if (!customElements.get("gplug-energy-card")) customElements.define("gplug-energy-card", GPlugEnergyCard);
window.customCards = window.customCards || [];
window.customCards.push({
  type: "gplug-energy-card",
  name: "gPlug Energy Cockpit",
  description: "Adaptives Smartmeter-Dashboard mit optionalem Wechselrichtervergleich",
  preview: true,
  documentationURL: "https://gplug.ch/",
});
console.info(`%c GPLUG-ENERGY-CARD %c ${GPLUG_CARD_VERSION} `, "color:white;background:#17365d;font-weight:bold", "color:#17365d;background:#d9eaf7");
