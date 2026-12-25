(() => {
  // vault/c1-catalog/source/behavior.js
  function init(shadowRoot) {
    const searchForm = shadowRoot.getElementById("search-form");
    const searchInput = shadowRoot.getElementById("search-input");
    const searchStatusEl = shadowRoot.getElementById("search-status");
    const productCards = shadowRoot.querySelectorAll(".product-card");
    function filterProducts(query) {
      const term = query.trim().toLowerCase();
      let visibleCount = 0;
      productCards.forEach(function(card) {
        const title = card.querySelector(".product-title").textContent.toLowerCase();
        const desc = card.querySelector(".product-desc").textContent.toLowerCase();
        const match = term === "" || title.indexOf(term) !== -1 || desc.indexOf(term) !== -1;
        if (match) {
          card.classList.remove("is-hidden");
          visibleCount += 1;
        } else {
          card.classList.add("is-hidden");
        }
      });
      if (term === "") {
        searchStatusEl.textContent = "";
      } else if (visibleCount === 0) {
        searchStatusEl.textContent = 'No products matched "' + query.trim() + '".';
      } else {
        searchStatusEl.textContent = "Showing " + visibleCount + " matching product(s).";
      }
    }
    searchForm.addEventListener("submit", function(event) {
      event.preventDefault();
      filterProducts(searchInput.value);
    });
    searchInput.addEventListener("input", function() {
      filterProducts(searchInput.value);
    });
  }

  // vault/c1-catalog/widget-entry.js
  var TAG_NAME = "stratum-c1-catalog";
  var WIDGET_STYLES = '/* Extracted by Stratum staticExtractor via CDP (25 rules, 9 custom properties) */\n\n:host {\n  display: block;\n  box-sizing: border-box;\n  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;\n  color: var(--text);\n  line-height: 1.5;\n  --text: #1b2230;\n  --border: #dfe3ea;\n  --bg: #f6f7f9;\n  --accent: #2563eb;\n  --surface: #ffffff;\n  --muted: #5a6578;\n  --radius: 10px;\n  --shadow: 0 4px 16px rgba(15, 23, 42, 0.08);\n  --accent-hover: #1d4ed8;\n}\n\n*, *::before, *::after {\n  box-sizing: border-box;\n}\n\n[data-stratum-shim="true"] {\n  display: contents;\n}\n\n* {\n  box-sizing: border-box;\n  margin: 0;\n  padding: 0;\n}\n\n.nav-controls {\n  display: flex;\n  align-items: center;\n  gap: 14px;\n}\n\n.search-form {\n  display: flex;\n  align-items: center;\n  gap: 8px;\n}\n\n.search-input {\n  width: 220px;\n  padding: 8px 12px;\n  border: 1px solid var(--border);\n  border-radius: 6px;\n  font-size: 0.9rem;\n  color: var(--text);\n  background-color: var(--bg);\n}\n\n.search-input:focus {\n  outline: 2px solid var(--accent);\n  outline-offset: 1px;\n  background-color: var(--surface);\n}\n\n.search-submit {\n  padding: 8px 14px;\n  border: 1px solid var(--border);\n  border-radius: 6px;\n  background-color: var(--surface);\n  color: var(--text);\n  font-size: 0.9rem;\n  font-weight: 500;\n  cursor: pointer;\n}\n\n.search-submit:hover {\n  background-color: var(--bg);\n}\n\n.catalog-section {\n  flex: 1;\n  width: 100%;\n  max-width: 1120px;\n  margin: 64px auto 80px;\n  padding: 0 24px;\n}\n\n.catalog-heading {\n  font-size: 1.5rem;\n  font-weight: 700;\n  margin-bottom: 8px;\n}\n\n.catalog-subheading {\n  font-size: 0.95rem;\n  color: var(--muted);\n  margin-bottom: 28px;\n}\n\n.product-grid {\n  display: grid;\n  grid-template-columns: repeat(3, minmax(0, 1fr));\n  gap: 24px;\n}\n\n.product-card {\n  display: flex;\n  flex-direction: column;\n  background-color: var(--surface);\n  border: 1px solid var(--border);\n  border-radius: var(--radius);\n  overflow: hidden;\n  box-shadow: var(--shadow);\n}\n\n.product-media {\n  width: 100%;\n  height: 180px;\n  display: flex;\n  align-items: center;\n  justify-content: center;\n  background: linear-gradient(135deg, #eef2ff 0%, #e0f2fe 100%);\n  border-bottom: 1px solid var(--border);\n}\n\n.product-body {\n  display: flex;\n  flex-direction: column;\n  flex: 1;\n  padding: 20px;\n  gap: 10px;\n}\n\n.product-title {\n  font-size: 1.1rem;\n  font-weight: 600;\n  color: var(--text);\n}\n\n.product-desc {\n  font-size: 0.9rem;\n  color: var(--muted);\n  flex: 1;\n}\n\n.product-footer {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  margin-top: 8px;\n}\n\n.product-price {\n  font-size: 1.1rem;\n  font-weight: 700;\n  color: var(--text);\n}\n\n.search-status {\n  margin-top: 16px;\n  font-size: 0.9rem;\n  color: var(--muted);\n  min-height: 22px;\n}\n\n.checkout-btn {\n  display: inline-flex;\n  align-items: center;\n  gap: 8px;\n  padding: 8px 16px;\n  border: none;\n  border-radius: 6px;\n  background-color: var(--accent);\n  color: #ffffff;\n  font-size: 0.9rem;\n  font-weight: 600;\n  cursor: pointer;\n  white-space: nowrap;\n}\n\n.checkout-btn:hover {\n  background-color: var(--accent-hover);\n}\n\n.cart-badge {\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  min-width: 20px;\n  height: 20px;\n  padding: 0 6px;\n  border-radius: 999px;\n  background-color: rgba(255, 255, 255, 0.22);\n  font-size: 0.78rem;\n  font-weight: 700;\n}\n\n.product-add-btn {\n  padding: 8px 14px;\n  border: 1px solid var(--accent);\n  border-radius: 6px;\n  background-color: var(--surface);\n  color: var(--accent);\n  font-size: 0.88rem;\n  font-weight: 600;\n  cursor: pointer;\n}\n\n.product-add-btn:hover {\n  background-color: var(--accent);\n  color: #ffffff;\n}\n\n.product-card.is-hidden {\n  display: none;\n}\n';
  var WIDGET_MARKUP = '<div class="nav-controls">\n      <form id="search-form" class="search-form" role="search">\n        <input id="search-input" class="search-input" type="search" name="q" placeholder="Search products..." aria-label="Search products">\n        <button id="search-submit" class="search-submit" type="submit">Search</button>\n      </form>\n\n      <button id="checkout-btn" class="checkout-btn" type="button" aria-haspopup="dialog" aria-controls="cart-drawer">\n        <span>Checkout</span>\n        <span id="cart-badge" class="cart-badge">0</span>\n      </button>\n    </div>\n\n<main id="catalog" class="catalog-section">\n    <h1 class="catalog-heading">Desk Essentials</h1>\n    <p class="catalog-subheading">Three minimalist accessories built for focused daily work.</p>\n\n    <section id="product-grid" class="product-grid" aria-label="Product catalog">\n      <article class="product-card" data-product-id="prod-lamp" data-name="Lumen Desk Lamp" data-price="64">\n        <div class="product-media">\n          <svg width="96" height="96" viewBox="0 0 96 96" aria-hidden="true">\n            <rect x="28" y="72" width="40" height="8" rx="4" fill="#1e3a8a"></rect>\n            <line x1="48" y1="72" x2="36" y2="38" stroke="#1e3a8a" stroke-width="5" stroke-linecap="round"></line>\n            <polygon points="24,42 54,18 68,32 38,52" fill="#3b82f6"></polygon>\n          </svg>\n        </div>\n        <div class="product-body">\n          <h2 class="product-title">Lumen Desk Lamp</h2>\n          <p class="product-desc">Matte aluminum task lamp with warm-to-cool dimming and weighted base.</p>\n          <div class="product-footer">\n            <span class="product-price">$64.00</span>\n            <button class="product-add-btn" type="button" data-product-id="prod-lamp">Add to Cart</button>\n          </div>\n        </div>\n      </article>\n\n      <article class="product-card" data-product-id="prod-stand" data-name="Arc Laptop Stand" data-price="49">\n        <div class="product-media">\n          <svg width="96" height="96" viewBox="0 0 96 96" aria-hidden="true">\n            <polygon points="18,68 78,68 68,74 28,74" fill="#1e3a8a"></polygon>\n            <polygon points="22,64 62,28 74,34 38,66" fill="#3b82f6"></polygon>\n            <line x1="30" y1="68" x2="58" y2="44" stroke="#1e3a8a" stroke-width="4" stroke-linecap="round"></line>\n          </svg>\n        </div>\n        <div class="product-body">\n          <h2 class="product-title">Arc Laptop Stand</h2>\n          <p class="product-desc">Anodized riser elevating 13\u201316 inch laptops for ergonomic eye-level posture.</p>\n          <div class="product-footer">\n            <span class="product-price">$49.00</span>\n            <button class="product-add-btn" type="button" data-product-id="prod-stand">Add to Cart</button>\n          </div>\n        </div>\n      </article>\n\n      <article class="product-card" data-product-id="prod-mat" data-name="Slate Wool Desk Mat" data-price="38">\n        <div class="product-media">\n          <svg width="96" height="96" viewBox="0 0 96 96" aria-hidden="true">\n            <rect x="14" y="30" width="68" height="36" rx="6" fill="#3b82f6"></rect>\n            <rect x="20" y="36" width="56" height="24" rx="4" fill="#1e3a8a" opacity="0.35"></rect>\n          </svg>\n        </div>\n        <div class="product-body">\n          <h2 class="product-title">Slate Wool Desk Mat</h2>\n          <p class="product-desc">Low-profile felted wool surface that dampens typing noise and organizes gear.</p>\n          <div class="product-footer">\n            <span class="product-price">$38.00</span>\n            <button class="product-add-btn" type="button" data-product-id="prod-mat">Add to Cart</button>\n          </div>\n        </div>\n      </article>\n    </section>\n\n    <p id="search-status" class="search-status" aria-live="polite"></p>\n  </main>\n';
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
