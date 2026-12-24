(() => {
  // vault/news-ycombinator-c2-td/source/behavior.js
  function init() {
  }

  // vault/news-ycombinator-c2-td/widget-entry.js
  var TAG_NAME = "stratum-news-ycombinator-c2-td";
  var WIDGET_STYLES = '/* Extracted by Stratum staticExtractor via CDP (1 rules, 0 custom properties) */\n\n:host {\n  display: block;\n  box-sizing: border-box;\n  font-family: Verdana, Geneva, sans-serif;\n  font-size: 10pt;\n  color: #828282;\n}\n\n*, *::before, *::after {\n  box-sizing: border-box;\n}\n\n[data-stratum-shim="true"] {\n  display: contents;\n}\n\na:link {\n  color:#000000;\n  text-decoration:none;\n}\n';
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
