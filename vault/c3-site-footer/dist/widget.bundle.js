(() => {
  // vault/c3-site-footer/source/behavior.js
  function init(_shadowRoot) {
  }

  // vault/c3-site-footer/widget-entry.js
  var TAG_NAME = "stratum-c3-site-footer";
  var WIDGET_STYLES = '/* Extracted by Stratum staticExtractor via CDP (9 rules, 1 custom properties) */\n\n:host {\n  display: block;\n  box-sizing: border-box;\n  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;\n  color: var(--text);\n  line-height: 1.5;\n  --text: #1b2230;\n}\n\n*, *::before, *::after {\n  box-sizing: border-box;\n}\n\n[data-stratum-shim="true"] {\n  display: contents;\n}\n\n* {\n  box-sizing: border-box;\n  margin: 0;\n  padding: 0;\n}\n\n.site-footer {\n  background-color: #111827;\n  color: #d1d5db;\n  padding: 40px 32px;\n  margin-top: 64px;\n}\n\n.footer-inner {\n  max-width: 1120px;\n  margin: 0 auto;\n  display: grid;\n  grid-template-columns: 2fr 1fr 1fr;\n  gap: 32px;\n}\n\n.footer-heading {\n  font-size: 0.95rem;\n  font-weight: 700;\n  color: #ffffff;\n  margin-bottom: 10px;\n}\n\n.footer-copy {\n  font-size: 0.88rem;\n  color: #9ca3af;\n  max-width: 360px;\n}\n\n.footer-list {\n  list-style: none;\n  display: flex;\n  flex-direction: column;\n  gap: 8px;\n}\n\n.footer-link {\n  color: #9ca3af;\n  text-decoration: none;\n  font-size: 0.88rem;\n}\n\n.footer-link:hover {\n  color: #ffffff;\n}\n\n.footer-bottom {\n  max-width: 1120px;\n  margin: 28px auto 0;\n  padding-top: 20px;\n  border-top: 1px solid #374151;\n  font-size: 0.82rem;\n  color: #9ca3af;\n}\n';
  var WIDGET_MARKUP = '<footer id="site-footer" class="site-footer">\n    <div class="footer-inner">\n      <div>\n        <h3 class="footer-heading">Stratum Store</h3>\n        <p class="footer-copy">Thoughtfully designed desk objects crafted for clarity, durability, and quiet workspaces.</p>\n      </div>\n\n      <div>\n        <h3 class="footer-heading">Store</h3>\n        <ul class="footer-list">\n          <li><a href="#catalog" class="footer-link">All Products</a></li>\n          <li><a href="#shipping" class="footer-link">Shipping Info</a></li>\n          <li><a href="#returns" class="footer-link">Returns</a></li>\n        </ul>\n      </div>\n\n      <div>\n        <h3 class="footer-heading">Company</h3>\n        <ul class="footer-list">\n          <li><a href="#privacy" class="footer-link">Privacy Policy</a></li>\n          <li><a href="#terms" class="footer-link">Terms of Service</a></li>\n          <li><a href="#contact" class="footer-link">Contact Us</a></li>\n        </ul>\n      </div>\n    </div>\n\n    <div class="footer-bottom">\n      <p>\xA9 2026 Stratum Store. All rights reserved.</p>\n    </div>\n  </footer>\n';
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
