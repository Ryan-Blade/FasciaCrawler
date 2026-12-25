(() => {
  // vault/pricing-widget/source/behavior.js
  function init(shadowRoot) {
    const state = {
      toggleOn: false,
      activeOption: 'button[data-plan="pro"]',
      count: 3
    };
    const PRICE_TABLE = {
      'button[data-plan="starter"]': {
        "off": 15,
        "on": 12
      },
      'button[data-plan="pro"]': {
        "off": 30,
        "on": 24
      },
      'button[data-plan="team"]': {
        "off": 50,
        "on": 40
      }
    };
    const SUMMARY_CONFIG = {
      "selector": "#billing-status",
      "delim": " \xB7 ",
      "segments": [
        {
          "kind": "tabLabel",
          "map": {
            'button[data-plan="pro"]': "Pro",
            'button[data-plan="starter"]': "Starter",
            'button[data-plan="team"]': "Team"
          }
        },
        {
          "kind": "counter",
          "singular": " seat",
          "plural": " seats"
        },
        {
          "kind": "toggleText",
          "off": {
            "mode": "literal",
            "text": "Monthly"
          },
          "on": {
            "mode": "scaledTotal",
            "before": "Annual (billed $",
            "after": "/yr)",
            "multiplier": 12
          }
        }
      ]
    };
    const TOGGLE_CONFIG = {
      "selector": "#billing-toggle",
      "initial": false,
      "classFlips": [
        {
          "selector": "#billing-toggle",
          "className": "is-annual",
          "whenOn": true
        },
        {
          "selector": "#save-badge",
          "className": "is-visible",
          "whenOn": true
        }
      ],
      "attrFlips": [
        {
          "selector": "#billing-toggle",
          "attr": "aria-checked",
          "offValue": "false",
          "onValue": "true"
        }
      ],
      "textFlips": [
        {
          "selector": 'button[data-plan="starter"] > div.plan-price-row:nth-of-type(2) > span.plan-amount:nth-of-type(1)',
          "offValue": "$15",
          "onValue": "$12"
        },
        {
          "selector": 'button[data-plan="pro"] > div.plan-price-row:nth-of-type(2) > span.plan-amount:nth-of-type(1)',
          "offValue": "$30",
          "onValue": "$24"
        },
        {
          "selector": 'button[data-plan="team"] > div.plan-price-row:nth-of-type(2) > span.plan-amount:nth-of-type(1)',
          "offValue": "$50",
          "onValue": "$40"
        }
      ]
    };
    const TAB_CONFIG = {
      "activeClass": "is-selected",
      "ariaAttr": "aria-pressed",
      "initialActive": 'button[data-plan="pro"]',
      "options": [
        'button[data-plan="starter"]',
        'button[data-plan="pro"]',
        'button[data-plan="team"]'
      ]
    };
    const COUNTER_CONFIG = {
      "selector": "#seat-count",
      "initial": 3,
      "min": 1,
      "max": null,
      "actions": [
        {
          "selector": "#seat-dec",
          "delta": -1
        },
        {
          "selector": "#seat-inc",
          "delta": 1
        }
      ]
    };
    function qs(selector) {
      return shadowRoot.querySelector(selector);
    }
    function render() {
      for (const flip of TOGGLE_CONFIG.classFlips) {
        const el = qs(flip.selector);
        if (el) el.classList.toggle(flip.className, flip.whenOn ? state.toggleOn : !state.toggleOn);
      }
      for (const attrFlip of TOGGLE_CONFIG.attrFlips) {
        const el = qs(attrFlip.selector);
        if (el) el.setAttribute(attrFlip.attr, state.toggleOn ? attrFlip.onValue : attrFlip.offValue);
      }
      for (const textFlip of TOGGLE_CONFIG.textFlips) {
        const el = qs(textFlip.selector);
        if (el) el.textContent = state.toggleOn ? textFlip.onValue : textFlip.offValue;
      }
      for (const optSelector of TAB_CONFIG.options) {
        const el = qs(optSelector);
        const isActive = optSelector === state.activeOption;
        if (!el) continue;
        el.classList.toggle(TAB_CONFIG.activeClass, isActive);
        if (TAB_CONFIG.ariaAttr) el.setAttribute(TAB_CONFIG.ariaAttr, isActive ? "true" : "false");
      }
      const counterEl = qs(COUNTER_CONFIG.selector);
      if (counterEl) counterEl.textContent = String(state.count);
      const unitPrice = (PRICE_TABLE[state.activeOption] || { off: 0, on: 0 })[state.toggleOn ? "on" : "off"];
      const total = unitPrice * state.count;
      const totalEl = qs("#total-price");
      if (totalEl) totalEl.textContent = "$" + total + "/mo";
      const summaryEl = qs(SUMMARY_CONFIG.selector);
      if (summaryEl) {
        const parts = SUMMARY_CONFIG.segments.map((seg) => {
          if (seg.kind === "literal") return seg.value;
          if (seg.kind === "tabLabel") return seg.map[state.activeOption] || "";
          if (seg.kind === "counter") return state.count + (Math.abs(state.count) === 1 ? seg.singular : seg.plural);
          if (seg.kind === "toggleText") {
            const tpl = state.toggleOn ? seg.on : seg.off;
            if (tpl.mode === "scaledTotal") return tpl.before + total * tpl.multiplier + tpl.after;
            return tpl.text;
          }
          return "";
        });
        summaryEl.textContent = parts.join(SUMMARY_CONFIG.delim);
      }
    }
    const toggleEl = qs(TOGGLE_CONFIG.selector);
    if (toggleEl) {
      toggleEl.addEventListener("click", () => {
        state.toggleOn = !state.toggleOn;
        render();
      });
    }
    for (const optSelector of TAB_CONFIG.options) {
      const el = qs(optSelector);
      if (!el) continue;
      el.addEventListener("click", () => {
        state.activeOption = optSelector;
        render();
      });
    }
    for (const act of COUNTER_CONFIG.actions) {
      const el = qs(act.selector);
      if (!el) continue;
      el.addEventListener("click", () => {
        let next = state.count + act.delta;
        if (COUNTER_CONFIG.min !== null) next = Math.max(COUNTER_CONFIG.min, next);
        if (COUNTER_CONFIG.max !== null) next = Math.min(COUNTER_CONFIG.max, next);
        state.count = next;
        render();
      });
    }
    render();
  }

  // vault/pricing-widget/widget-entry.js
  var TAG_NAME = "stratum-pricing-widget";
  var WIDGET_STYLES = '/* Extracted by Stratum staticExtractor via CDP (41 rules, 11 custom properties) */\n\n:host {\n  display: block;\n  box-sizing: border-box;\n  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;\n  color: var(--text);\n  line-height: 1.5;\n  --surface: #ffffff;\n  --border: #cbd5e1;\n  --shadow: 0 12px 32px rgba(15, 23, 42, 0.08);\n  --text: #0f172a;\n  --muted: #475569;\n  --border-strong: #94a3b8;\n  --badge-bg: #dcfce7;\n  --badge-fg: #166534;\n  --radius: 14px;\n  --accent: #4f46e5;\n  --accent-soft: #eef2ff;\n}\n\n*, *::before, *::after {\n  box-sizing: border-box;\n}\n\n[data-stratum-shim="true"] {\n  display: contents;\n}\n\n* {\n  box-sizing: border-box;\n  margin: 0;\n  padding: 0;\n}\n\n.pricing-widget {\n  width: 100%;\n  max-width: 960px;\n  background-color: var(--surface);\n  border: 1px solid var(--border);\n  border-radius: 18px;\n  box-shadow: var(--shadow);\n  overflow: hidden;\n}\n\n.pricing-header {\n  padding: 28px 32px 22px;\n  border-bottom: 1px solid #e2e8f0;\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 20px;\n  flex-wrap: wrap;\n}\n\n.pricing-title {\n  font-size: 1.5rem;\n  font-weight: 700;\n  letter-spacing: -0.02em;\n}\n\n.pricing-subtitle {\n  font-size: 0.92rem;\n  color: var(--muted);\n  margin-top: 2px;\n}\n\n.billing-bar {\n  display: flex;\n  align-items: center;\n  gap: 10px;\n}\n\n.billing-label {\n  font-size: 0.88rem;\n  font-weight: 600;\n  color: var(--muted);\n}\n\n.billing-toggle {\n  position: relative;\n  width: 52px;\n  height: 28px;\n  border-radius: 999px;\n  border: 1px solid var(--border-strong);\n  background-color: #e2e8f0;\n  cursor: pointer;\n  padding: 0;\n  transition: background-color 0.2s ease, border-color 0.2s ease;\n}\n\n.billing-toggle::after {\n  content: "";\n  position: absolute;\n  top: 3px;\n  left: 3px;\n  width: 20px;\n  height: 20px;\n  border-radius: 50%;\n  background-color: #ffffff;\n  box-shadow: 0 2px 6px rgba(15, 23, 42, 0.2);\n  transition: transform 0.2s ease;\n}\n\n.save-badge {\n  display: inline-flex;\n  align-items: center;\n  padding: 4px 10px;\n  border-radius: 999px;\n  background-color: var(--badge-bg);\n  color: var(--badge-fg);\n  font-size: 0.76rem;\n  font-weight: 700;\n  letter-spacing: 0.01em;\n  opacity: 0;\n  visibility: hidden;\n  transform: translateY(-2px);\n  transition: opacity 0.18s ease, visibility 0.18s ease, transform 0.18s ease;\n}\n\n.plans-grid {\n  display: grid;\n  grid-template-columns: repeat(3, minmax(0, 1fr));\n  gap: 18px;\n  padding: 26px 32px;\n}\n\n.plan-card {\n  appearance: none;\n  text-align: left;\n  font-family: inherit;\n  color: inherit;\n  display: flex;\n  flex-direction: column;\n  gap: 12px;\n  padding: 22px;\n  border-radius: var(--radius);\n  border: 2px solid #e2e8f0;\n  background-color: var(--surface);\n  cursor: pointer;\n  transition: border-color 0.16s ease, background-color 0.16s ease, box-shadow 0.16s ease;\n}\n\n.plan-card:hover {\n  border-color: #a5b4fc;\n}\n\n.plan-head {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 8px;\n}\n\n.plan-name {\n  font-size: 1.08rem;\n  font-weight: 700;\n}\n\n.plan-price-row {\n  display: flex;\n  align-items: baseline;\n  gap: 4px;\n}\n\n.plan-amount {\n  font-size: 2rem;\n  font-weight: 800;\n  letter-spacing: -0.03em;\n  color: var(--text);\n}\n\n.plan-unit {\n  font-size: 0.85rem;\n  color: var(--muted);\n}\n\n.plan-features {\n  list-style: none;\n  display: flex;\n  flex-direction: column;\n  gap: 7px;\n  font-size: 0.86rem;\n  color: var(--muted);\n  margin-top: 2px;\n}\n\n.plan-features li::before {\n  content: "\u2713 ";\n  color: var(--accent);\n  font-weight: 700;\n}\n\n.plan-pill {\n  font-size: 0.7rem;\n  font-weight: 700;\n  text-transform: uppercase;\n  letter-spacing: 0.04em;\n  padding: 2px 8px;\n  border-radius: 999px;\n  background-color: var(--accent);\n  color: #ffffff;\n}\n\n.plan-card.is-selected {\n  border-color: var(--accent);\n  background-color: var(--accent-soft);\n  box-shadow: 0 6px 20px rgba(79, 70, 229, 0.14);\n}\n\n.summary-footer {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 20px;\n  flex-wrap: wrap;\n  padding: 20px 32px;\n  background-color: #f8fafc;\n  border-top: 1px solid #e2e8f0;\n}\n\n.summary-meta {\n  display: flex;\n  flex-direction: column;\n  gap: 2px;\n  min-width: 220px;\n}\n\n.summary-eyebrow {\n  font-size: 0.72rem;\n  font-weight: 700;\n  text-transform: uppercase;\n  letter-spacing: 0.06em;\n  color: var(--muted);\n}\n\n.summary-text {\n  font-size: 0.96rem;\n  font-weight: 600;\n  color: var(--text);\n}\n\n.stepper-group {\n  display: flex;\n  align-items: center;\n  gap: 10px;\n}\n\n.stepper-label {\n  font-size: 0.84rem;\n  font-weight: 600;\n  color: var(--muted);\n}\n\n.seat-stepper {\n  display: inline-flex;\n  align-items: center;\n  border: 1px solid var(--border);\n  border-radius: 8px;\n  background-color: var(--surface);\n  overflow: hidden;\n}\n\n.stepper-btn {\n  width: 34px;\n  height: 34px;\n  border: none;\n  background-color: var(--surface);\n  color: var(--text);\n  font-size: 1.1rem;\n  font-weight: 700;\n  cursor: pointer;\n}\n\n.stepper-btn:hover {\n  background-color: #eef2ff;\n  color: var(--accent);\n}\n\n.seat-count {\n  min-width: 38px;\n  text-align: center;\n  font-size: 0.95rem;\n  font-weight: 700;\n  border-left: 1px solid #e2e8f0;\n  border-right: 1px solid #e2e8f0;\n  line-height: 34px;\n}\n\n.total-box {\n  display: flex;\n  flex-direction: column;\n  align-items: flex-end;\n  min-width: 130px;\n}\n\n.total-price {\n  font-size: 1.45rem;\n  font-weight: 800;\n  color: var(--accent);\n  letter-spacing: -0.02em;\n}\n\n.billing-toggle.is-annual {\n  background-color: var(--accent);\n  border-color: var(--accent);\n}\n\n.billing-toggle.is-annual::after {\n  transform: translateX(24px);\n}\n\n.billing-toggle:focus-visible {\n  outline: 2px solid var(--accent);\n  outline-offset: 2px;\n}\n\n.save-badge.is-visible {\n  opacity: 1;\n  visibility: visible;\n  transform: translateY(0px);\n}\n\n.plan-card:focus-visible {\n  outline: 2px solid var(--accent);\n  outline-offset: 2px;\n}\n\n.plan-card.is-selected {\n  border-color: var(--accent);\n  background-color: var(--accent-soft);\n  box-shadow: rgba(79, 70, 229, 0.14) 0px 6px 20px;\n}\n\n.stepper-btn:focus-visible {\n  outline: 2px solid var(--accent);\n  outline-offset: -2px;\n}\n';
  var WIDGET_MARKUP = '<section id="pricing-widget" class="pricing-widget" aria-label="Pricing and plan switcher">\n    <header class="pricing-header">\n      <div>\n        <h1 class="pricing-title">Simple, transparent pricing</h1>\n        <p class="pricing-subtitle">Choose a plan and scale seats as your team grows.</p>\n      </div>\n\n      <div class="billing-bar">\n        <span class="billing-label">Monthly</span>\n        <button id="billing-toggle" class="billing-toggle" type="button" role="switch" aria-checked="false" aria-label="Toggle annual billing"></button>\n        <span id="billing-period-label" class="billing-label">Annual</span>\n        <span id="save-badge" class="save-badge" aria-live="polite">Save 20%</span>\n      </div>\n    </header>\n\n    <div class="plans-grid" role="group" aria-label="Select a plan">\n      <button type="button" class="plan-card" data-plan="starter" aria-pressed="false">\n        <div class="plan-head">\n          <span class="plan-name">Starter</span>\n        </div>\n        <div class="plan-price-row">\n          <span class="plan-amount">$15</span>\n          <span class="plan-unit">/ seat / mo</span>\n        </div>\n        <ul class="plan-features">\n          <li>Up to 5 projects</li>\n          <li>Basic analytics &amp; exports</li>\n          <li>Email support</li>\n        </ul>\n      </button>\n\n      <button type="button" class="plan-card is-selected" data-plan="pro" aria-pressed="true">\n        <div class="plan-head">\n          <span class="plan-name">Pro</span>\n          <span class="plan-pill">Popular</span>\n        </div>\n        <div class="plan-price-row">\n          <span class="plan-amount">$30</span>\n          <span class="plan-unit">/ seat / mo</span>\n        </div>\n        <ul class="plan-features">\n          <li>Unlimited projects</li>\n          <li>Automated workflows &amp; API</li>\n          <li>Priority chat support</li>\n        </ul>\n      </button>\n\n      <button type="button" class="plan-card" data-plan="team" aria-pressed="false">\n        <div class="plan-head">\n          <span class="plan-name">Team</span>\n        </div>\n        <div class="plan-price-row">\n          <span class="plan-amount">$50</span>\n          <span class="plan-unit">/ seat / mo</span>\n        </div>\n        <ul class="plan-features">\n          <li>SSO &amp; audit logs</li>\n          <li>Shared component vaults</li>\n          <li>Dedicated account lead</li>\n        </ul>\n      </button>\n    </div>\n\n    <footer id="selected-plan-summary" class="summary-footer">\n      <div class="summary-meta">\n        <span class="summary-eyebrow">Selected Plan</span>\n        <span id="billing-status" class="summary-text">Pro \xB7 3 seats \xB7 Monthly</span>\n      </div>\n\n      <div class="stepper-group">\n        <span class="stepper-label">Seats</span>\n        <div class="seat-stepper">\n          <button id="seat-dec" class="stepper-btn" type="button" aria-label="Decrease seats">\u2212</button>\n          <span id="seat-count" class="seat-count" aria-live="polite">3</span>\n          <button id="seat-inc" class="stepper-btn" type="button" aria-label="Increase seats">+</button>\n        </div>\n      </div>\n\n      <div class="total-box">\n        <span class="summary-eyebrow">Estimated Total</span>\n        <span id="total-price" class="total-price">$90/mo</span>\n      </div>\n    </footer>\n  </section>';
  var StratumReplicatedWidget = class extends HTMLElement {
    connectedCallback() {
      if (this.shadowRoot) return;
      const shadow = this.attachShadow({ mode: "open" });
      const styleEl = document.createElement("style");
      styleEl.textContent = WIDGET_STYLES;
      shadow.appendChild(styleEl);
      const template = document.createElement("template");
      template.innerHTML = WIDGET_MARKUP;
      shadow.appendChild(template.content.cloneNode(true));
      if (typeof init === "function") {
        init(shadow);
      }
    }
  };
  if (!customElements.get(TAG_NAME)) {
    customElements.define(TAG_NAME, StratumReplicatedWidget);
  }
})();
