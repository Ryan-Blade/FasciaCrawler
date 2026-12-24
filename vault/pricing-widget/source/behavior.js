// Clean-room behavioral synthesis generated from trace.json (never read original JS).
// All DOM queries are scoped strictly to shadowRoot.
export function init(shadowRoot) {
  const state = {
    toggleOn: false,
    activeOption: "button[data-plan=\"pro\"]",
    count: 3,
  };

  const PRICE_TABLE = {
    "button[data-plan=\"starter\"]": {
      "off": 15,
      "on": 12
    },
    "button[data-plan=\"pro\"]": {
      "off": 30,
      "on": 24
    },
    "button[data-plan=\"team\"]": {
      "off": 50,
      "on": 40
    }
  };

  const SUMMARY_CONFIG = {
    "selector": "#billing-status",
    "delim": " · ",
    "segments": [
      {
        "kind": "tabLabel",
        "map": {
          "button[data-plan=\"pro\"]": "Pro",
          "button[data-plan=\"starter\"]": "Starter",
          "button[data-plan=\"team\"]": "Team"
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
        "selector": "button[data-plan=\"starter\"] > div.plan-price-row:nth-of-type(2) > span.plan-amount:nth-of-type(1)",
        "offValue": "$15",
        "onValue": "$12"
      },
      {
        "selector": "button[data-plan=\"pro\"] > div.plan-price-row:nth-of-type(2) > span.plan-amount:nth-of-type(1)",
        "offValue": "$30",
        "onValue": "$24"
      },
      {
        "selector": "button[data-plan=\"team\"] > div.plan-price-row:nth-of-type(2) > span.plan-amount:nth-of-type(1)",
        "offValue": "$50",
        "onValue": "$40"
      }
    ]
  };

  const TAB_CONFIG = {
    "activeClass": "is-selected",
    "ariaAttr": "aria-pressed",
    "initialActive": "button[data-plan=\"pro\"]",
    "options": [
      "button[data-plan=\"starter\"]",
      "button[data-plan=\"pro\"]",
      "button[data-plan=\"team\"]"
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
          if (tpl.mode === "scaledTotal") return tpl.before + (total * tpl.multiplier) + tpl.after;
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
