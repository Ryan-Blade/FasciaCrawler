// Extracted by Stratum staticExtractor (document queries scoped to shadowRoot)
export function init(shadowRoot) {
  // Sliced from inline script #1
  const cartState = {
        items: [],
        isOpen: false,
        total: 0
      };

  const checkoutBtn = shadowRoot.getElementById('checkout-btn');

  const cartBadge = shadowRoot.getElementById('cart-badge');

  const cartDrawer = shadowRoot.getElementById('cart-drawer');

  const cartBackdrop = shadowRoot.getElementById('cart-backdrop');

  const cartCloseBtn = shadowRoot.getElementById('cart-close-btn');

  const cartItemsEl = shadowRoot.getElementById('cart-items');

  const cartEmptyMsg = shadowRoot.getElementById('cart-empty-msg');

  const cartTotalEl = shadowRoot.getElementById('cart-total');

  const cartClearBtn = shadowRoot.getElementById('cart-clear-btn');

  const cartConfirmBtn = shadowRoot.getElementById('cart-confirm-btn');

  const cartStatusEl = shadowRoot.getElementById('cart-status');

  const addButtons = shadowRoot.querySelectorAll('.product-add-btn');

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
        cartTotalEl.textContent = '$' + cartState.total.toFixed(2);
      }

  function renderCart() {
        cartItemsEl.innerHTML = '';

        if (cartState.items.length === 0) {
          cartEmptyMsg.style.display = 'block';
        } else {
          cartEmptyMsg.style.display = 'none';
          for (let i = 0; i < cartState.items.length; i += 1) {
            const item = cartState.items[i];
            const li = document.createElement('li');
            li.className = 'cart-item';

            const info = document.createElement('div');
            info.className = 'cart-item-info';

            const name = document.createElement('span');
            name.className = 'cart-item-name';
            name.textContent = item.name;

            const meta = document.createElement('span');
            meta.className = 'cart-item-meta';
            meta.textContent = item.qty + ' x $' + item.price.toFixed(2);

            const removeBtn = document.createElement('button');
            removeBtn.className = 'cart-remove-btn';
            removeBtn.type = 'button';
            removeBtn.textContent = 'Remove';
            removeBtn.setAttribute('data-product-id', item.id);
            removeBtn.addEventListener('click', function () {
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
        cartDrawer.classList.add('is-open');
        cartBackdrop.classList.add('is-open');
        cartBackdrop.setAttribute('aria-hidden', 'false');
        cartStatusEl.textContent = '';
        renderCart();
      }

  function closeCartDrawer() {
        cartState.isOpen = false;
        cartDrawer.classList.remove('is-open');
        cartBackdrop.classList.remove('is-open');
        cartBackdrop.setAttribute('aria-hidden', 'true');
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
          cartState.items.push({ id: productId, name: name, price: price, qty: 1 });
        }

        renderCart();
        openCartDrawer();
        cartStatusEl.textContent = 'Added ' + name + ' to cart.';
      }

  function removeFromCart(productId) {
        cartState.items = cartState.items.filter(function (item) {
          return item.id !== productId;
        });
        renderCart();
      }

  checkoutBtn.addEventListener('click', function () {
        if (cartState.isOpen) {
          closeCartDrawer();
        } else {
          openCartDrawer();
        }
      });

  cartCloseBtn.addEventListener('click', function () {
        closeCartDrawer();
      });

  cartBackdrop.addEventListener('click', function () {
        closeCartDrawer();
      });

  cartClearBtn.addEventListener('click', function () {
        cartState.items = [];
        cartStatusEl.textContent = 'Cart cleared.';
        renderCart();
      });

  cartConfirmBtn.addEventListener('click', function () {
        if (cartState.items.length === 0) {
          cartStatusEl.textContent = 'Add at least one item before placing an order.';
          return;
        }
        const finalTotal = cartState.total.toFixed(2);
        cartState.items = [];
        renderCart();
        cartStatusEl.textContent = 'Order placed for $' + finalTotal + '.';
      });

  addButtons.forEach(function (button) {
        button.addEventListener('click', function () {
          const card = button.closest('.product-card');
          const productId = card.getAttribute('data-product-id');
          const name = card.getAttribute('data-name');
          const price = Number(card.getAttribute('data-price'));
          addToCart(productId, name, price);
        });
      });

  document.addEventListener('keydown', function (event) {
        if (event.key === 'Escape' && cartState.isOpen) {
          closeCartDrawer();
        }
      });
}
