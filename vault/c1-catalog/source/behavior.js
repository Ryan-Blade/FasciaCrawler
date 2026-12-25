// Extracted by Stratum staticExtractor (document queries scoped to shadowRoot)
export function init(shadowRoot) {
  // Sliced from inline script #1
  const searchForm = shadowRoot.getElementById('search-form');

  const searchInput = shadowRoot.getElementById('search-input');

  const searchStatusEl = shadowRoot.getElementById('search-status');

  const productCards = shadowRoot.querySelectorAll('.product-card');

  function filterProducts(query) {
        const term = query.trim().toLowerCase();
        let visibleCount = 0;

        productCards.forEach(function (card) {
          const title = card.querySelector('.product-title').textContent.toLowerCase();
          const desc = card.querySelector('.product-desc').textContent.toLowerCase();
          const match = term === '' || title.indexOf(term) !== -1 || desc.indexOf(term) !== -1;

          if (match) {
            card.classList.remove('is-hidden');
            visibleCount += 1;
          } else {
            card.classList.add('is-hidden');
          }
        });

        if (term === '') {
          searchStatusEl.textContent = '';
        } else if (visibleCount === 0) {
          searchStatusEl.textContent = 'No products matched "' + query.trim() + '".';
        } else {
          searchStatusEl.textContent = 'Showing ' + visibleCount + ' matching product(s).';
        }
      }

  searchForm.addEventListener('submit', function (event) {
        event.preventDefault();
        filterProducts(searchInput.value);
      });

  searchInput.addEventListener('input', function () {
        filterProducts(searchInput.value);
      });
}
