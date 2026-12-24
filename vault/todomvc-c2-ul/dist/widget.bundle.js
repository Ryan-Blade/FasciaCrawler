(() => {
  // vault/todomvc-c2-ul/source/behavior.js
  function init() {
  }

  // vault/todomvc-c2-ul/widget-entry.js
  var TAG_NAME = "stratum-todomvc-c2-ul";
  var WIDGET_STYLES = '/* Extracted by Stratum staticExtractor via CDP (5 rules, 0 custom properties) */\n\n:host {\n  display: block;\n  box-sizing: border-box;\n  line-height: 1.4em;\n  color: #111111;\n}\n\n*, *::before, *::after {\n  box-sizing: border-box;\n}\n\n[data-stratum-shim="true"] {\n  display: contents;\n}\n\n.learn ul {\n  padding:0;\n  margin:0 0 30px 25px;\n}\n\n.learn li {\n  line-height:20px;\n}\n\n.learn a {\n  font-weight:normal;\n  text-decoration:none;\n  color:#b83f45;\n}\n\n.learn a:hover {\n  text-decoration:underline;\n  color:#787e7e;\n}\n\n:focus, .toggle:focus + label, .toggle-all:focus + label {\n  box-shadow:0 0 2px 2px #CF7D7D;\n  outline:0;\n}\n';
  var WIDGET_MARKUP = '<ul>  <li> <a href="https://preactjs.com/guide/v10/getting-started">Getting Started</a> </li>  <li> <a href="https://preactjs.com/tutorial/">Tutorial</a> </li>  </ul>\n';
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
