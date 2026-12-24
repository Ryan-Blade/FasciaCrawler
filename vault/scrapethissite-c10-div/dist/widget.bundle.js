(() => {
  // vault/scrapethissite-c10-div/source/behavior.js
  function init() {
  }

  // vault/scrapethissite-c10-div/widget-entry.js
  var TAG_NAME = "stratum-scrapethissite-c10-div";
  var WIDGET_STYLES = '/* Extracted by Stratum staticExtractor via CDP (0 rules, 0 custom properties) */\n\n:host {\n  display: block;\n  box-sizing: border-box;\n}\n\n*, *::before, *::after {\n  box-sizing: border-box;\n}\n\n[data-stratum-shim="true"] {\n  display: contents;\n}\n';
  var WIDGET_MARKUP = "\n";
  var StratumExtractedWidget = class extends HTMLElement {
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
    customElements.define(TAG_NAME, StratumExtractedWidget);
  }
})();
