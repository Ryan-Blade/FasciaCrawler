(() => {
  // vault/sample-c2-cart-drawer/source/behavior.js
  function init(shadowRoot) {
    const state = {};
    function qs(selector) {
      return shadowRoot.querySelector(selector);
    }
    function render() {
      const total = 0;
    }
    render();
  }

  // vault/sample-c2-cart-drawer/widget-entry.js
  var TAG_NAME = "stratum-sample-c2-cart-drawer";
  var WIDGET_STYLES = '/* Extracted by Stratum staticExtractor via CDP (4 rules, 3 custom properties) */\n\n:host {\n  display: block;\n  box-sizing: border-box;\n  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;\n  color: var(--text);\n  line-height: 1.5;\n  --accent: #2563eb;\n  --text: #1b2230;\n  --accent-hover: #1d4ed8;\n}\n\n*, *::before, *::after {\n  box-sizing: border-box;\n}\n\n[data-stratum-shim="true"] {\n  display: contents;\n}\n\n* {\n  box-sizing: border-box;\n  margin: 0;\n  padding: 0;\n}\n\n.checkout-btn {\n  display: inline-flex;\n  align-items: center;\n  gap: 8px;\n  padding: 8px 16px;\n  border: none;\n  border-radius: 6px;\n  background-color: var(--accent);\n  color: #ffffff;\n  font-size: 0.9rem;\n  font-weight: 600;\n  cursor: pointer;\n  white-space: nowrap;\n}\n\n.checkout-btn:hover {\n  background-color: var(--accent-hover);\n}\n\n.cart-badge {\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  min-width: 20px;\n  height: 20px;\n  padding: 0 6px;\n  border-radius: 999px;\n  background-color: rgba(255, 255, 255, 0.22);\n  font-size: 0.78rem;\n  font-weight: 700;\n}\n';
  var WIDGET_MARKUP = '<button id="checkout-btn" class="checkout-btn" type="button" aria-haspopup="dialog" aria-controls="cart-drawer">\n        <span>Checkout</span>\n        <span id="cart-badge" class="cart-badge">0</span>\n      </button>';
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
