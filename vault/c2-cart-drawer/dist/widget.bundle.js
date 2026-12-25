(() => {
  // vault/c2-cart-drawer/source/behavior.js
  function init(shadowRoot) {
    const cartState = {
      items: [],
      isOpen: false,
      total: 0
    };
    const checkoutBtn = shadowRoot.getElementById("checkout-btn");
    const cartBadge = shadowRoot.getElementById("cart-badge");
    const cartDrawer = shadowRoot.getElementById("cart-drawer");
    const cartBackdrop = shadowRoot.getElementById("cart-backdrop");
    const cartCloseBtn = shadowRoot.getElementById("cart-close-btn");
    const cartItemsEl = shadowRoot.getElementById("cart-items");
    const cartEmptyMsg = shadowRoot.getElementById("cart-empty-msg");
    const cartTotalEl = shadowRoot.getElementById("cart-total");
    const cartClearBtn = shadowRoot.getElementById("cart-clear-btn");
    const cartConfirmBtn = shadowRoot.getElementById("cart-confirm-btn");
    const cartStatusEl = shadowRoot.getElementById("cart-status");
    const addButtons = shadowRoot.querySelectorAll(".product-add-btn");
    function recalculateCart() {
      let sum = 0;
      let count = 0;
      for (let i = 0; i < cartState.items.length; i += 1) {
        const entry = cartState.items[i];
        sum += entry.price * entry.qty;
        count += entry.qty;
      }
      cartState.total = sum;
      cartBadge.textContent = String(count);
      cartTotalEl.textContent = "$" + cartState.total.toFixed(2);
    }
    function renderCart() {
      cartItemsEl.innerHTML = "";
      if (cartState.items.length === 0) {
        cartEmptyMsg.style.display = "block";
      } else {
        cartEmptyMsg.style.display = "none";
        for (let i = 0; i < cartState.items.length; i += 1) {
          const item = cartState.items[i];
          const li = document.createElement("li");
          li.className = "cart-item";
          const info = document.createElement("div");
          info.className = "cart-item-info";
          const name = document.createElement("span");
          name.className = "cart-item-name";
          name.textContent = item.name;
          const meta = document.createElement("span");
          meta.className = "cart-item-meta";
          meta.textContent = item.qty + " x $" + item.price.toFixed(2);
          const removeBtn = document.createElement("button");
          removeBtn.className = "cart-remove-btn";
          removeBtn.type = "button";
          removeBtn.textContent = "Remove";
          removeBtn.setAttribute("data-product-id", item.id);
          removeBtn.addEventListener("click", function() {
            removeFromCart(item.id);
          });
          info.appendChild(name);
          info.appendChild(meta);
          li.appendChild(info);
          li.appendChild(removeBtn);
          cartItemsEl.appendChild(li);
        }
      }
      recalculateCart();
    }
    function openCartDrawer() {
      cartState.isOpen = true;
      cartDrawer.classList.add("is-open");
      cartBackdrop.classList.add("is-open");
      cartBackdrop.setAttribute("aria-hidden", "false");
      cartStatusEl.textContent = "";
      renderCart();
    }
    function closeCartDrawer() {
      cartState.isOpen = false;
      cartDrawer.classList.remove("is-open");
      cartBackdrop.classList.remove("is-open");
      cartBackdrop.setAttribute("aria-hidden", "true");
    }
    function addToCart(productId, name, price) {
      let existing = null;
      for (let i = 0; i < cartState.items.length; i += 1) {
        if (cartState.items[i].id === productId) {
          existing = cartState.items[i];
          break;
        }
      }
      if (existing) {
        existing.qty += 1;
      } else {
        cartState.items.push({ id: productId, name, price, qty: 1 });
      }
      renderCart();
      openCartDrawer();
      cartStatusEl.textContent = "Added " + name + " to cart.";
    }
    function removeFromCart(productId) {
      cartState.items = cartState.items.filter(function(item) {
        return item.id !== productId;
      });
      renderCart();
    }
    checkoutBtn.addEventListener("click", function() {
      if (cartState.isOpen) {
        closeCartDrawer();
      } else {
        openCartDrawer();
      }
    });
    cartCloseBtn.addEventListener("click", function() {
      closeCartDrawer();
    });
    cartBackdrop.addEventListener("click", function() {
      closeCartDrawer();
    });
    cartClearBtn.addEventListener("click", function() {
      cartState.items = [];
      cartStatusEl.textContent = "Cart cleared.";
      renderCart();
    });
    cartConfirmBtn.addEventListener("click", function() {
      if (cartState.items.length === 0) {
        cartStatusEl.textContent = "Add at least one item before placing an order.";
        return;
      }
      const finalTotal = cartState.total.toFixed(2);
      cartState.items = [];
      renderCart();
      cartStatusEl.textContent = "Order placed for $" + finalTotal + ".";
    });
    addButtons.forEach(function(button) {
      button.addEventListener("click", function() {
        const card = button.closest(".product-card");
        const productId = card.getAttribute("data-product-id");
        const name = card.getAttribute("data-name");
        const price = Number(card.getAttribute("data-price"));
        addToCart(productId, name, price);
      });
    });
    document.addEventListener("keydown", function(event) {
      if (event.key === "Escape" && cartState.isOpen) {
        closeCartDrawer();
      }
    });
  }

  // vault/c2-cart-drawer/widget-entry.js
  var TAG_NAME = "stratum-c2-cart-drawer";
  var WIDGET_STYLES = '/* Extracted by Stratum staticExtractor via CDP (29 rules, 8 custom properties) */\n\n:host {\n  display: block;\n  box-sizing: border-box;\n  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;\n  color: var(--text);\n  line-height: 1.5;\n  --accent: #2563eb;\n  --text: #1b2230;\n  --accent-hover: #1d4ed8;\n  --surface: #ffffff;\n  --border: #dfe3ea;\n  --bg: #f6f7f9;\n  --muted: #5a6578;\n  --danger: #dc2626;\n}\n\n*, *::before, *::after {\n  box-sizing: border-box;\n}\n\n[data-stratum-shim="true"] {\n  display: contents;\n}\n\n* {\n  box-sizing: border-box;\n  margin: 0;\n  padding: 0;\n}\n\n.checkout-btn {\n  display: inline-flex;\n  align-items: center;\n  gap: 8px;\n  padding: 8px 16px;\n  border: none;\n  border-radius: 6px;\n  background-color: var(--accent);\n  color: #ffffff;\n  font-size: 0.9rem;\n  font-weight: 600;\n  cursor: pointer;\n  white-space: nowrap;\n}\n\n.checkout-btn:hover {\n  background-color: var(--accent-hover);\n}\n\n.cart-badge {\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  min-width: 20px;\n  height: 20px;\n  padding: 0 6px;\n  border-radius: 999px;\n  background-color: rgba(255, 255, 255, 0.22);\n  font-size: 0.78rem;\n  font-weight: 700;\n}\n\n.product-add-btn {\n  padding: 8px 14px;\n  border: 1px solid var(--accent);\n  border-radius: 6px;\n  background-color: var(--surface);\n  color: var(--accent);\n  font-size: 0.88rem;\n  font-weight: 600;\n  cursor: pointer;\n}\n\n.product-add-btn:hover {\n  background-color: var(--accent);\n  color: #ffffff;\n}\n\n.cart-backdrop {\n  position: fixed;\n  inset: 0;\n  background-color: rgba(15, 23, 42, 0.45);\n  opacity: 0;\n  visibility: hidden;\n  pointer-events: none;\n  transition: opacity 0.2s ease, visibility 0.2s ease;\n  z-index: 40;\n}\n\n.cart-drawer {\n  position: fixed;\n  top: 0;\n  right: 0;\n  width: 380px;\n  max-width: 100vw;\n  height: 100vh;\n  display: flex;\n  flex-direction: column;\n  background-color: var(--surface);\n  border-left: 1px solid var(--border);\n  box-shadow: -8px 0 28px rgba(15, 23, 42, 0.14);\n  transform: translateX(100%);\n  opacity: 0;\n  visibility: hidden;\n  pointer-events: none;\n  transition: transform 0.22s ease, opacity 0.22s ease, visibility 0.22s ease;\n  z-index: 50;\n}\n\n.cart-title {\n  font-size: 1.15rem;\n  font-weight: 700;\n}\n\n.cart-close-btn {\n  width: 32px;\n  height: 32px;\n  border: 1px solid var(--border);\n  border-radius: 6px;\n  background-color: var(--surface);\n  color: var(--text);\n  font-size: 1.1rem;\n  line-height: 1;\n  cursor: pointer;\n}\n\n.cart-close-btn:hover {\n  background-color: var(--bg);\n}\n\n.cart-empty {\n  font-size: 0.92rem;\n  color: var(--muted);\n}\n\n.cart-items {\n  list-style: none;\n  display: flex;\n  flex-direction: column;\n  gap: 12px;\n}\n\n.cart-clear-btn {\n  flex: 1;\n  padding: 10px 14px;\n  border: 1px solid var(--border);\n  border-radius: 6px;\n  background-color: var(--surface);\n  color: var(--text);\n  font-size: 0.9rem;\n  font-weight: 500;\n  cursor: pointer;\n}\n\n.cart-confirm-btn {\n  flex: 2;\n  padding: 10px 14px;\n  border: none;\n  border-radius: 6px;\n  background-color: var(--accent);\n  color: #ffffff;\n  font-size: 0.9rem;\n  font-weight: 600;\n  cursor: pointer;\n}\n\n.cart-confirm-btn:hover {\n  background-color: var(--accent-hover);\n}\n\n.cart-status {\n  font-size: 0.85rem;\n  color: var(--accent);\n  min-height: 20px;\n}\n\n.cart-header {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  padding: 18px 20px;\n  border-bottom: 1px solid var(--border);\n}\n\n.cart-body {\n  flex: 1;\n  padding: 20px;\n  overflow-y: auto;\n}\n\n.cart-summary {\n  padding: 18px 20px;\n  border-top: 1px solid var(--border);\n  display: flex;\n  flex-direction: column;\n  gap: 12px;\n}\n\n.cart-total-row {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  font-size: 1.05rem;\n  font-weight: 700;\n}\n\n.cart-actions {\n  display: flex;\n  gap: 10px;\n}\n\n.cart-backdrop.is-open {\n  opacity: 1;\n  visibility: visible;\n  pointer-events: auto;\n}\n\n.cart-drawer.is-open {\n  transform: translateX(0);\n  opacity: 1;\n  visibility: visible;\n  pointer-events: auto;\n}\n\n.cart-item {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  padding: 12px;\n  border: 1px solid var(--border);\n  border-radius: 8px;\n  background-color: var(--bg);\n  gap: 10px;\n}\n\n.cart-item-info {\n  display: flex;\n  flex-direction: column;\n  gap: 2px;\n}\n\n.cart-item-name {\n  font-size: 0.95rem;\n  font-weight: 600;\n}\n\n.cart-item-meta {\n  font-size: 0.85rem;\n  color: var(--muted);\n}\n\n.cart-remove-btn {\n  padding: 4px 10px;\n  border: 1px solid var(--border);\n  border-radius: 6px;\n  background-color: var(--surface);\n  color: var(--danger);\n  font-size: 0.82rem;\n  cursor: pointer;\n}\n';
  var WIDGET_MARKUP = '<button id="checkout-btn" class="checkout-btn" type="button" aria-haspopup="dialog" aria-controls="cart-drawer">\n        <span>Checkout</span>\n        <span id="cart-badge" class="cart-badge">0</span>\n      </button>\n\n<div class="product-card" data-stratum-shim="true" data-product-id="prod-lamp" data-name="Lumen Desk Lamp" data-price="64"><button class="product-add-btn" type="button" data-product-id="prod-lamp">Add to Cart</button></div>\n\n<div class="product-card" data-stratum-shim="true" data-product-id="prod-stand" data-name="Arc Laptop Stand" data-price="49"><button class="product-add-btn" type="button" data-product-id="prod-stand">Add to Cart</button></div>\n\n<div class="product-card" data-stratum-shim="true" data-product-id="prod-mat" data-name="Slate Wool Desk Mat" data-price="38"><button class="product-add-btn" type="button" data-product-id="prod-mat">Add to Cart</button></div>\n\n<div id="cart-backdrop" class="cart-backdrop" aria-hidden="true"></div>\n\n<aside id="cart-drawer" class="cart-drawer" role="dialog" aria-modal="true" aria-labelledby="cart-title">\n    <div class="cart-header">\n      <h2 id="cart-title" class="cart-title">Shopping Cart</h2>\n      <button id="cart-close-btn" class="cart-close-btn" type="button" aria-label="Close cart">\xD7</button>\n    </div>\n\n    <div class="cart-body">\n      <p id="cart-empty-msg" class="cart-empty">Your cart is currently empty. Add a product to begin checkout.</p>\n      <ul id="cart-items" class="cart-items"></ul>\n    </div>\n\n    <div class="cart-summary">\n      <div class="cart-total-row">\n        <span>Total</span>\n        <span id="cart-total">$0.00</span>\n      </div>\n      <div class="cart-actions">\n        <button id="cart-clear-btn" class="cart-clear-btn" type="button">Clear</button>\n        <button id="cart-confirm-btn" class="cart-confirm-btn" type="button">Place Order</button>\n      </div>\n      <p id="cart-status" class="cart-status" aria-live="polite"></p>\n    </div>\n  </aside>\n';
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
